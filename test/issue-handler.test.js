import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Point the shared StateManager at a temp file before the handler imports it
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-issue-'));
process.env.SDG_STATE_FILE = path.join(stateDir, 'state.json');

const { default: IssueHandler } = await import('../src/github/issue-handler.js');
const { default: state } = await import('../src/utils/state.js');
const { describeFailures, getRunExitCode } = await import('../src/core/executor.js');

const repoConfig = (repo) => ({
  owner: 'me',
  repo,
  enabled: true,
  dailyTarget: { min: 3, max: 3 }
});

function createHandler({ fail = false, failFrom = Infinity } = {}) {
  const handler = new IssueHandler('ghp_test');
  const calls = [];
  handler.delay = async () => {};
  handler.client = {
    octokit: {
      rest: {
        issues: {
          create: async (params) => {
            calls.push(params);
            if (fail || calls.length >= failFrom) throw new Error('boom');
            return { data: { number: calls.length, html_url: `https://x/${calls.length}`, title: params.title } };
          }
        }
      }
    }
  };
  return { handler, calls };
}

// Mirrors the summary computed by Executor.run
function summarize(results) {
  return {
    successful: results.filter(r => r.success && !r.skipped).length,
    skipped: results.filter(r => r.skipped).length,
    failed: results.filter(r => !r.success).length
  };
}

test('repo already at its daily limit is reported as skipped, not failed', async () => {
  for (let i = 0; i < 3; i++) state.recordAction('me', 'full');
  const { handler, calls } = createHandler();

  const results = await handler.processRepositories([repoConfig('full')], {}, false, {});

  assert.equal(calls.length, 0);
  assert.equal(results[0].success, true);
  assert.equal(results[0].skipped, true);
  assert.equal(results[0].reason, 'limit_reached');
  assert.deepEqual(summarize(results), { successful: 0, skipped: 1, failed: 0 });
});

test('maxPerExecution slot goes to a repo still within its limits', async () => {
  for (let i = 0; i < 3; i++) state.recordAction('me', 'done-first');
  const { handler, calls } = createHandler();
  const config = { repositorySelection: { strategy: 'sequential', maxPerExecution: 1 } };

  const results = await handler.processRepositories(
    [repoConfig('done-first'), repoConfig('open-second'), repoConfig('open-third')], {}, false, config
  );

  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.repo === 'open-second'));
  const byRepo = Object.fromEntries(results.map(r => [r.repo, r]));
  assert.equal(byRepo['done-first'].reason, 'limit_reached');
  assert.equal(byRepo['open-second'].successful, 3);
  assert.equal(byRepo['open-third'].reason, 'not_selected');
  assert.deepEqual(summarize(results), { successful: 1, skipped: 2, failed: 0 });
});

test('disabled repos are neither selected nor reported as limit reached', async () => {
  const { handler, calls } = createHandler();

  const results = await handler.processRepositories([{ ...repoConfig('off'), enabled: false }], {}, false, {});

  assert.equal(calls.length, 0);
  assert.deepEqual(results, []);
});

test('partial run that hits the limit counts as successful only', async () => {
  state.recordAction('me', 'partial');
  const { handler, calls } = createHandler();

  const results = await handler.processRepositories([repoConfig('partial')], {}, false, {});

  // Only the two issues left under the target of 3 are attempted
  assert.equal(calls.length, 2);
  assert.equal(results[0].count, 2);
  assert.equal(results[0].successful, 2);
  assert.equal(results[0].skippedCount, 0);
  assert.equal(results[0].skipped, false);
  assert.deepEqual(summarize(results), { successful: 1, skipped: 0, failed: 0 });
});

test('dry run previews only the issues the daily limit still allows', async () => {
  state.recordAction('me', 'dry-partial');
  const { handler, calls } = createHandler();

  const results = await handler.processRepositories([repoConfig('dry-partial')], {}, true, {});

  assert.equal(calls.length, 0);
  assert.equal(results[0].successful, 2);
  assert.equal(results[0].skippedCount, 0);
  assert.equal(results[0].details.length, 2);
  // Nothing recorded: the real run still has the same headroom
  assert.equal(state.getCounts('me', 'dry-partial').daily, 1);
});

