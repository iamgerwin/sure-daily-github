import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Isolate state and run lock before the executor imports them
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-executor-'));
process.env.SDG_STATE_FILE = path.join(stateDir, 'state.json');
process.env.GITHUB_TOKEN = 'ghp_test';

const { default: executor } = await import('../src/core/executor.js');
const { default: config } = await import('../src/config/loader.js');
const { default: state } = await import('../src/utils/state.js');

test('getStatus in simple issue mode reports issues created today in the configured timezone', async (t) => {
  // 12:00 UTC on Oct 14 is already Oct 15 in Kiritimati (UTC+14), so a UTC lookup would see a different day
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-14T12:00:00Z') });
  t.after(() => mock.timers.reset());

  const timezone = 'Pacific/Kiritimati';
  config.config = {
    general: { mode: 'issue', timezone, dryRun: false },
    repositories: [{ owner: 'me', repo: 'simple', enabled: true, dailyTarget: 2 }]
  };

  state.recordAction('me', 'simple', { type: 'issue', timezone });

  const result = await executor.getStatus();
  assert.equal(result.success, true);
  const [status] = result.status;
  assert.equal(status.today, 1);
  assert.equal(status.target, 2);
  assert.equal(status.needsCommit, true);

  state.recordAction('me', 'simple', { type: 'issue', timezone });
  const [after] = (await executor.getStatus()).status;
  assert.equal(after.today, 2);
  assert.equal(after.needsCommit, false);
});

test('getStatus in simple issue mode reports the randomization daily cap that run enforces', async (t) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-20T12:00:00Z') });
  t.after(() => mock.timers.reset());

  const timezone = 'UTC';
  config.config = {
    general: { mode: 'issue', timezone, dryRun: false },
    randomization: { enabled: true, issueCount: { min: 2, max: 4 } },
    repositories: [{ owner: 'me', repo: 'randomized', enabled: true, dailyTarget: 1 }]
  };

  state.recordAction('me', 'randomized', { type: 'issue', timezone });

  // dailyTarget 1 is already met, but run keeps creating issues up to the
  // target rolled from issueCount for today, which status reports unchanged
  const [status] = (await executor.getStatus()).status;
  assert.ok(status.target >= 2 && status.target <= 4, `rolled ${status.target}`);
  assert.equal(status.today, 1);
  assert.equal(status.needsCommit, true);
  assert.equal((await executor.getStatus()).status[0].target, status.target);

  for (let i = 1; i < status.target; i++) state.recordAction('me', 'randomized', { type: 'issue', timezone });
  const [after] = (await executor.getStatus()).status;
  assert.equal(after.target, status.target);
  assert.equal(after.today, status.target);
  assert.equal(after.needsCommit, false);
});

test('getStatus in simple issue mode uses timeVariations.daily when time variations are enabled', async (t) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-21T12:00:00Z') });
  t.after(() => mock.timers.reset());

  config.config = {
    general: { mode: 'issue', timezone: 'UTC', dryRun: false },
    randomization: {
      enabled: true,
      issueCount: { min: 1, max: 2 },
      timeVariations: { enabled: true, daily: { min: 3, max: 6 }, hourly: { min: 1, max: 1 } }
    },
    repositories: [{ owner: 'me', repo: 'varied', enabled: true, dailyTarget: 1 }]
  };

  state.recordAction('me', 'varied', { type: 'issue', timezone: 'UTC' });

  // The hourly cap pauses run for this hour, but today's target is not met
  const [status] = (await executor.getStatus()).status;
  // Rolled from timeVariations.daily, not issueCount (at most 2)
  assert.ok(status.target >= 3 && status.target <= 6, `rolled ${status.target}`);
  assert.equal(status.today, 1);
  assert.equal(status.needsCommit, true);
});

test('getStatus in simple issue mode reports a repo at its weekly cap as done, as run skips it', async (t) => {
  // A Wednesday: Monday and Tuesday of the same ISO week already used the cap
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-28T12:00:00Z') });
  t.after(() => mock.timers.reset());

  const timezone = 'UTC';
  config.config = {
    general: { mode: 'issue', timezone, dryRun: false },
    randomization: {
      enabled: true,
      issueCount: { min: 1, max: 2 },
      timeVariations: { enabled: true, daily: { min: 3, max: 6 }, weekly: { min: 2, max: 3 } }
    },
    repositories: [{ owner: 'me', repo: 'weekly', enabled: true, dailyTarget: 1 }]
  };

  for (const day of ['2026-10-26T09:00:00Z', '2026-10-27T09:00:00Z']) {
    state.recordAction('me', 'weekly', { type: 'issue', timezone, now: new Date(day) });
  }

  const [before] = (await executor.getStatus()).status;
  assert.equal(before.today, 0);
  assert.equal(before.needsCommit, true);

  state.recordAction('me', 'weekly', { type: 'issue', timezone });
  const handler = new (await import('../src/github/issue-handler.js')).default();
  assert.equal(handler.checkLimits(config.config.repositories[0], config.config).allowed, false);

  // Today's rolled daily target (3-6) is far off, but the weekly cap (3) keeps run away
  const [after] = (await executor.getStatus()).status;
  assert.equal(after.today, 1);
  assert.ok(after.target >= 3 && after.target <= 6, `rolled ${after.target}`);
  assert.equal(after.needsCommit, false);
});

test('getStatus leaves disabled repositories out of the commit-mode table and names them separately', async () => {
  config.config = {
    general: { mode: 'commit', timezone: 'UTC', dryRun: false },
    repositories: [
      { owner: 'me', repo: 'active', enabled: true, dailyTarget: 1 },
      { owner: 'me', repo: 'paused', enabled: false, dailyTarget: 1 }
    ]
  };

  const result = await executor.getStatus();
  assert.equal(result.success, true);
  assert.deepEqual(result.status.map(s => `${s.owner}/${s.repo}`), ['me/active']);
  assert.deepEqual(result.disabled, ['me/paused']);
});

test('getStatus leaves disabled repositories out of advanced issue-mode status', async () => {
  process.env.SDG_ISSUE_STATE_FILE = path.join(stateDir, 'issue-state.json');
  config.config = {
    general: { mode: 'issue', timezone: 'UTC', dryRun: false },
    repositories: [
      { owner: 'me', repo: 'active', enabled: true, dailyTarget: { min: 1, max: 3 } },
      { owner: 'me', repo: 'paused', enabled: false, dailyTarget: { min: 1, max: 3 }, intervalMinutes: 60 }
    ]
  };

  const result = await executor.getStatus();
  assert.equal(result.success, true);
  assert.deepEqual(result.status.repositories.map(s => s.repo), ['me/active']);
  assert.deepEqual(result.disabled, ['me/paused']);
});

test('getStatus reports no disabled repositories when all are enabled', async () => {
  config.config = {
    general: { mode: 'commit', timezone: 'UTC', dryRun: false },
    repositories: [{ owner: 'me', repo: 'active', enabled: true, dailyTarget: 1 }]
  };

  const result = await executor.getStatus();
  assert.deepEqual(result.disabled, []);
});
