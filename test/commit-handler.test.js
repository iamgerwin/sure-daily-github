import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Point the shared StateManager at a temp file before the handler imports it
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-commit-'));
process.env.SDG_STATE_FILE = path.join(stateDir, 'state.json');

const { default: CommitHandler } = await import('../src/github/commit-handler.js');
const { default: state } = await import('../src/utils/state.js');

// Shape produced by config loader normalization
const repoConfig = {
  owner: 'me',
  repo: 'demo',
  enabled: true,
  branch: 'main',
  dailyTarget: { min: 2, max: 2 },
  path: 'daily-updates',
  commitMessage: 'docs: daily update ${date}'
};

test('createDailyCommit proceeds when normalized dailyTarget is not yet met', async () => {
  const handler = new CommitHandler('ghp_test');
  const result = await handler.createDailyCommit(repoConfig, {}, true);
  assert.equal(result.skipped, undefined);
  assert.equal(result.dryRun, true);
});

test('createDailyCommit commits until dailyTarget.max, then skips', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.client = {
    createOrUpdateFile: async (...args) => {
      calls.push(args);
      return { success: true, data: { commit: { sha: `sha${calls.length}` } } };
    }
  };

  const first = await handler.createDailyCommit({ ...repoConfig, repo: 'limit' }, {}, false);
  const second = await handler.createDailyCommit({ ...repoConfig, repo: 'limit' }, {}, false);
  const third = await handler.createDailyCommit({ ...repoConfig, repo: 'limit' }, {}, false);

  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(third.skipped, true);
  assert.equal(calls.length, 2);
  assert.equal(state.getCounts('me', 'limit').daily, 2);
});

test('getStatus reports a numeric target for normalized dailyTarget', async () => {
  const handler = new CommitHandler('ghp_test');
  const [status] = await handler.getStatus([{ ...repoConfig, repo: 'status' }]);
  assert.equal(status.target, 2);
  assert.equal(status.needsCommit, true);
});

test('getStatus counts issue actions toward today (simple issue mode)', async () => {
  const handler = new CommitHandler('ghp_test');
  state.recordAction('me', 'issues', { type: 'issue' });
  state.recordAction('me', 'issues', { type: 'issue' });

  const [status] = await handler.getStatus([{ ...repoConfig, repo: 'issues' }]);
  assert.equal(status.today, 2);
  assert.equal(status.needsCommit, false);
});

test('getStatus does not report a commit for a repository that never committed', async () => {
  const handler = new CommitHandler('ghp_test');
  state.recordAction('me', 'no-commits', { type: 'issue' });

  const [status] = await handler.getStatus([{ ...repoConfig, repo: 'no-commits' }]);
  assert.equal(status.lastCommit, null);
  assert.equal(status.total, 0);
});

test('commit message, file path and content use the configured timezone date', async () => {
  const handler = new CommitHandler('ghp_test');
  const now = new Date('2026-10-14T23:30:05Z');

  assert.equal(handler.generateCommitMessage('docs: ${date} ${repo}', 'demo', 'Asia/Manila', now), 'docs: 2026-10-15 demo');
  assert.equal(handler.generateFilePath('daily', 'demo', 'Asia/Manila', now), `daily/2026-10-15-${now.getTime()}.md`);
  assert.equal(handler.generateContent({ body: '${date} ${time}' }, 'Asia/Manila', now), '2026-10-15 07:30:05');
});

test('createDailyCommit renders templates in the configured timezone', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.client = {
    createOrUpdateFile: async (...args) => {
      calls.push(args);
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };
  // Pick a zone whose local date differs from UTC right now
  const utcDate = new Date().toISOString().split('T')[0];
  const timezone = ['Pacific/Kiritimati', 'Pacific/Pago_Pago']
    .find(tz => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()) !== utcDate);
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());

  await handler.createDailyCommit({ ...repoConfig, repo: 'tz' }, { body: '${date}' }, false, timezone);

  const [, , filePath, content, message] = calls[0];
  assert.equal(message, `docs: daily update ${localDate}`);
  assert.equal(content, localDate);
  assert.ok(filePath.startsWith(`daily-updates/${localDate}-`));
});