test('createMultipleIssues stops dry-run previews at the remaining headroom', async () => {
  state.recordAction('me', 'dry-direct');
  const { handler, calls } = createHandler();

  const results = await handler.createMultipleIssues(repoConfig('dry-direct'), {}, 5, true, {});

  assert.equal(calls.length, 0);
  assert.equal(results.length, 3);
  assert.equal(results.filter(r => r.dryRun).length, 2);
  assert.equal(results[2].reason, 'limit_reached');
});

test('dry run stops previews at the hourly limit like a real run', async () => {
  const config = {
    randomization: {
      enabled: true,
      issueCount: { min: 4, max: 4 },
      timeVariations: { enabled: true, hourly: { min: 2, max: 2 }, daily: { min: 4, max: 4 } }
    }
  };
  const dry = createHandler();
  const real = createHandler();

  const [dryResult] = await dry.handler.processRepositories([repoConfig('dry-hourly')], {}, true, config);
  const [realResult] = await real.handler.processRepositories([repoConfig('dry-hourly')], {}, false, config);

  assert.equal(real.calls.length, 2);
  assert.equal(dryResult.successful, realResult.successful);
  assert.equal(dryResult.skippedCount, realResult.skippedCount);
});

test('remainingIssues is Infinity when no limit applies and never negative', () => {
  const { handler } = createHandler();
  for (let i = 0; i < 4; i++) state.recordAction('me', 'over-limit');

  assert.equal(handler.remainingIssues({ owner: 'me', repo: 'uncapped' }, {}), Infinity);
  assert.equal(handler.remainingIssues(repoConfig('over-limit'), {}), 0);
});

test('run where issue creation fails is reported as failed', async () => {
  const { handler } = createHandler({ fail: true });

  const results = await handler.processRepositories([repoConfig('broken')], {}, false, {});

  assert.equal(results[0].success, false);
  assert.equal(results[0].skipped, false);
  assert.equal(results[0].failed, 1);
  assert.deepEqual(summarize(results), { successful: 0, skipped: 0, failed: 1 });
});

test('run where a later issue fails after earlier ones succeed is reported as failed', async () => {
  const { handler, calls } = createHandler({ failFrom: 2 });

  const results = await handler.processRepositories([repoConfig('half-broken')], {}, false, {});

  assert.equal(calls.length, 2);
  assert.equal(results[0].success, false);
  assert.equal(results[0].skipped, false);
  assert.equal(results[0].successful, 1);
  assert.equal(results[0].failed, 1);
  assert.deepEqual(summarize(results), { successful: 0, skipped: 0, failed: 1 });
  assert.deepEqual(describeFailures(results), ['me/half-broken: boom']);
  assert.equal(getRunExitCode({ success: true, summary: summarize(results) }), 1);
});

