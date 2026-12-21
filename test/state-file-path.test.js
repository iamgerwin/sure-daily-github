import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StateManager, stateFilePath } from '../src/utils/state.js';
import AdvancedIssueHandler, { issueStateFilePath } from '../src/github/advanced-issue-handler.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withEnv(t, name, value) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function inDirectory(t, dir) {
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
}

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cases = [
  { name: 'SDG_STATE_FILE', resolve: stateFilePath, fallback: path.join(PROJECT_ROOT, 'data', 'state.json') },
  { name: 'SDG_ISSUE_STATE_FILE', resolve: issueStateFilePath, fallback: path.join(PROJECT_ROOT, 'data', 'issue-state.json') }
];

for (const { name, resolve, fallback } of cases) {
  test(`the default ${name} location sits under the project root`, (t) => {
    withEnv(t, name, undefined);
    inDirectory(t, tmpDir(t, 'sdg-cwd-'));
    assert.equal(resolve(), fallback);
  });

  test(`a blank or whitespace-only ${name} keeps the default`, (t) => {
    for (const value of ['', '   ', '\t\n']) {
      withEnv(t, name, value);
      assert.equal(resolve(), fallback, JSON.stringify(value));
    }
  });

  test(`an absolute ${name} is used as is, ignoring surrounding whitespace`, (t) => {
    const file = path.join(os.tmpdir(), 'sdg-custom-state.json');
    withEnv(t, name, `  ${file}\n`);
    assert.equal(resolve(), file);
  });

  test(`a relative ${name} resolves against the project root, not the working directory`, (t) => {
    withEnv(t, name, path.join('data', 'custom.json'));
    inDirectory(t, tmpDir(t, 'sdg-cwd-'));
    assert.equal(resolve(), path.join(PROJECT_ROOT, 'data', 'custom.json'));
  });
}

test('a relative SDG_STATE_FILE is one state file no matter the working directory', (t) => {
  const dir = tmpDir(t, 'sdg-state-rel-');
  const stateFile = path.join(dir, 'state.json');
  withEnv(t, 'SDG_STATE_FILE', path.relative(PROJECT_ROOT, stateFile));
  const now = new Date(Date.UTC(2026, 0, 6, 10, 0, 0));

  inDirectory(t, PROJECT_ROOT);
  const first = new StateManager();
  assert.equal(first.filePath, stateFile);
  first.recordCommit('me', 'demo', 'UTC', now);
  assert.ok(fs.existsSync(stateFile));

  // A manual run started from another directory must see today's commit
  const elsewhere = tmpDir(t, 'sdg-state-cwd-');
  process.chdir(elsewhere);
  const second = new StateManager();
  assert.equal(second.filePath, stateFile);
  assert.equal(second.isCommitNeeded('me', 'demo', 1, 'UTC', now), false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('the advanced issue handler reads a relative SDG_ISSUE_STATE_FILE from the project root', (t) => {
  withEnv(t, 'SDG_ISSUE_STATE_FILE', path.join('data', 'relative-issue-state.json'));
  inDirectory(t, tmpDir(t, 'sdg-issue-cwd-'));
  const handler = new AdvancedIssueHandler('ghp_test');
  assert.equal(handler.stateFile, path.join(PROJECT_ROOT, 'data', 'relative-issue-state.json'));
});