test('createDailyCommit fills ${repo} in the file content like the commit message', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.client = {
    createOrUpdateFile: async (...args) => {
      calls.push(args);
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };

  await handler.createDailyCommit({ ...repoConfig, repo: 'content-repo' }, { body: '# ${repo}\n${repo}' }, false);

  const [, , , content] = calls[0];
  assert.equal(content, '# content-repo\ncontent-repo');
});

test('createDailyCommit fills ${owner} in the commit message and file content', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.client = {
    createOrUpdateFile: async (...args) => {
      calls.push(args);
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };

  await handler.createDailyCommit(
    { ...repoConfig, owner: 'acme-org', repo: 'owner-repo', commitMessage: 'docs: ${owner}/${repo} update' },
    { body: 'Owner: ${owner}, ${owner}' },
    false
  );

  const [, , , content, message] = calls[0];
  assert.equal(message, 'docs: acme-org/owner-repo update');
  assert.equal(content, 'Owner: acme-org, acme-org');
});

test('commit templates leave ${owner} as written when no owner is given', () => {
  const handler = new CommitHandler('ghp_test');
  const now = new Date('2026-10-14T23:30:05Z');

  assert.equal(handler.generateCommitMessage('docs: ${owner}/${repo}', 'demo', 'UTC', now), 'docs: ${owner}/demo');
  assert.equal(handler.generateContent({ body: '${owner}' }, 'UTC', now, 'demo'), '${owner}');
});

test('commit message renders ${time} and ${timestamp} like the content template', () => {
  const handler = new CommitHandler('ghp_test');
  const now = new Date('2026-10-14T23:30:05Z');

  assert.equal(
    handler.generateCommitMessage('docs: ${repo} ${date} ${time} (${timestamp})', 'demo', 'Asia/Manila', now),
    'docs: demo 2026-10-15 07:30:05 (2026-10-14T23:30:05.000Z)'
  );
});

test('createDailyCommit dates the message, file and content from one clock reading', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.client = {
    createOrUpdateFile: async (...args) => {
      calls.push(args);
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };
  const now = new Date('2026-10-14T15:59:59Z'); // 23:59:59 in Asia/Manila

  await handler.createDailyCommit(
    { ...repoConfig, repo: 'clock', commitMessage: 'docs: ${date} ${time}' },
    { body: '${date} ${time}' },
    false,
    'Asia/Manila',
    now
  );

  const [, , filePath, content, message] = calls[0];
  assert.equal(message, 'docs: 2026-10-14 23:59:59');
  assert.equal(content, '2026-10-14 23:59:59');
  assert.equal(filePath, `daily-updates/2026-10-14-${now.getTime()}.md`);
});

test('createDailyCommit counts a commit in the day it is dated, not the day the API call returns', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.client = {
    createOrUpdateFile: async (...args) => {
      calls.push(args);
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };
  const lastSecond = new Date('2026-10-14T15:59:59Z'); // 23:59:59 in Asia/Manila
  const nextDay = new Date('2026-10-14T16:00:01Z'); // 00:00:01 the next day
  const target = { ...repoConfig, repo: 'midnight', dailyTarget: { min: 1, max: 1 } };

  await handler.createDailyCommit(target, {}, false, 'Asia/Manila', lastSecond);
  assert.equal(state.getCounts('me', 'midnight', 'Asia/Manila', lastSecond).daily, 1);
  assert.equal(state.getRepoState('me', 'midnight').lastCommitDate, '2026-10-14');

  // The next day's target is still open
  const next = await handler.createDailyCommit(target, {}, false, 'Asia/Manila', nextDay);
  assert.equal(next.skipped, undefined);
  assert.equal(calls.length, 2);
  assert.equal(state.getCounts('me', 'midnight', 'Asia/Manila', nextDay).daily, 1);
});