for (const failAt of [1, 2]) {
  test(`multi-issue run recovers after API failure on issue ${failAt} without repeating counted issues`, async () => {
    const recoveringRepo = repoConfig(`batch-recovery-${failAt}`);
    const healthyRepo = repoConfig(`batch-healthy-${failAt}`);
    const { handler, calls } = createHandler();
    const create = handler.client.octokit.rest.issues.create;
    let attempts = 0;
    handler.client.octokit.rest.issues.create = async (params) => {
      attempts++;
      if (attempts === failAt) {
        calls.push(params);
        throw new Error('temporary issue service failure');
      }
      return create(params);
    };

    const first = await handler.processRepositories([recoveringRepo, healthyRepo], {}, false, {});

    assert.deepEqual(calls.map(call => call.repo), [
      ...Array(failAt).fill(recoveringRepo.repo),
      ...Array(3).fill(healthyRepo.repo)
    ]);
    assert.equal(first[0].successful, failAt - 1);
    assert.equal(first[0].failed, 1);
    assert.equal(first[0].details.length, failAt);
    assert.equal(first[1].successful, 3);
    assert.deepEqual(describeFailures(first), [`me/${recoveringRepo.repo}: temporary issue service failure`]);
    assert.equal(getRunExitCode({ success: true, summary: summarize(first) }), 1);

    // Reload from disk as the next CLI process would: failed API calls must not
    // consume quota, and issues created before the failure must stay counted.
    state.state = state.load();
    assert.equal(state.getCounts('me', recoveringRepo.repo).daily, failAt - 1);
    assert.equal(state.getRepoState('me', recoveringRepo.repo).totals.issues, failAt - 1);
    assert.equal(state.getCounts('me', healthyRepo.repo).daily, 3);
    const beforeRecovery = calls.length;

    const second = await handler.processRepositories([recoveringRepo, healthyRepo], {}, false, {});
    const byRepo = Object.fromEntries(second.map(result => [result.repo, result]));
    assert.equal(byRepo[recoveringRepo.repo].successful, 4 - failAt);
    assert.equal(byRepo[recoveringRepo.repo].failed, 0);
    assert.equal(byRepo[healthyRepo.repo].reason, 'limit_reached');
    assert.deepEqual(calls.slice(beforeRecovery).map(call => call.repo), Array(4 - failAt).fill(recoveringRepo.repo));
    assert.equal(getRunExitCode({ success: true, summary: summarize(second) }), 0);

    state.state = state.load();
    for (const repo of [recoveringRepo, healthyRepo]) {
      assert.equal(state.getCounts('me', repo.repo).daily, 3);
      assert.equal(state.getRepoState('me', repo.repo).totals.issues, 3);
    }

    const third = await handler.processRepositories([recoveringRepo, healthyRepo], {}, false, {});
    assert.ok(third.every(result => result.skipped && result.reason === 'limit_reached'));
    assert.equal(calls.length, beforeRecovery + 4 - failAt);
  });
}

test('generateIssueContent renders date and time in the configured timezone', () => {
  const { handler } = createHandler();
  const now = new Date('2026-10-14T23:30:05Z');

  const content = handler.generateIssueContent({ title: 'Update ${date}', body: '${time} ${timestamp}' }, 'Asia/Manila', now);

  assert.deepEqual(content, { title: 'Update 2026-10-15', body: '07:30:05 2026-10-14T23:30:05.000Z' });
});

test('createDailyIssue passes the configured timezone to issue templates', async () => {
  const { handler, calls } = createHandler();
  const timezone = 'Pacific/Kiritimati';
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());

  await handler.createDailyIssue(repoConfig('tz'), { title: '${date}' }, false, null, { general: { timezone } });

  assert.equal(calls[0].title, localDate);
});

test('createDailyIssue fills ${repo} in the issue title and body', async () => {
  const { handler, calls } = createHandler();

  await handler.createDailyIssue(repoConfig('shop'), { title: 'Update for ${repo}', body: 'Repo: ${repo}, ${repo}' }, false, null, {});

  assert.equal(calls[0].title, 'Update for shop');
  assert.equal(calls[0].body, 'Repo: shop, shop');
});

test('createDailyIssue fills ${owner} in the issue title and body', async () => {
  const { handler, calls } = createHandler();

  await handler.createDailyIssue({ ...repoConfig('owned'), owner: 'acme-org' }, { title: '${owner}/${repo} update', body: 'Owner: ${owner}, ${owner}' }, false, null, {});

  assert.equal(calls[0].title, 'acme-org/owned update');
  assert.equal(calls[0].body, 'Owner: acme-org, acme-org');
});

test('generateIssueContent leaves ${owner} as written when no owner is given', () => {
  const { handler } = createHandler();

  const content = handler.generateIssueContent({ title: '${owner}/${repo}', body: 'x' }, 'UTC', new Date(), 'demo');

  assert.equal(content.title, '${owner}/demo');
});

test('generateIssueContent leaves ${repo} as written when no repository is given', () => {
  const { handler } = createHandler();

  const content = handler.generateIssueContent({ title: '${repo}', body: 'x' }, 'UTC', new Date());

  assert.equal(content.title, '${repo}');
});

