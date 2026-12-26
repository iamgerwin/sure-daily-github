import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AdvancedIssueHandler, { ADVANCED_TEMPLATE_PLACEHOLDERS } from '../src/github/advanced-issue-handler.js';
import IssueHandler from '../src/github/issue-handler.js';
import CommitHandler from '../src/github/commit-handler.js';
import { SIMPLE_TEMPLATE_PLACEHOLDERS } from '../src/utils/template-date.js';
import { unknownTemplatePlaceholders } from '../src/core/executor.js';
import { DEFAULT_CONTENT_TEMPLATE } from '../src/config/loader.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const every = (names) => names.map(name => `\${${name}}`).join(' ');
const repo = (overrides = {}) => ({ owner: 'me', repo: 'demo', enabled: true, dailyTarget: { min: 1, max: 1 }, ...overrides });
const rangeRepo = (overrides = {}) => repo({ dailyTarget: { min: 1, max: 3 }, ...overrides });

// The lists must match what the handlers fill, or validate would warn about a
// working placeholder (or stay quiet about a broken one)
test('the advanced issue handler fills every listed placeholder', () => {
  const handler = new AdvancedIssueHandler('ghp_test');
  const text = every(ADVANCED_TEMPLATE_PLACEHOLDERS);
  const { title, body } = handler.generateIssueContent(repo(), {
    general: { timezone: 'UTC' },
    randomization: {},
    contentTemplates: [{ title: '${date}', body: text }]
  });
  assert.doesNotMatch(title, /\$\{/);
  assert.doesNotMatch(body, /\$\{/);
});

test('the advanced issue handler leaves a placeholder it does not list as written', () => {
  const handler = new AdvancedIssueHandler('ghp_test');
  const { body } = handler.generateIssueContent(repo(), {
    general: { timezone: 'UTC' },
    randomization: {},
    contentTemplates: [{ title: 'x', body: 'a ${nope} b' }]
  });
  assert.equal(body, 'a ${nope} b');
});

test('simple issue mode and commit mode fill every listed placeholder', () => {
  const text = every(SIMPLE_TEMPLATE_PLACEHOLDERS);
  const issue = new IssueHandler(null).generateIssueContent({ title: text, body: text }, 'UTC', new Date(), 'demo', 'me');
  assert.doesNotMatch(issue.title, /\$\{/);
  assert.doesNotMatch(issue.body, /\$\{/);

  const commit = new CommitHandler(null);
  assert.doesNotMatch(commit.generateContent({ body: text }, 'UTC', new Date(), 'demo', 'me'), /\$\{/);
  assert.doesNotMatch(commit.generateCommitMessage(text, 'demo', 'UTC', new Date(), 'me'), /\$\{/);
});

test('commit mode reports unknown placeholders in the content body and enabled repos\' commit messages', () => {
  const found = unknownTemplatePlaceholders({
    general: { mode: 'commit' },
    contentTemplate: { title: '${ignoredTitle}', body: 'On ${dat} for ${repo}, ${randomBugTitle} ${dat}' },
    repositories: [
      repo({ commitMessage: 'docs: ${date} ${tim}' }),
      repo({ repo: 'other', commitMessage: 'docs: ${date}' }),
      repo({ repo: 'off', enabled: false, commitMessage: '${broken}' })
    ]
  });
  assert.deepEqual(found, [
    { field: 'contentTemplate.body', names: ['dat', 'randomBugTitle'] },
    { field: 'me/demo commitMessage', names: ['tim'] }
  ]);
});

test('simple issue mode checks the content title and body but not commit messages', () => {
  const found = unknownTemplatePlaceholders({
    general: { mode: 'issue' },
    contentTemplate: { title: 'Update ${Date}', body: '${owner}/${repo} at ${time}' },
    repositories: [repo({ commitMessage: '${unused}' })]
  });
  assert.deepEqual(found, [{ field: 'contentTemplate.title', names: ['Date'] }]);
});

test('advanced issue mode accepts its own placeholders and checks each contentTemplates entry', () => {
  const found = unknownTemplatePlaceholders({
    general: { mode: 'issue' },
    contentTemplate: { title: '${ignored}', body: '${ignored}' },
    contentTemplates: [
      { title: 'Bug: ${randomBugTitle}', body: 'Priority ${priority} on ${date}' },
      { title: 'Feature: ${randomFeatureTitel}', body: '${useCase}' }
    ],
    repositories: [rangeRepo()]
  });
  assert.deepEqual(found, [{ field: 'contentTemplates[1].title', names: ['randomFeatureTitel'] }]);
});

test('advanced issue mode falls back to a configured contentTemplate but not the built-in default', () => {
  const base = { general: { mode: 'issue' }, contentTemplates: [], repositories: [rangeRepo()] };
  assert.deepEqual(
    unknownTemplatePlaceholders({ ...base, contentTemplate: { title: 'T ${dat}', body: 'B' } }),
    [{ field: 'contentTemplate.title', names: ['dat'] }]
  );
  assert.deepEqual(unknownTemplatePlaceholders({ ...base, contentTemplate: DEFAULT_CONTENT_TEMPLATE }), []);
});

test('a config without templates reports nothing', () => {
  assert.deepEqual(unknownTemplatePlaceholders({ general: { mode: 'commit' }, repositories: [repo()] }), []);
  assert.deepEqual(unknownTemplatePlaceholders({}), []);
});

function validate(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-placeholders-'));
  const configFile = path.join(dir, 'config.yaml');
  fs.writeFileSync(configFile, `${lines.join('\n')}\n`);
  try {
    return execFileSync(process.execPath, [cliPath, 'validate', '--config', configFile], {
      env: { ...process.env, GITHUB_TOKEN: 'ghp_test', LOG_LEVEL: 'error' },
      encoding: 'utf8'
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('validate warns about a placeholder the mode does not fill and stays valid', () => {
  const output = validate([
    'general:',
    '  mode: "commit"',
    'contentTemplate:',
    '  body: "Update for ${dat}"',
    'repositories:',
    '  - owner: "me"',
    '    repo: "demo"',
    '    commitMessage: "docs: ${date} ${randomBugTitle}"'
  ]);
  assert.match(output, /Configuration is valid/);
  assert.match(output, /^ {3}⚠️ {2}contentTemplate\.body has placeholders this mode does not fill, left as written: \$\{dat\}$/m);
  assert.match(output, /^ {3}⚠️ {2}me\/demo commitMessage has placeholders this mode does not fill, left as written: \$\{randomBugTitle\}$/m);
});

test('validate prints no placeholder warning for a config using only known placeholders', () => {
  const output = validate([
    'general:',
    '  mode: "commit"',
    'contentTemplate:',
    '  body: "Update for ${date} ${time} in ${owner}/${repo}"',
    'repositories:',
    '  - owner: "me"',
    '    repo: "demo"',
    '    commitMessage: "docs: ${date}"'
  ]);
  assert.doesNotMatch(output, /does not fill/);
});