function stubbedHandler() {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.delay = async () => {};
  handler.client = {
    createOrUpdateFile: async (owner, repo) => {
      calls.push(repo);
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };
  return { handler, calls };
}

const selectionRepos = ['sel-a', 'sel-b', 'sel-c'].map(repo => ({ ...repoConfig, repo, dailyTarget: { min: 1, max: 1 } }));

test('processRepositories commits to every enabled repo when repositorySelection is omitted', async () => {
  const { handler, calls } = stubbedHandler();
  const repos = [
    ...selectionRepos.map(r => ({ ...r, repo: `all-${r.repo}` })),
    { ...repoConfig, repo: 'all-disabled', enabled: false }
  ];

  const results = await handler.processRepositories(repos, {}, false, {});

  assert.deepEqual(calls, ['all-sel-a', 'all-sel-b', 'all-sel-c']);
  assert.equal(results.length, 3);
  assert.ok(results.every(r => r.success && !r.skipped));
});

test('processRepositories honors repositorySelection.maxPerExecution in commit mode', async () => {
  const { handler, calls } = stubbedHandler();
  const repos = selectionRepos.map(r => ({ ...r, repo: `max-${r.repo}` }));

  const results = await handler.processRepositories(repos, {}, false, {
    repositorySelection: { strategy: 'sequential', maxPerExecution: 1 }
  });

  assert.deepEqual(calls, ['max-sel-a']);
  const notSelected = results.filter(r => r.reason === 'not_selected').map(r => r.repo);
  assert.deepEqual(notSelected, ['max-sel-b', 'max-sel-c']);
  assert.ok(results.every(r => r.success));
});

test('processRepositories does not spend selection slots on repos whose target is met', async () => {
  const { handler, calls } = stubbedHandler();
  const repos = selectionRepos.map(r => ({ ...r, repo: `met-${r.repo}` }));
  state.recordCommit('me', 'met-sel-a');

  const results = await handler.processRepositories(repos, {}, false, {
    repositorySelection: { strategy: 'sequential', maxPerExecution: 1 }
  });

  assert.deepEqual(calls, ['met-sel-b']);
  assert.equal(results.find(r => r.repo === 'met-sel-a').reason, 'target_met');
  assert.equal(results.find(r => r.repo === 'met-sel-c').reason, 'not_selected');
});

test('processRepositories rotates repos across runs with round-robin in commit mode', async () => {
  const { handler, calls } = stubbedHandler();
  const repos = selectionRepos.map(r => ({ ...r, repo: `rr-${r.repo}`, dailyTarget: { min: 5, max: 5 } }));
  const config = { repositorySelection: { strategy: 'round-robin', maxPerExecution: 1 } };
  state.setRoundRobinIndex(0);

  await handler.processRepositories(repos, {}, false, config);
  await handler.processRepositories(repos, {}, false, config);
  await handler.processRepositories(repos, {}, false, config);

  assert.deepEqual(calls, ['rr-sel-a', 'rr-sel-b', 'rr-sel-c']);
});

test('round-robin in commit mode moves to the next repo when the previous one met its target', async () => {
  const { handler, calls } = stubbedHandler();
  // a has a daily target of 1, so after its commit it is no longer a candidate
  const repos = selectionRepos.map(r => ({ ...r, repo: `rr-met-${r.repo}`, dailyTarget: { min: r.repo === 'sel-a' ? 1 : 5, max: r.repo === 'sel-a' ? 1 : 5 } }));
  const config = { repositorySelection: { strategy: 'round-robin', maxPerExecution: 1 } };
  state.setRoundRobinIndex(0);

  await handler.processRepositories(repos, {}, false, config);
  await handler.processRepositories(repos, {}, false, config);
  await handler.processRepositories(repos, {}, false, config);

  assert.deepEqual(calls, ['rr-met-sel-a', 'rr-met-sel-b', 'rr-met-sel-c']);
});

test('a commit-mode dry run does not advance the round-robin rotation', async () => {
  const { handler, calls } = stubbedHandler();
  const repos = selectionRepos.map(r => ({ ...r, repo: `rr-dry-${r.repo}`, dailyTarget: { min: 5, max: 5 } }));
  const config = { repositorySelection: { strategy: 'round-robin', maxPerExecution: 1 } };
  state.setRoundRobinIndex(1);

  await handler.processRepositories(repos, {}, true, config);
  await handler.processRepositories(repos, {}, true, config);
  assert.equal(state.getRoundRobinIndex(), 1);

  await handler.processRepositories(repos, {}, false, config);
  assert.deepEqual(calls, ['rr-dry-sel-b']);
});

test('createDailyCommit stops at the rolled daily target, not always dailyTarget.max', async () => {
  const { handler, calls } = stubbedHandler();
  const ranged = { ...repoConfig, repo: 'ranged', dailyTarget: { min: 1, max: 3 } };
  const target = handler.resolveDailyTarget(ranged);
  assert.ok(target >= 1 && target <= 3);

  for (let i = 0; i < 5; i++) await handler.createDailyCommit(ranged, {}, false);

  assert.equal(calls.length, target);
  assert.equal(state.getCounts('me', 'ranged').daily, target);
});

test('getStatus reports the same rolled target the run uses', async () => {
  const handler = new CommitHandler('ghp_test');
  const ranged = { ...repoConfig, repo: 'ranged-status', dailyTarget: { min: 1, max: 50 } };
  const target = handler.resolveDailyTarget(ranged);

  const [status] = await handler.getStatus([ranged]);
  assert.equal(status.target, target);
});

test('a CommitHandler built without a token reports status but refuses to authenticate', async () => {
  const handler = new CommitHandler();
  const [status] = await handler.getStatus([{ ...repoConfig, repo: 'tokenless' }]);
  assert.equal(status.today, 0);
  await assert.rejects(() => handler.init(), /GitHub token is required/);
});

test('processRepositories waits between commits but not after the last repo', async () => {
  const { handler, calls } = stubbedHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };
  const repos = selectionRepos.map(r => ({ ...r, repo: `pace-${r.repo}` }));

  await handler.processRepositories(repos, {}, false, {});

  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [1000, 1000]);
});