test('generateIssueContent caps a rendered title and body at GitHub\'s issue limits', () => {
  const { handler } = createHandler();

  const content = handler.generateIssueContent(
    { title: `${'Long title '.repeat(30)}\${date}`, body: 'x'.repeat(70000) },
    'UTC',
    new Date('2026-10-15T00:00:00Z')
  );

  assert.equal(content.title.length <= 256, true);
  assert.ok(content.title.startsWith('Long title Long title'));
  assert.ok(content.title.endsWith('...'));
  assert.ok(content.body.length <= 65536);
  assert.match(content.body, /truncated to fit GitHub's issue size limit\)$/);
});

test('createDailyIssue counts an issue in the day it is dated, not the day the API call returns', async () => {
  const { handler, calls } = createHandler();
  const lastSecond = new Date('2026-10-14T15:59:59Z'); // 23:59:59 in Asia/Manila
  const nextDay = new Date('2026-10-14T16:00:01Z'); // 00:00:01 the next day
  const target = { ...repoConfig('midnight'), dailyTarget: { min: 1, max: 1 } };
  const config = { general: { timezone: 'Asia/Manila' } };

  await handler.createDailyIssue(target, { title: '${date}' }, false, null, config, lastSecond);
  assert.equal(calls[0].title, '2026-10-14');
  assert.equal(state.getCounts('me', 'midnight', 'Asia/Manila', lastSecond).daily, 1);

  // The next day's limit is still open
  const next = await handler.createDailyIssue(target, { title: '${date}' }, false, null, config, nextDay);
  assert.equal(next.skipped, undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].title, '2026-10-15');
  assert.equal(state.getCounts('me', 'midnight', 'Asia/Manila', nextDay).daily, 1);
});

test('processRepositories selects, dates and counts every issue in a run from one clock reading', async () => {
  const { handler, calls } = createHandler();
  const lastSecond = new Date('2026-10-14T15:59:59Z'); // 23:59:59 in Asia/Manila
  const nextDay = new Date('2026-10-14T16:00:01Z');
  const config = { general: { timezone: 'Asia/Manila' } };
  // Already at its limit on the run's day, though not on the host clock's day
  const done = { ...repoConfig('run-clock-done'), dailyTarget: { min: 1, max: 1 } };
  state.recordAction('me', 'run-clock-done', { type: 'issue', timezone: 'Asia/Manila', now: lastSecond });
  const open = { ...repoConfig('run-clock'), dailyTarget: { min: 2, max: 2 } };

  // The issue delays are stubbed, so without one reading the batch would be
  // sized, dated and counted against the host clock instead of the run's
  const results = await handler.processRepositories([done, open], { title: '${date}' }, false, config, lastSecond);

  assert.deepEqual(results.map(r => [r.repo, r.skipped, r.reason]), [
    ['run-clock-done', true, 'limit_reached'],
    ['run-clock', false, undefined]
  ]);
  assert.deepEqual(calls.map(c => [c.repo, c.title]), [['run-clock', '2026-10-14'], ['run-clock', '2026-10-14']]);
  assert.equal(state.getCounts('me', 'run-clock', 'Asia/Manila', lastSecond).daily, 2);
  assert.equal(state.getCounts('me', 'run-clock', 'Asia/Manila', nextDay).daily, 0);
});

test('a dry run sizes its previews against the run clock reading', async () => {
  const { handler, calls } = createHandler();
  const at = new Date('2026-10-14T15:59:59Z');
  const config = { general: { timezone: 'Asia/Manila' } };
  const repo = { ...repoConfig('run-clock-dry'), dailyTarget: { min: 3, max: 3 } };
  // Two of the three are already created on the run's day
  state.recordAction('me', 'run-clock-dry', { type: 'issue', timezone: 'Asia/Manila', now: at });
  state.recordAction('me', 'run-clock-dry', { type: 'issue', timezone: 'Asia/Manila', now: at });

  const results = await handler.processRepositories([repo], { title: '${date}' }, true, config, at);

  assert.equal(calls.length, 0);
  assert.equal(results[0].count, 1);
  assert.equal(results[0].dryRun, true);
  assert.deepEqual(results[0].preview, { title: '2026-10-14', labels: ['automated'] });
});

