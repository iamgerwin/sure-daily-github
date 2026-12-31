import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

// Isolate state, issue state and the run lock before the modules read them
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-lock-lost-'));
process.env.SDG_STATE_FILE = path.join(stateDir, 'state.json');
process.env.SDG_ISSUE_STATE_FILE = path.join(stateDir, 'issue-state.json');
process.env.GITHUB_TOKEN = 'ghp_test';

const { default: executor } = await import('../src/core/executor.js');
const { default: config } = await import('../src/config/loader.js');
const { default: CommitHandler } = await import('../src/github/commit-handler.js');
const { default: IssueHandler } = await import('../src/github/issue-handler.js');
const { default: AdvancedIssueHandler } = await import('../src/github/advanced-issue-handler.js');
const { default: state } = await import('../src/utils/state.js');
const { default: logger } = await import('../src/utils/logger.js');
const { RUN_LOCK_LOST_ERROR } = await import('../src/utils/run-lock.js');

function quiet(t) {
  for (const level of ['info', 'warn', 'error', 'debug']) mock.method(logger, level, () => {});
  t.after(() => mock.restoreAll());
}

// A lockLost check that turns true once `after` writes have happened
function loseAfter(after, counter) {
  return () => counter.count >= after;
}

test('the commit handler stops committing once the run lock is lost', async (t) => {
  quiet(t);
  const cfg = config.validate({
    general: { mode: 'commit', dailyTarget: 1 },
    repositories: [{ owner: 'lost', repo: 'one' }, { owner: 'lost', repo: 'two' }]
  });
  const handler = new CommitHandler('ghp_test');
  handler.delay = async () => {};
  const writes = { count: 0 };
  handler.client = {
    createOrUpdateFile: async () => {
      writes.count++;
      return { success: true, data: { commit: { sha: `sha${writes.count}` } } };
    }
  };
  handler.lockLost = loseAfter(1, writes);

  const results = await handler.processRepositories(cfg.repositories, cfg.contentTemplate, false, cfg);

  assert.equal(writes.count, 1, 'no commit is made after the lock is lost');
  const [first, second] = results;
  assert.equal(first.repo, 'one');
  assert.equal(first.success, true);
  assert.equal(second.repo, 'two');
  assert.equal(second.success, false);
  assert.equal(second.lockLost, true);
  assert.equal(second.error, RUN_LOCK_LOST_ERROR);
  assert.equal(state.getRepoState('lost', 'two').counters.daily.count, 0, 'the refused commit is not counted');
});

test('a dry run still previews after the run lock is lost', async (t) => {
  quiet(t);
  const handler = new CommitHandler('ghp_test');
  handler.lockLost = () => true;
  const repo = config.validate({
    general: { mode: 'commit' },
    repositories: [{ owner: 'lost', repo: 'preview' }]
  }).repositories[0];

  const result = await handler.createDailyCommit(repo, {}, true);

  assert.equal(result.success, true);
  assert.equal(result.dryRun, true);
});

test('the simple issue handler stops a batch once the run lock is lost', async (t) => {
  quiet(t);
  const cfg = config.validate({
    general: { mode: 'issue', dailyTarget: 3 },
    repositories: [{ owner: 'lost', repo: 'issues' }]
  });
  const handler = new IssueHandler('ghp_test');
  handler.delay = async () => {};
  const writes = { count: 0 };
  handler.createIssue = async () => {
    writes.count++;
    return { success: true, data: { number: writes.count, url: 'u', title: 't' } };
  };
  handler.lockLost = loseAfter(1, writes);

  const [result] = await handler.processRepositories(cfg.repositories, cfg.contentTemplate, false, cfg);

  assert.equal(writes.count, 1, 'no issue is created after the lock is lost');
  assert.equal(result.success, false, 'the repository is reported failed');
  assert.equal(result.successful, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.details[1].error, RUN_LOCK_LOST_ERROR);
  assert.equal(state.getRepoState('lost', 'issues').counters.daily.count, 1);
});

test('the advanced issue handler stops creating issues and does not overwrite the new holder\'s state', async (t) => {
  quiet(t);
  const cfg = config.validate({
    general: { mode: 'issue' },
    repositories: [
      { owner: 'lost', repo: 'a', dailyTarget: { min: 2, max: 3 } },
      { owner: 'lost', repo: 'b', dailyTarget: { min: 2, max: 3 } }
    ]
  });
  const handler = new AdvancedIssueHandler('ghp_test');
  handler.stateFile = path.join(stateDir, 'advanced-issue-state.json');
  handler.delay = async () => {};
  const writes = { count: 0 };
  handler.client = {
    issues: {
      create: async ({ repo }) => {
        writes.count++;
        return { data: { number: writes.count, html_url: 'u', title: repo } };
      }
    }
  };
  let lost = false;
  handler.lockLost = () => {
    if (!lost && writes.count >= 1) {
      lost = true;
      // The new holder records its own progress meanwhile
      fs.writeFileSync(handler.stateFile, JSON.stringify({ holder: 'other', repositories: {} }));
    }
    return lost;
  };

  const results = await handler.processRepositories(cfg.repositories, cfg.contentTemplate, false, cfg);

  assert.equal(writes.count, 1, 'no issue is created after the lock is lost');
  const refused = results.find(r => r.lockLost);
  assert.ok(refused, 'the second repository is reported as refused');
  assert.equal(refused.success, false);
  assert.equal(refused.error, RUN_LOCK_LOST_ERROR);
  assert.equal(JSON.parse(fs.readFileSync(handler.stateFile, 'utf8')).holder, 'other',
    'the final save is skipped, so the new holder\'s state survives');
});

test('execute reports a lock removed during the run as lost to the run', async (t) => {
  quiet(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-lock-lost-run-'));
  const previous = { file: process.env.SDG_RUN_LOCK_FILE, stale: process.env.SDG_RUN_LOCK_STALE_MS };
  process.env.SDG_RUN_LOCK_FILE = path.join(dir, 'run.lock');
  // A 40 ms stale age refreshes the held lock every 10 ms
  process.env.SDG_RUN_LOCK_STALE_MS = '40';
  t.after(() => {
    for (const [key, value] of [['SDG_RUN_LOCK_FILE', previous.file], ['SDG_RUN_LOCK_STALE_MS', previous.stale]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const seen = [];
  mock.method(executor, 'run', async (_cfg, { lockLost }) => {
    seen.push(lockLost());
    fs.rmSync(process.env.SDG_RUN_LOCK_FILE);
    for (let i = 0; i < 100 && !lockLost(); i++) await sleep(10);
    seen.push(lockLost());
    return { success: true };
  });

  await executor.execute({});

  assert.deepEqual(seen, [false, true]);
});

test('run hands the lockLost check to the handler it picks', async (t) => {
  quiet(t);
  const cfg = config.validate({
    general: { mode: 'commit' },
    repositories: [{ owner: 'lost', repo: 'wired' }]
  });
  const lockLost = () => false;
  let handed = null;
  mock.method(CommitHandler.prototype, 'init', async () => ({ success: true, user: 'me' }));
  mock.method(CommitHandler.prototype, 'processRepositories', async function () {
    handed = this.lockLost;
    return [];
  });

  const result = await executor.run(cfg, { lockLost });

  assert.equal(result.success, true);
  assert.equal(handed, lockLost);
});