test('processRepositories does not wait on rate-limit delays in a dry run', async () => {
  const { handler, calls } = stubbedHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };
  const repos = selectionRepos.map(r => ({ ...r, repo: `pace-dry-${r.repo}` }));

  const results = await handler.processRepositories(repos, {}, true, {});

  assert.equal(calls.length, 0);
  assert.ok(results.every(r => r.dryRun));
  assert.deepEqual(delays, []);
});

test('an unwritable state file fails the run before any commit is created', async (t) => {
  const { handler, calls } = stubbedHandler();
  t.mock.method(fs, 'renameSync', () => { throw new Error('read-only file system'); });
  const repo = { ...repoConfig, repo: 'unsaved', dailyTarget: { min: 1, max: 1 } };

  const [result] = await handler.processRepositories([repo], {}, false, {});
  fs.renameSync.mock.restore();

  assert.equal(calls.length, 0);
  assert.equal(result.success, false);
  assert.match(result.error, /Could not save state to .*: read-only file system/);
});

for (const operation of ['writeFileSync', 'renameSync']) {
  test(`a post-commit ${operation} failure rolls back counters and allows recovery`, async (t) => {
    const handler = new CommitHandler('ghp_test');
    const now = new Date('2026-03-10T08:00:00Z');
    const repo = { ...repoConfig, repo: `save-recovery-${operation}` };
    const other = { ...repoConfig, repo: `save-other-${operation}` };
    const calls = [];
    let failSave = false;
    const original = fs[operation];
    t.mock.method(fs, operation, (...args) => {
      if (failSave) {
        failSave = false;
        throw new Error('disk full after remote commit');
      }
      return original(...args);
    });
    handler.client = {
      createOrUpdateFile: async (owner, name) => {
        calls.push(name);
        // The preflight save has passed; only the save after this remote
        // success fails. A later repository must still be able to persist.
        if (calls.length === 2) failSave = true;
        return { success: true, data: { commit: { sha: `sha${calls.length}` } } };
      }
    };

    const first = await handler.createDailyCommit(repo, {}, false, 'UTC', now);
    assert.equal(first.success, true);
    const before = structuredClone(state.getRepoState(repo.owner, repo.repo));
    const diskBefore = fs.readFileSync(state.filePath, 'utf8');

    const failed = await handler.createDailyCommit(repo, {}, false, 'UTC', now);
    assert.equal(failed.success, false);
    assert.match(failed.error, /Could not save state to .*: disk full after remote commit/);
    assert.deepEqual(calls, [repo.repo, repo.repo]);
    assert.deepEqual(state.getRepoState(repo.owner, repo.repo), before);
    assert.equal(fs.readFileSync(state.filePath, 'utf8'), diskBefore);
    assert.equal(fs.existsSync(`${state.filePath}.${process.pid}.tmp`), false);

    const independent = await handler.createDailyCommit(other, {}, false, 'UTC', now);
    assert.equal(independent.success, true);
    const { StateManager } = await import('../src/utils/state.js');
    const reloaded = new StateManager({ filePath: state.filePath });
    assert.deepEqual(reloaded.getRepoState(repo.owner, repo.repo), before);
    assert.equal(reloaded.getCounts(other.owner, other.repo, 'UTC', now).daily, 1);

    const recovered = await handler.createDailyCommit(repo, {}, false, 'UTC', now);
    assert.equal(recovered.success, true);
    assert.deepEqual(state.getCounts(repo.owner, repo.repo, 'UTC', now), {
      hourly: 2, daily: 2, weekly: 2
    });
    const saved = state.getRepoState(repo.owner, repo.repo);
    assert.equal(saved.totalCommits, 2);
    assert.equal(saved.commitsToday, 2);
    assert.equal(saved.totals.commits, 2);
    assert.equal(saved.lastCommitDate, '2026-03-10');
    assert.deepEqual(new StateManager({ filePath: state.filePath }).getRepoState(repo.owner, repo.repo), saved);

    const capped = await handler.createDailyCommit(repo, {}, false, 'UTC', now);
    assert.equal(capped.skipped, true);
    assert.equal(capped.reason, 'target_met');
    assert.deepEqual(calls, [repo.repo, repo.repo, other.repo, repo.repo]);
  });
}