test('rate-limit delays only separate real API calls, never trail the last repo', async () => {
  const { handler, calls } = createHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };

  await handler.processRepositories([repoConfig('pace-a'), repoConfig('pace-b')], {}, false, {});

  assert.equal(calls.length, 6);
  assert.deepEqual(delays, [2000, 2000, 1000, 2000, 2000]);
});

test('dry runs and limit-reached repos do not wait on rate-limit delays', async () => {
  for (let i = 0; i < 3; i++) state.recordAction('me', 'pace-full');
  const { handler, calls } = createHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };

  await handler.processRepositories([repoConfig('pace-dry-a'), repoConfig('pace-dry-b')], {}, true, {});
  await handler.processRepositories([repoConfig('pace-full')], {}, false, {});

  assert.equal(calls.length, 0);
  assert.deepEqual(delays, []);
});

const fixedRepo = (repo) => ({ ...repoConfig(repo), dailyTarget: { min: 1, max: 1 } });

test('enabled randomization issueCount replaces the repository dailyTarget as the daily cap', async () => {
  const { handler, calls } = createHandler();
  const config = { randomization: { enabled: true, issueCount: { min: 3, max: 3 } } };

  const results = await handler.processRepositories([fixedRepo('rand-count')], {}, false, config);

  assert.equal(calls.length, 3);
  assert.equal(results[0].successful, 3);
  assert.equal(results[0].skippedCount, 0);
  assert.equal(handler.checkLimits(fixedRepo('rand-count'), config).allowed, false);
});

test('timeVariations.daily max is the daily cap when time variations are enabled', async () => {
  const { handler, calls } = createHandler();
  const config = {
    randomization: {
      enabled: true,
      issueCount: { min: 1, max: 1 },
      timeVariations: { enabled: true, daily: { min: 2, max: 2 } }
    }
  };

  const results = await handler.processRepositories([fixedRepo('rand-daily')], {}, false, config);

  assert.equal(calls.length, 2);
  assert.equal(results[0].successful, 2);
  assert.equal(handler.checkLimits(fixedRepo('rand-daily'), config).limits.dailyMax, 2);
});

test('time variations without a daily range create issueCount issues, matching the daily cap', async () => {
  const { handler, calls } = createHandler();
  const config = {
    randomization: {
      enabled: true,
      issueCount: { min: 3, max: 3 },
      timeVariations: { enabled: true, weekly: { min: 10, max: 10 } }
    }
  };

  const results = await handler.processRepositories([fixedRepo('rand-no-daily')], {}, false, config);

  assert.equal(calls.length, 3);
  assert.equal(results[0].successful, 3);
  assert.equal(handler.checkLimits(fixedRepo('rand-no-daily'), config).limits.dailyMax, 3);
});

test('an issueCount range caps each day at one rolled target, not at its max', async () => {
  const { handler, calls } = createHandler();
  const config = { randomization: { enabled: true, issueCount: { min: 2, max: 5 } } };
  const repo = fixedRepo('rand-rolled');
  // Today's target was rolled as 2; later runs that day must stop there
  const day = state.getPeriodKeys('UTC', new Date()).daily;
  state.getRepoState('me', 'rand-rolled').dailyTarget = { day, min: 2, max: 5, value: 2 };

  await handler.processRepositories([repo], {}, false, config);
  await handler.processRepositories([repo], {}, false, config);
  await handler.processRepositories([repo], {}, false, config);

  assert.equal(calls.length, 2);
  const { allowed, limits } = handler.checkLimits(repo, config);
  assert.equal(allowed, false);
  assert.equal(limits.dailyMax, 2);
});

test('one run creates every issue today\'s rolled target allows, not a second lower roll', async () => {
  const config = { randomization: { enabled: true, issueCount: { min: 2, max: 5 } } };
  const day = state.getPeriodKeys('UTC', new Date()).daily;
  // A per-run count rolled from the same range used to stop the run below the
  // day's target, so a once-a-day schedule fell short on most days
  for (let i = 0; i < 10; i++) {
    const { handler, calls } = createHandler();
    const name = `rand-one-run-${i}`;
    state.getRepoState('me', name).dailyTarget = { day, min: 2, max: 5, value: 5 };

    const results = await handler.processRepositories([fixedRepo(name)], {}, false, config);

    assert.equal(calls.length, 5);
    assert.equal(results[0].successful, 5);
    assert.equal(results[0].skippedCount, 0);
    assert.equal(handler.checkLimits(fixedRepo(name), config).allowed, false);
  }
});

