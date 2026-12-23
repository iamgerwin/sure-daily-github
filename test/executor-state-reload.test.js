import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Isolate state and the run lock before the executor imports them
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-exec-reload-'));
const stateFile = path.join(stateDir, 'state.json');
process.env.SDG_STATE_FILE = stateFile;
process.env.SDG_ISSUE_STATE_FILE = path.join(stateDir, 'issue-state.json');
process.env.SDG_RUN_LOCK_FILE = path.join(stateDir, 'run.lock');
process.env.GITHUB_TOKEN = 'ghp_test';

const { default: executor } = await import('../src/core/executor.js');
const { default: state, StateManager } = await import('../src/utils/state.js');
const { default: GitHubClient } = await import('../src/github/client.js');
const { default: config } = await import('../src/config/loader.js');
const { default: logger } = await import('../src/utils/logger.js');

const commitConfig = () => config.validate({
  general: { mode: 'commit', dailyTarget: 1, timezone: 'UTC' },
  repositories: [{ owner: 'me', repo: 'demo' }]
});

function stubGitHub(t) {
  for (const level of ['info', 'warn', 'error', 'debug']) mock.method(logger, level, () => {});
  mock.method(GitHubClient.prototype, 'validate', async () => ({ success: true, user: 'me', id: 1 }));
  const commits = mock.method(GitHubClient.prototype, 'createOrUpdateFile', async () => ({
    success: true,
    data: { commit: { sha: 'abc123' } }
  }));
  t.after(() => {
    mock.restoreAll();
    fs.rmSync(stateFile, { force: true });
    state.reload();
  });
  return commits;
}

test('execute sees a commit another process recorded since this process loaded the state', async (t) => {
  const commits = stubGitHub(t);
  // This process (a long-running scheduler) read the state before any commit
  fs.rmSync(stateFile, { force: true });
  state.reload();
  assert.equal(state.isCommitNeeded('me', 'demo', 1, 'UTC'), true);

  // A manual `cli.js run` in another process meets today's target meanwhile
  new StateManager({ filePath: stateFile }).recordCommit('me', 'demo', 'UTC');

  const result = await executor.execute(commitConfig());

  assert.equal(result.success, true);
  assert.equal(commits.mock.callCount(), 0);
  assert.deepEqual(result.results.map(r => r.reason), ['target_met']);
  // The other process's count is still on disk, not overwritten by stale memory
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.repositories['me/demo'].counters.daily.count, 1);
  assert.equal(saved.repositories['me/demo'].totalCommits, 1);
});

test('execute keeps counts another process recorded when it commits to a different repository', async (t) => {
  const commits = stubGitHub(t);
  fs.rmSync(stateFile, { force: true });
  state.reload();

  const other = new StateManager({ filePath: stateFile });
  other.recordCommit('me', 'demo', 'UTC');

  const cfg = config.validate({
    general: { mode: 'commit', dailyTarget: 1, timezone: 'UTC' },
    repositories: [{ owner: 'me', repo: 'demo' }, { owner: 'me', repo: 'other' }]
  });
  const result = await executor.execute(cfg);

  assert.equal(result.success, true);
  assert.equal(commits.mock.callCount(), 1);
  assert.equal(commits.mock.calls[0].arguments[1], 'other');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.repositories['me/demo'].counters.daily.count, 1);
  assert.equal(saved.repositories['me/other'].counters.daily.count, 1);
});