test('a commit-mode dry run previews the file path and message a real run would use', async () => {
  const handler = new CommitHandler('ghp_test');
  const now = new Date('2026-03-10T08:00:00Z');
  const result = await handler.createDailyCommit(
    { ...repoConfig, repo: 'preview', path: 'notes/', commitMessage: 'docs: ${repo} update ${date}' },
    {}, true, 'UTC', now
  );

  assert.equal(result.dryRun, true);
  assert.deepEqual(result.preview, {
    path: `notes/2026-03-10-${now.getTime()}.md`,
    message: 'docs: preview update 2026-03-10'
  });
  assert.equal(state.getCounts('me', 'preview', 'UTC', now).daily, 0);
});

test('init reports why GitHub authentication failed', async () => {
  const handler = new CommitHandler('ghp_test');
  handler.client.validate = async () => ({ success: false, error: 'Bad credentials' });
  await assert.rejects(() => handler.init(), { message: 'GitHub authentication failed: Bad credentials' });
});

test('commit-mode status reports the target, today\'s count, totals and the last commit date without a token', async () => {
  const handler = new CommitHandler();
  const now = new Date('2026-05-20T10:00:00Z');
  const repo = { ...repoConfig, repo: 'status-met', dailyTarget: { min: 2, max: 2 } };
  state.recordCommit('me', 'status-met', 'UTC', new Date('2026-05-20T08:00:00Z'));
  state.recordCommit('me', 'status-met', 'UTC', new Date('2026-05-20T09:00:00Z'));

  const [status] = await handler.getStatus([repo], 'UTC', now);

  assert.deepEqual(status, {
    owner: 'me',
    repo: 'status-met',
    target: 2,
    today: 2,
    total: 2,
    lastCommit: '2026-05-20',
    needsCommit: false
  });
});

test('commit-mode status starts a new day at midnight in the configured timezone', async () => {
  const handler = new CommitHandler();
  const repo = { ...repoConfig, repo: 'status-midnight', dailyTarget: { min: 1, max: 1 } };
  state.recordCommit('me', 'status-midnight', 'Asia/Manila', new Date('2026-10-14T15:59:59Z')); // 23:59:59 local

  const [sameDay] = await handler.getStatus([repo], 'Asia/Manila', new Date('2026-10-14T15:59:59Z'));
  assert.equal(sameDay.today, 1);
  assert.equal(sameDay.needsCommit, false);

  const [nextDay] = await handler.getStatus([repo], 'Asia/Manila', new Date('2026-10-14T16:00:01Z'));
  assert.equal(nextDay.today, 0);
  assert.equal(nextDay.needsCommit, true);
  assert.equal(nextDay.total, 1);
  assert.equal(nextDay.lastCommit, '2026-10-14');
});

test('commit-mode status shows the daily target rolled for the day it is read at', async () => {
  const handler = new CommitHandler();
  const range = { min: 1, max: 1000 };
  const repo = { ...repoConfig, repo: 'status-range', dailyTarget: range };
  const now = new Date('2026-07-01T12:00:00Z');
  const tomorrow = new Date('2026-07-02T12:00:00Z');

  const [first] = await handler.getStatus([repo], 'UTC', now);
  assert.equal(first.target, state.getDailyTarget('me', 'status-range', range, 'UTC', now));

  // Reading at another instant rolls that day's target, not the target of the
  // moment getStatus happens to run
  const [later] = await handler.getStatus([repo], 'UTC', tomorrow);
  assert.equal(later.target, state.getDailyTarget('me', 'status-range', range, 'UTC', tomorrow));
  assert.equal(state.getRepoState('me', 'status-range').dailyTarget.day, '2026-07-02');
});

