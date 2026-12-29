import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function validate(dailyTarget, extra = [], general = [], env = { GITHUB_TOKEN: 'ghp_test' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-validate-'));
  const configFile = path.join(dir, 'config.yaml');
  fs.writeFileSync(configFile, [
    'general:',
    `  dailyTarget: ${dailyTarget}`,
    ...general,
    'repositories:',
    '  - owner: "me"',
    '    repo: "demo"',
    ...extra,
    ''
  ].join('\n'));

  try {
    return execFileSync(process.execPath, [cliPath, 'validate', '--config', configFile], {
      env: { ...process.env, ...env, LOG_LEVEL: 'error' },
      encoding: 'utf8'
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('validate shows a fixed daily target as a single number', () => {
  const output = validate('3');
  assert.match(output, /^ {3}Daily target: 3$/m);
});

test('validate shows a daily target range as min-max', () => {
  const output = validate('{ min: 2, max: 5 }');
  assert.match(output, /^ {3}Daily target: 2-5$/m);
});

test('validate shows a range with equal bounds as a single number', () => {
  const output = validate('{ min: 4, max: 4 }');
  assert.match(output, /^ {3}Daily target: 4$/m);
});

const RANDOMIZATION = ['randomization:', '  enabled: true', '  issueCount: { min: 2, max: 4 }'];
const UNUSED = /^ {3}⚠️ {2}randomization\.issueCount and timeVariations are not used: /m;

test('validate warns that commit mode ignores randomized counts', () => {
  const output = validate('1', RANDOMIZATION);
  assert.match(output, /^ {3}Randomization: enabled$/m);
  assert.match(output, UNUSED);
  assert.match(output, /commit mode/);
});

test('validate warns that the advanced issue handler ignores randomized counts', () => {
  const output = validate('{ min: 2, max: 5 }', RANDOMIZATION, ['  mode: "issue"']);
  assert.match(output, UNUSED);
  assert.match(output, /advanced issue handler/);
});

test('validate does not warn when simple issue mode uses randomized counts', () => {
  const output = validate('1', RANDOMIZATION, ['  mode: "issue"']);
  assert.match(output, /^ {3}Randomization: enabled$/m);
  assert.doesNotMatch(output, UNUSED);
});

const UNMATCHED = /conflictFixer\.\w+ entry "[^"]+" matches no configured repository/;

test('validate warns about conflictFixer list entries that match no configured repository', () => {
  const output = validate('1', ['conflictFixer:', '  allowlist: ["me/demo", "me/dem0"]', '  denylist: ["other/repo"]']);
  assert.match(output, /^ {3}⚠️ {2}conflictFixer\.allowlist entry "me\/dem0" matches no configured repository$/m);
  assert.match(output, /^ {3}⚠️ {2}conflictFixer\.denylist entry "other\/repo" matches no configured repository$/m);
  assert.doesNotMatch(output, /entry "me\/demo"/);
});

test('validate does not warn when conflictFixer list entries match configured repositories', () => {
  assert.doesNotMatch(validate('1', ['conflictFixer:', '  allowlist: ["ME/Demo"]']), UNMATCHED);
  assert.doesNotMatch(validate('1'), UNMATCHED);
});

const TEMPLATE_LABELS = /^ {3}⚠️ {2}contentTemplate\.labels is not used: /m;

test('validate warns that contentTemplate.labels is not used in commit or issue mode', () => {
  const extra = ['contentTemplate:', '  title: "Daily"', '  labels: ["daily"]'];
  assert.match(validate('1', extra), TEMPLATE_LABELS);
  assert.match(validate('1', extra, ['  mode: "issue"']), TEMPLATE_LABELS);
  assert.match(validate('{ min: 2, max: 5 }', extra, ['  mode: "issue"']), TEMPLATE_LABELS);
});

test('validate does not warn about labels a contentTemplate does not set', () => {
  assert.doesNotMatch(validate('1', ['contentTemplate:', '  title: "Daily"'], ['  mode: "issue"']), TEMPLATE_LABELS);
  assert.doesNotMatch(validate('1', [
    'contentTemplates:', '  - title: "Bug"', '    labels: ["bug"]'
  ], ['  mode: "issue"']), TEMPLATE_LABELS);
});

const NO_TOKEN = /GITHUB_TOKEN is not set/;

// A blank value overrides any GITHUB_TOKEN in the caller's environment, and
// dotenv never replaces a variable that is already set
test('validate passes without GITHUB_TOKEN and notes the commands that need it', () => {
  const output = validate('1', [], [], { GITHUB_TOKEN: '' });
  assert.match(output, /^✅ Configuration is valid$/m);
  assert.match(output, /^ {3}⚠️ {2}GITHUB_TOKEN is not set: run, start, babysit, fix-conflicts and pr-maint need it$/m);
});

test('validate does not note a missing token when GITHUB_TOKEN is set', () => {
  assert.doesNotMatch(validate('1'), NO_TOKEN);
});

test('validate still fails on a malformed GITHUB_TOKEN', () => {
  assert.throws(
    () => validate('1', [], [], { GITHUB_TOKEN: 'not-a-token' }),
    (error) => error.status === 1 && /GITHUB_TOKEN appears to be invalid format/.test(error.stderr)
  );
});

// Runs validate on raw config text and returns { status, stderr }
function validateFailure(configText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-validate-'));
  const configFile = path.join(dir, 'config.yaml');
  if (configText !== null) fs.writeFileSync(configFile, configText);
  try {
    execFileSync(process.execPath, [cliPath, 'validate', '--config', configFile], {
      env: { ...process.env, GITHUB_TOKEN: 'ghp_test', LOG_LEVEL: 'error', NO_COLOR: '1' },
      encoding: 'utf8',
      stdio: 'pipe'
    });
    return { status: 0, stderr: '' };
  } catch (error) {
    return { status: error.status, stderr: error.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The logger's own error line also quotes the message; only the CLI's line counts
const cliMessage = (stderr) => stderr.slice(stderr.indexOf('❌'));
const HEADING = /Configuration validation failed:/g;

test('validate names a validation failure once, not twice', () => {
  const { status, stderr } = validateFailure('general:\n  dailyTarget: 1\nrepositories: []\n');
  assert.equal(status, 1);
  assert.match(stderr, /^❌ Configuration validation failed:\n/m);
  assert.equal(cliMessage(stderr).match(HEADING)?.length, 1);
});

test('validate names a failure once for a config that is not a mapping', () => {
  const { status, stderr } = validateFailure('- just a list\n');
  assert.equal(status, 1);
  assert.match(stderr, /^❌ Configuration validation failed:\nConfiguration file must contain a YAML mapping/m);
  assert.equal(cliMessage(stderr).match(HEADING)?.length, 1);
});

test('validate still heads a load error that is not a validation failure', () => {
  const { status, stderr } = validateFailure(null);
  assert.equal(status, 1);
  assert.match(stderr, /^❌ Configuration validation failed: Configuration file not found: /m);
  assert.equal(cliMessage(stderr).match(HEADING)?.length, 1);
});

const SCHEDULE = ['schedule:', '  enabled: true', '  cron: "0 9 * * *"'];

test('validate shows the cron and the schedule timezone of an enabled scheduler', () => {
  const output = validate('1', [...SCHEDULE, '  timezone: "Asia/Tokyo"'], ['  timezone: "Europe/Berlin"']);
  assert.match(output, /^ {3}Scheduler: enabled \(cron "0 9 \* \* \*" in Asia\/Tokyo\)$/m);
});

test('validate shows the general timezone an enabled scheduler falls back to', () => {
  const output = validate('1', SCHEDULE, ['  timezone: "Europe/Berlin"']);
  assert.match(output, /^ {3}Scheduler: enabled \(cron "0 9 \* \* \*" in Europe\/Berlin\)$/m);
});

test('validate shows UTC for an enabled scheduler without any timezone', () => {
  const output = validate('1', SCHEDULE);
  assert.match(output, /^ {3}Scheduler: enabled \(cron "0 9 \* \* \*" in UTC\)$/m);
});

test('validate shows a disabled scheduler without its cron', () => {
  const output = validate('1', ['schedule:', '  enabled: false', '  cron: "0 9 * * *"']);
  assert.match(output, /^ {3}Scheduler: disabled$/m);
});

const IGNORED_SELECTION = /^ {3}⚠️ {2}repository(Selection\.randomizeOrder| weight) has no effect/m;

test('validate warns about selection settings the strategy ignores', () => {
  const output = validate('1', ['    weight: 40', 'repositorySelection:', '  strategy: "random"', '  randomizeOrder: true']);
  assert.match(output, /^ {3}⚠️ {2}repositorySelection\.randomizeOrder has no effect with the "random" strategy \(only "sequential" uses it\)$/m);
  assert.match(output, /^ {3}⚠️ {2}repository weight has no effect with the "random" strategy \(only "weighted" uses it\): me\/demo$/m);
});

test('validate does not warn when the strategy uses its selection settings', () => {
  assert.doesNotMatch(validate('1', ['    weight: 40', 'repositorySelection:', '  strategy: "weighted"']), IGNORED_SELECTION);
  assert.doesNotMatch(validate('1', ['repositorySelection:', '  strategy: "sequential"', '  randomizeOrder: true']), IGNORED_SELECTION);
  assert.doesNotMatch(validate('1'), IGNORED_SELECTION);
});

const UNKNOWN = /is not a recognized setting and is ignored/;

test('validate warns about misspelled keys and names the setting they likely meant', () => {
  const output = validate('1', [
    '    dailyTraget: 3',
    '    Branch: "main"',
    'repositorySelecton:',
    '  strategy: random',
    'schedule:',
    '  enabled: false',
    '  crons: "0 9 * * *"'
  ], ['  dryrun: true']);
  assert.match(output, /Configuration is valid/);
  assert.match(output, /^ {3}⚠️ {2}general\.dryrun is not a recognized setting and is ignored \(did you mean general\.dryRun\?\)$/m);
  assert.match(output, /^ {3}⚠️ {2}repositories\[0\]\.dailyTraget is not a recognized setting and is ignored$/m);
  assert.match(output, /^ {3}⚠️ {2}repositories\[0\]\.Branch is not a recognized setting and is ignored \(did you mean repositories\[0\]\.branch\?\)$/m);
  assert.match(output, /^ {3}⚠️ {2}repositorySelecton is not a recognized setting and is ignored$/m);
  assert.match(output, /^ {3}⚠️ {2}schedule\.crons is not a recognized setting and is ignored$/m);
});

test('validate does not warn about keys it reads', () => {
  const output = validate('{ min: 1, max: 2 }', [
    '    enabled: true',
    '    branch: "main"',
    '    path: "daily"',
    '    commitMessage: "docs: ${date}"',
    '    labels: ["automated"]',
    '    weight: 2',
    '    testCommand: "npm test"',
    '    conflictFixer: true',
    'repositorySelection:',
    '  strategy: weighted',
    '  maxPerExecution: 1',
    'schedule:',
    '  enabled: true',
    '  cron: "0 9 * * *"',
    '  timezone: "UTC"'
  ], ['  timezone: "UTC"', '  mode: "commit"', '  dryRun: false']);
  assert.match(output, /Configuration is valid/);
  assert.doesNotMatch(output, UNKNOWN);
});