test('an hourly cap limits how many issues one run creates without a skipped attempt', async () => {
  const { handler, calls } = createHandler();
  const config = {
    randomization: {
      enabled: true,
      issueCount: { min: 6, max: 6 },
      timeVariations: { enabled: true, hourly: { min: 2, max: 2 }, daily: { min: 6, max: 6 } }
    }
  };

  const results = await handler.processRepositories([fixedRepo('rand-hourly-run')], {}, false, config);

  assert.equal(calls.length, 2);
  assert.equal(results[0].count, 2);
  assert.equal(results[0].successful, 2);
  assert.equal(results[0].skippedCount, 0);
});

test('an issueCount range rolls a target within the range and keeps it for the day', () => {
  const { handler } = createHandler();
  const config = { randomization: { enabled: true, issueCount: { min: 3, max: 9 } } };
  const repo = fixedRepo('rand-stable');

  const first = handler.checkLimits(repo, config).limits.dailyMax;
  assert.ok(Number.isInteger(first) && first >= 3 && first <= 9, `rolled ${first}`);
  for (let i = 0; i < 10; i++) {
    assert.equal(handler.checkLimits(repo, config).limits.dailyMax, first);
  }
  assert.equal(state.getRepoState('me', 'rand-stable').dailyTarget.value, first);
});

test('a timeVariations.daily range rolls the daily cap for the next day anew', () => {
  const { handler } = createHandler();
  const config = {
    randomization: {
      enabled: true,
      issueCount: { min: 1, max: 1 },
      timeVariations: { enabled: true, daily: { min: 4, max: 8 } }
    }
  };
  const repo = fixedRepo('rand-next-day');
  const today = new Date('2026-11-10T12:00:00Z');
  const tomorrow = new Date('2026-11-11T12:00:00Z');

  const target = handler.checkLimits(repo, config, null, today).limits.dailyMax;
  assert.ok(target >= 4 && target <= 8);
  handler.checkLimits(repo, config, null, tomorrow);
  assert.equal(state.getRepoState('me', 'rand-next-day').dailyTarget.day, '2026-11-11');
});

test('disabled randomization keeps the repository dailyTarget as the daily cap', () => {
  const { handler } = createHandler();
  const config = { randomization: { enabled: false, issueCount: { min: 5, max: 5 } } };

  assert.equal(handler.checkLimits(fixedRepo('rand-off'), config).limits.dailyMax, 1);
});

test('disabled randomization does not apply timeVariations hourly or weekly caps', async () => {
  const { handler, calls } = createHandler();
  const config = {
    randomization: {
      enabled: false,
      timeVariations: { enabled: true, hourly: { min: 1, max: 1 }, weekly: { min: 1, max: 1 } }
    }
  };

  const results = await handler.processRepositories([repoConfig('rand-off-caps')], {}, false, config);

  // The repository dailyTarget of 3 is the only limit
  assert.equal(calls.length, 3);
  assert.equal(results[0].successful, 3);
  const { limits } = handler.checkLimits(repoConfig('rand-off-caps'), config);
  assert.deepEqual(limits, { hourlyMax: Infinity, dailyMax: 3, weeklyMax: Infinity });
});

test('disabled randomization ignores an unvalidated timeVariations cap that would block every issue', () => {
  const { handler } = createHandler();
  // Validation skips timeVariations while randomization is disabled, so a zero
  // max reaches checkLimits; it must not hold the repository at zero issues
  const config = {
    randomization: { enabled: false, timeVariations: { enabled: true, hourly: { min: 0, max: 0 } } }
  };

  assert.equal(handler.checkLimits(fixedRepo('rand-off-zero'), config).allowed, true);
});