test('a commit the API rejects is reported as failed and not counted toward the daily target', async () => {
  const handler = new CommitHandler('ghp_test');
  const repo = { ...repoConfig, repo: 'rejected', dailyTarget: { min: 1, max: 1 } };
  handler.client = { createOrUpdateFile: async () => ({ success: false, error: 'Validation Failed' }) };

  const result = await handler.createDailyCommit(repo, {}, false);

  assert.deepEqual(result, { success: false, error: 'Validation Failed' });
  assert.equal(state.getCounts('me', 'rejected').daily, 0);
  assert.equal(state.isCommitNeeded('me', 'rejected', 1), true, 'the next run retries the repository');
});

test('a commit API call that throws is caught, reported as failed and not counted', async () => {
  const handler = new CommitHandler('ghp_test');
  const repo = { ...repoConfig, repo: 'thrown', dailyTarget: { min: 1, max: 1 } };
  handler.client = { createOrUpdateFile: async () => { throw new Error('socket hang up'); } };

  const result = await handler.createDailyCommit(repo, {}, false);

  assert.deepEqual(result, { success: false, error: 'socket hang up' });
  assert.equal(state.getCounts('me', 'thrown').daily, 0);
});

test('processRepositories keeps committing to later repos after one commit fails', async () => {
  const handler = new CommitHandler('ghp_test');
  const calls = [];
  handler.delay = async () => {};
  handler.client = {
    createOrUpdateFile: async (owner, repo) => {
      calls.push(repo);
      if (repo === 'chain-sel-a') throw new Error('Server Error');
      if (repo === 'chain-sel-b') return { success: false, error: 'Conflict' };
      return { success: true, data: { commit: { sha: `sha-${repo}` } } };
    }
  };
  const repos = selectionRepos.map(r => ({ ...r, repo: `chain-${r.repo}` }));

  const results = await handler.processRepositories(repos, {}, false, {});

  assert.deepEqual(calls, ['chain-sel-a', 'chain-sel-b', 'chain-sel-c']);
  assert.deepEqual(results.map(r => [r.repo, r.success]), [
    ['chain-sel-a', false], ['chain-sel-b', false], ['chain-sel-c', true]
  ]);
  assert.equal(results[0].error, 'Server Error');
  assert.equal(results[1].error, 'Conflict');
  assert.deepEqual(repos.map(r => state.getCounts('me', r.repo).daily), [0, 0, 1]);
});

test('processRepositories selects, dates and counts every commit from the run clock reading', async () => {
  const handler = new CommitHandler('ghp_test');
  const commits = [];
  handler.delay = async () => {};
  handler.client = {
    createOrUpdateFile: async (owner, repo, filePath, content, message) => {
      commits.push({ repo, filePath, message });
      return { success: true, data: { commit: { sha: 'sha' } } };
    }
  };
  // 23:59:59 in Manila: a commit dated by a later clock reading would fall on the next day
  const at = new Date('2026-10-14T15:59:59Z');
  const nextDay = new Date('2026-10-14T16:00:01Z');
  const repos = ['clock-met', 'clock-a', 'clock-b'].map(repo => ({ ...repoConfig, repo, dailyTarget: { min: 1, max: 1 } }));
  state.recordCommit('me', 'clock-met', 'Asia/Manila', at);

  const results = await handler.processRepositories(repos, {}, false, { general: { timezone: 'Asia/Manila' } }, at);

  assert.equal(results.find(r => r.repo === 'clock-met').reason, 'target_met');
  assert.deepEqual(commits.map(c => c.repo), ['clock-a', 'clock-b']);
  for (const { filePath, message } of commits) {
    assert.equal(filePath, `daily-updates/2026-10-14-${at.getTime()}.md`);
    assert.equal(message, 'docs: daily update 2026-10-14');
  }
  for (const repo of ['clock-a', 'clock-b']) {
    assert.equal(state.getCounts('me', repo, 'Asia/Manila', at).daily, 1);
    assert.equal(state.getCounts('me', repo, 'Asia/Manila', nextDay).daily, 0);
  }
});
