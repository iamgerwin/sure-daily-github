import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../src/config/loader.js';

process.env.GITHUB_TOKEN = 'ghp_test';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// The rows of the README "Repository Settings" table, keyed by option name
function repositorySettingsRows() {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const section = readme.split('### Repository Settings')[1]?.split('\n#')[0];
  assert.ok(section, 'README.md should have a Repository Settings section');
  const rows = new Map();
  for (const [, name, description] of section.matchAll(/^\| `(\w+)` \|[^|]*\|[^|]*\| (.*) \|$/gm)) {
    rows.set(name, description);
  }
  return rows;
}

const defaults = config.validate({ repositories: [{ owner: 'me', repo: 'demo' }] }).repositories[0];

test('the README states the default commit message the loader applies', () => {
  const row = repositorySettingsRows().get('commitMessage');
  assert.ok(row.includes(`default: \`${defaults.commitMessage}\``), row);
});

test('the README states the default labels the loader applies and how to send none', () => {
  const row = repositorySettingsRows().get('labels');
  assert.ok(row.includes(`default: \`${JSON.stringify(defaults.labels)}\``), row);

  // An explicit empty list is kept, so issues get no repository labels
  const none = config.validate({ repositories: [{ owner: 'me', repo: 'demo', labels: [] }] }).repositories[0];
  assert.deepEqual(none.labels, []);
  assert.ok(row.includes('`[]` applies none'), row);
});

test('the README names every command whose test gate uses testCommand', () => {
  const row = repositorySettingsRows().get('testCommand');
  for (const source of ['src/core/conflict-fixer.js', 'src/core/babysitter.js']) {
    const code = fs.readFileSync(path.join(root, source), 'utf8');
    assert.match(code, /detectTestCommand\(/, `${source} should run the detected test gate`);
  }
  assert.ok(row.includes('`fix-conflicts`') && row.includes('`babysit`'), row);
});