test('enabled randomization with time variations off applies no hourly or weekly cap', () => {
  const { handler } = createHandler();
  const config = {
    randomization: {
      enabled: true,
      issueCount: { min: 2, max: 2 },
      timeVariations: { enabled: false, hourly: { min: 1, max: 1 }, weekly: { min: 1, max: 1 } }
    }
  };

  assert.deepEqual(handler.checkLimits(fixedRepo('rand-tv-off'), config).limits, { hourlyMax: Infinity, dailyMax: 2, weeklyMax: Infinity });
});

test('an unwritable state file fails the run before any issue is created', async (t) => {
  const { handler, calls } = createHandler();
  t.mock.method(fs, 'renameSync', () => { throw new Error('read-only file system'); });

  const results = await handler.processRepositories([repoConfig('unsaved')], {}, false, {});
  fs.renameSync.mock.restore();

  assert.equal(calls.length, 0);
  assert.equal(results[0].success, false);
  assert.match(describeFailures(results)[0], /Could not save state to .*: read-only file system/);
  assert.equal(getRunExitCode({ success: true, summary: summarize(results) }), 1);
});

for (const target of [1, 3]) {
  test(`a post-creation state save failure stops a ${target}-issue batch and allows recovery`, async (t) => {
    const repo = `save-after-create-${target}`;
    const config = { ...repoConfig(repo), dailyTarget: { min: target, max: target } };
    const { handler, calls } = createHandler();
    const delays = [];
    handler.delay = async (ms) => { delays.push(ms); };
    state.getCounts('me', repo);
    const before = structuredClone(state.getRepoState('me', repo));
    const renameSync = fs.renameSync;
    let saves = 0;
    const rename = t.mock.method(fs, 'renameSync', (...args) => {
      saves++;
      // The preflight succeeds; the count cannot be persisted after creation.
      if (saves === 2) throw new Error('disk full after issue creation');
      return renameSync(...args);
    });

    const failed = await handler.processRepositories([config], {}, false, {});
    rename.mock.restore();

    assert.equal(saves, 2);
    assert.equal(calls.length, 1, 'the issue already exists, but no further issues should be attempted');
    assert.deepEqual(delays, [], 'a failed batch must not wait before stopping');
    assert.equal(failed[0].success, false);
    assert.equal(Boolean(failed[0].skipped), false);
    assert.match(describeFailures(failed)[0], /Could not save state to .*: disk full after issue creation/);
    assert.equal(getRunExitCode({ success: true, summary: summarize(failed) }), 1);
    assert.deepEqual(state.getRepoState('me', repo), before, 'the unsaved count is rolled back in memory');
    const persisted = () => JSON.parse(fs.readFileSync(process.env.SDG_STATE_FILE, 'utf8')).repositories[`me/${repo}`];
    assert.deepEqual(persisted(), before, 'the preflight file survives the failed atomic replacement');
    assert.equal(fs.existsSync(`${process.env.SDG_STATE_FILE}.${process.pid}.tmp`), false);

    // Saving another repository must not accidentally persist the failed count.
    state.recordAction('me', `${repo}-other`);
    assert.deepEqual(persisted(), before);

    const recovered = await handler.processRepositories([config], {}, false, {});
    assert.equal(recovered[0].success, true);
    assert.equal(getRunExitCode({ success: true, summary: summarize(recovered) }), 0);
    assert.equal(calls.length, target + 1);
    assert.equal(state.getCounts('me', repo).daily, target);
    assert.equal(persisted().counters.daily.count, target);
    assert.equal(persisted().totals.issues, target);

    const capped = await handler.processRepositories([config], {}, false, {});
    assert.equal(capped[0].reason, 'limit_reached');
    assert.equal(calls.length, target + 1);
  });
}

test('a simple issue-mode dry run previews the rendered title and labels', async () => {
  const { handler, calls } = createHandler();
  const now = new Date('2026-03-10T08:00:00Z');
  const result = await handler.createDailyIssue(
    { ...repoConfig('preview'), labels: ['daily', 'bot'] },
    { title: '${repo} log ${date}' }, true, null, {}, now
  );

  assert.equal(result.dryRun, true);
  assert.deepEqual(result.preview, { title: 'preview log 2026-03-10', labels: ['daily', 'bot'] });
  assert.equal(calls.length, 0);
});

test('simple issue mode sends each repository label once, keeping the first spelling', async () => {
  const { handler, calls } = createHandler();
  const repo = { ...repoConfig('dup-labels'), labels: ['automated', 'Bug', 'automated', 'bug', 'docs'] };

  const preview = await handler.createDailyIssue(repo, {}, true);
  assert.deepEqual(preview.preview.labels, ['automated', 'Bug', 'docs']);

  const result = await handler.createDailyIssue(repo, {}, false);
  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].labels, ['automated', 'Bug', 'docs']);
});

test('a simple issue-mode dry run previews the default labels when none are configured', async () => {
  const { handler } = createHandler();
  const result = await handler.createDailyIssue(repoConfig('preview-default'), {}, true);

  assert.match(result.preview.title, /^Daily Update - \d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(result.preview.labels, ['automated']);
});

test('init reports why GitHub authentication failed', async () => {
  const handler = new IssueHandler('ghp_test');
  handler.client.validate = async () => ({ success: false, error: 'Request timed out' });
  await assert.rejects(() => handler.init(), { message: 'GitHub authentication failed: Request timed out' });
});

// A dailyTarget of 1 (the loader's normalized { min: 1, max: 1 }) rolls a count
// of one, which processRepositories sends through createDailyIssue directly
// instead of createMultipleIssues
test('a repo with a daily target of one gets exactly one issue per day', async () => {
  const { handler, calls } = createHandler();
  const repo = { ...fixedRepo('single'), labels: ['daily'] };

  const [first] = await handler.processRepositories([repo], { title: '${repo} ${date}' }, false, {});

  assert.equal(calls.length, 1);
  assert.equal(calls[0].owner, 'me');
  assert.equal(calls[0].repo, 'single');
  assert.match(calls[0].title, /^single \d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(calls[0].labels, ['daily']);
  assert.equal(first.success, true);
  assert.equal(first.count, 1);
  assert.equal(first.data.number, 1);
  assert.equal(state.getCounts('me', 'single').daily, 1);

  const second = await handler.processRepositories([repo], {}, false, {});
  assert.equal(calls.length, 1);
  assert.deepEqual(second, [{ owner: 'me', repo: 'single', success: true, skipped: true, reason: 'limit_reached' }]);
});

test('a failed single issue is reported as failed and not counted', async () => {
  const { handler } = createHandler({ fail: true });

  const results = await handler.processRepositories([fixedRepo('single-broken')], {}, false, {});

  assert.equal(results.length, 1);
  assert.equal(results[0].success, false);
  assert.equal(results[0].count, 1);
  assert.equal(results[0].error, 'boom');
  assert.deepEqual(summarize(results), { successful: 0, skipped: 0, failed: 1 });
  assert.equal(getRunExitCode({ success: true, summary: summarize(results) }), 1);
  assert.equal(state.getCounts('me', 'single-broken').daily, 0);
});

test('a single-issue dry run previews the issue without creating or counting it', async () => {
  const { handler, calls } = createHandler();

  const [result] = await handler.processRepositories([fixedRepo('single-dry')], {}, true, {});

  assert.equal(calls.length, 0);
  assert.equal(result.dryRun, true);
  assert.equal(result.count, 1);
  assert.match(result.preview.title, /^Daily Update - \d{4}-\d{2}-\d{2}$/);
  assert.equal(state.getCounts('me', 'single-dry').daily, 0);
});

test('single-issue repos wait once between them and not after the last', async () => {
  const { handler, calls } = createHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };

  const results = await handler.processRepositories([fixedRepo('single-a'), fixedRepo('single-b')], {}, false, {});

  assert.equal(calls.length, 2);
  assert.deepEqual(results.map(r => [r.repo, r.success, r.count]), [['single-a', true, 1], ['single-b', true, 1]]);
  assert.deepEqual(delays, [1000]);
});
