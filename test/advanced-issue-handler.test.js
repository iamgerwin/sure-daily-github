import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import AdvancedIssueHandler, { uniqueLabels } from '../src/github/advanced-issue-handler.js';
import { describeFailures } from '../src/core/executor.js';
import loader, { DEFAULT_CONTENT_TEMPLATE } from '../src/config/loader.js';
import logger from '../src/utils/logger.js';

const config = { general: { timezone: 'UTC' }, randomization: {}, contentTemplates: [] };

function repo(overrides = {}) {
  return {
    owner: 'me',
    repo: 'demo',
    enabled: true,
    dailyTarget: { min: 3, max: 3 },
    intervalMinutes: null,
    labels: ['automated'],
    ...overrides
  };
}

// State file inside a directory that does not exist yet (fresh install)
function createHandler() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-issue-'));
  process.env.SDG_ISSUE_STATE_FILE = path.join(dir, 'data', 'issue-state.json');
  const handler = new AdvancedIssueHandler('ghp_test');
  delete process.env.SDG_ISSUE_STATE_FILE;
  handler.delay = async () => {};

  const created = [];
  handler.client = {
    issues: {
      create: async (params) => {
        created.push(params);
        return { data: { number: created.length, html_url: 'https://example.test', title: params.title } };
      }
    }
  };
  return { handler, created };
}

function readState(handler) {
  return JSON.parse(fs.readFileSync(handler.stateFile, 'utf8'));
}

test('legacy state lookup ignores inherited repository names', () => {
  const handler = new AdvancedIssueHandler('ghp_test');
  for (const name of ['__proto__', 'constructor', 'toString']) {
    const state = { repositories: {} };
    const target = repo({ repo: name });
    assert.equal(handler.findRepoKey(state, target), `me/${name}`);
    assert.equal(handler.getRepoState(state, target), undefined);
    assert.deepEqual(Object.keys(state.repositories), []);
  }
});

test('legacy state lookup preserves own entries with prototype-like names', () => {
  const handler = new AdvancedIssueHandler('ghp_test');
  for (const name of ['__proto__', 'constructor', 'toString']) {
    const entry = { issuesCreatedToday: 2, todayTarget: 3 };
    // JSON can contain an own "__proto__" key, unlike an object literal.
    const state = { repositories: JSON.parse(JSON.stringify({ [name]: entry })) };
    const target = repo({ repo: name });
    const saved = state.repositories[name];
    assert.equal(handler.findRepoKey(state, target), name);
    assert.equal(handler.getRepoState(state, target), saved);
    assert.equal(Object.hasOwn(state.repositories, name), false);
    assert.equal(state.repositories[`me/${name}`], saved);
    assert.equal(saved.issuesCreatedToday, 2);
  }
});

test('prototype-like repository names persist independent daily limits', async () => {
  const { handler, created } = createHandler();
  const before = Object.getOwnPropertyDescriptors(Object.prototype);
  const repositories = ['__proto__', 'constructor', 'toString'].map(name =>
    repo({ repo: name, dailyTarget: { min: 1, max: 1 } }));

  await handler.processRepositories(repositories, {}, false, config);
  await handler.processRepositories(repositories, {}, false, config);

  assert.deepEqual(created.map(issue => issue.repo), repositories.map(target => target.repo));
  const saved = readState(handler).repositories;
  for (const target of repositories) {
    assert.equal(saved[`me/${target.repo}`].issuesCreatedToday, 1);
    assert.equal(saved[`me/${target.repo}`].todayTarget, 1);
  }
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
});

test('persists state when the data directory does not exist yet', async () => {
  const { handler, created } = createHandler();

  await handler.processRepositories([repo()], {}, false, config);
  await handler.processRepositories([repo()], {}, false, config);

  assert.equal(created.length, 2);
  assert.equal(readState(handler).repositories['me/demo'].issuesCreatedToday, 2);
});

test('stops at the daily target across runs', async () => {
  const { handler, created } = createHandler();

  for (let i = 0; i < 5; i++) {
    await handler.processRepositories([repo()], {}, false, config);
  }

  assert.equal(created.length, 3);
});

test('re-rolls today\'s target when the dailyTarget range changes mid-day', async () => {
  const { handler, created } = createHandler();

  for (let i = 0; i < 2; i++) {
    await handler.processRepositories([repo({ dailyTarget: { min: 5, max: 5 } })], {}, false, config);
  }
  assert.equal(readState(handler).repositories['me/demo'].todayTarget, 5);

  // Lowering the range applies today: 2 issues already exist, so nothing more is created
  for (let i = 0; i < 3; i++) {
    await handler.processRepositories([repo({ dailyTarget: { min: 1, max: 2 } })], {}, false, config);
  }

  const saved = readState(handler).repositories['me/demo'];
  assert.equal(created.length, 2);
  assert.ok(saved.todayTarget >= 1 && saved.todayTarget <= 2);
  assert.deepEqual(saved.targetRange, { min: 1, max: 2 });
  assert.equal(saved.issuesCreatedToday, 2);
});

test('keeps today\'s rolled target across runs while the range is unchanged', async () => {
  const { handler } = createHandler();
  const ranged = repo({ dailyTarget: { min: 1, max: 1000 } });

  await handler.processRepositories([ranged], {}, false, config);
  const first = readState(handler).repositories['me/demo'].todayTarget;
  await handler.processRepositories([ranged], {}, false, config);

  assert.equal(readState(handler).repositories['me/demo'].todayTarget, first);
});

test('state without a recorded range keeps a target that fits the configured range', async () => {
  const { handler, created } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 4, lastIssueTime: null, todayTarget: 4, nextIssueTime: null }
    }
  });

  await handler.processRepositories([repo({ dailyTarget: { min: 2, max: 6 } })], {}, false, config);

  const saved = readState(handler).repositories['me/demo'];
  assert.equal(created.length, 0);
  assert.equal(saved.todayTarget, 4);
  assert.deepEqual(saved.targetRange, { min: 2, max: 6 });
});

test('state without a recorded range re-rolls a target outside the configured range', async () => {
  const { handler, created } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 0, lastIssueTime: null, todayTarget: 9, nextIssueTime: null }
    }
  });

  await handler.processRepositories([repo({ dailyTarget: { min: 1, max: 1 } })], {}, false, config);

  assert.equal(created.length, 1);
  assert.equal(readState(handler).repositories['me/demo'].todayTarget, 1);
});

test('dry run does not write to the state file', async () => {
  const { handler, created } = createHandler();

  await handler.processRepositories([repo()], {}, true, config);

  assert.equal(created.length, 0);
  assert.equal(fs.existsSync(handler.stateFile), false);
});

test('repositories with the same name under different owners are tracked separately', async () => {
  const { handler } = createHandler();

  await handler.processRepositories([repo({ owner: 'alice' }), repo({ owner: 'bob' })], {}, false, config);

  const { repositories } = readState(handler);
  assert.equal(repositories['alice/demo'].issuesCreatedToday, 1);
  assert.equal(repositories['bob/demo'].issuesCreatedToday, 1);
});

test('migrates legacy repo-name keys without losing progress', async () => {
  const { handler, created } = createHandler();
  fs.mkdirSync(path.dirname(handler.stateFile), { recursive: true });
  fs.writeFileSync(handler.stateFile, JSON.stringify({
    lastDailyReset: new Date().toISOString(),
    repositories: {
      demo: { issuesCreatedToday: 3, lastIssueTime: null, todayTarget: 3, nextIssueTime: null }
    }
  }));

  await handler.processRepositories([repo()], {}, false, config);

  const { repositories } = readState(handler);
  assert.equal(created.length, 0);
  assert.equal(repositories.demo, undefined);
  assert.equal(repositories['me/demo'].issuesCreatedToday, 3);
});

test('keeps today\'s progress when the configured repository name changes case', async () => {
  const { handler, created } = createHandler();
  fs.mkdirSync(path.dirname(handler.stateFile), { recursive: true });
  const next = Date.now() + 30 * 60 * 1000;
  fs.writeFileSync(handler.stateFile, JSON.stringify({
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'Me/Demo': { issuesCreatedToday: 3, lastIssueTime: null, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: next }
    }
  }));

  // status (read-only) already sees the entry under its old casing
  const { repositories: [status] } = await handler.getStatus([repo()], 'UTC');
  assert.equal(status.issuesCreatedToday, 3);
  assert.equal(status.nextIssueTime, new Date(next).toISOString());

  await handler.processRepositories([repo()], {}, false, config);

  const { repositories } = readState(handler);
  assert.equal(created.length, 0);
  assert.equal(repositories['Me/Demo'], undefined);
  assert.equal(repositories['me/demo'].issuesCreatedToday, 3);
  assert.equal(repositories['me/demo'].nextIssueTime, next);
});

test('an exact-case entry wins over a differently cased one', async () => {
  const { handler, created } = createHandler();
  fs.mkdirSync(path.dirname(handler.stateFile), { recursive: true });
  fs.writeFileSync(handler.stateFile, JSON.stringify({
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'Me/Demo': { issuesCreatedToday: 3, lastIssueTime: null, todayTarget: 3, nextIssueTime: null },
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: null, todayTarget: 3, nextIssueTime: null }
    }
  }));

  await handler.processRepositories([repo()], {}, false, config);

  const { repositories } = readState(handler);
  assert.equal(created.length, 1);
  assert.equal(repositories['me/demo'].issuesCreatedToday, 2);
  assert.equal(repositories['Me/Demo'].issuesCreatedToday, 3);
});

test('aborts the run when state cannot be persisted after creating an issue', async () => {
  const { handler, created } = createHandler();
  // The pre-flight save succeeds; the disk fills up after the first issue
  const save = handler.saveState.bind(handler);
  let saves = 0;
  handler.saveState = async (state) => {
    if (++saves > 1) throw new Error('disk full');
    return save(state);
  };

  await assert.rejects(
    handler.processRepositories([repo({ repo: 'one' }), repo({ repo: 'two' })], {}, false, config),
    /disk full/
  );
  assert.equal(created.length, 1);
});

test('creates no issue when the state file cannot be written', async () => {
  const { handler, created } = createHandler();
  // A regular file where the data directory should be: mkdir and write both fail
  const dataDir = path.dirname(handler.stateFile);
  fs.writeFileSync(dataDir, '');

  for (let run = 0; run < 2; run++) {
    await assert.rejects(handler.processRepositories([repo()], {}, false, config));
  }
  assert.equal(created.length, 0);
});

test('does not write state before a dry run or a run with nothing selected', async () => {
  const { handler, created } = createHandler();
  let saves = 0;
  handler.saveState = async () => { saves++; };

  await handler.processRepositories([repo()], {}, true, config);
  assert.equal(saves, 0);

  await handler.processRepositories([repo({ enabled: false })], {}, false, config);
  // Only the end-of-run save, no pre-flight save
  assert.equal(saves, 1);
  assert.equal(created.length, 0);
});

test('backs up a corrupt state file instead of silently discarding it', async () => {
  const { handler } = createHandler();
  const dir = path.dirname(handler.stateFile);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(handler.stateFile, '{"repositories": {');

  const state = await handler.loadState();

  assert.deepEqual(state.repositories, {});
  assert.ok(fs.readdirSync(dir).some(f => f.startsWith('issue-state.json.corrupt-')));
});

test('names the corrupt-state backup in the error log when the copy is kept', async (t) => {
  const { handler } = createHandler();
  fs.mkdirSync(path.dirname(handler.stateFile), { recursive: true });
  fs.writeFileSync(handler.stateFile, 'not json');
  const errors = t.mock.method(logger, 'error', () => {});

  await handler.loadState();

  assert.equal(errors.mock.callCount(), 1);
  const [message, meta] = errors.mock.calls[0].arguments;
  assert.equal(message, 'Failed to load issue state, starting fresh');
  assert.ok(fs.existsSync(meta.backup), 'the logged backup path exists');
  assert.equal(fs.readFileSync(meta.backup, 'utf8'), 'not json');
  assert.equal(meta.backupError, undefined);
});

test('says the issue state could not be backed up instead of naming a backup that was never written', async (t) => {
  const { handler } = createHandler();
  // A directory at the state path fails both the read (EISDIR) and the copy,
  // like an unreadable file does, without depending on the user's permissions
  fs.mkdirSync(handler.stateFile, { recursive: true });
  const errors = t.mock.method(logger, 'error', () => {});

  const state = await handler.loadState();

  assert.deepEqual(state.repositories, {});
  assert.equal(errors.mock.callCount(), 1);
  const [message, meta] = errors.mock.calls[0].arguments;
  assert.match(message, /could not be backed up and the next save replaces it/);
  assert.equal(meta.backup, undefined);
  assert.ok(meta.backupError);
  assert.ok(!fs.readdirSync(path.dirname(handler.stateFile)).some(f => f.startsWith('issue-state.json.corrupt-')));
});

test('reads a state file saved with a UTF-8 byte order mark instead of resetting it', async () => {
  const { handler } = createHandler();
  const dir = path.dirname(handler.stateFile);
  fs.mkdirSync(dir, { recursive: true });
  const saved = { lastDailyReset: '2025-01-06', repositories: { 'me/demo': { issuesCreatedToday: 2 } } };
  fs.writeFileSync(handler.stateFile, `\uFEFF${JSON.stringify(saved)}`);

  const state = await handler.loadState();

  assert.deepEqual(state, saved);
  assert.equal(fs.readdirSync(dir).some(f => f.startsWith('issue-state.json.corrupt-')), false);
});

// status and dry runs load without saving, so the corrupt file stays in place
test('keeps one backup when the same corrupt state file is loaded again', async () => {
  const { handler } = createHandler();
  const dir = path.dirname(handler.stateFile);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(handler.stateFile, '{"repositories": {');
  const backups = () => fs.readdirSync(dir).filter(f => f.startsWith('issue-state.json.corrupt-'));

  await handler.loadState();
  await new Promise(resolve => setTimeout(resolve, 5));
  await handler.loadState();
  await new Promise(resolve => setTimeout(resolve, 5));
  // A later process (the next `status` or scheduled dry run) reuses it too
  const nextProcess = new AdvancedIssueHandler('ghp_test');
  nextProcess.stateFile = handler.stateFile;
  await nextProcess.loadState();

  assert.equal(backups().length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups()[0]), 'utf8'), '{"repositories": {');

  // Different corrupt content is new information and gets its own copy
  fs.writeFileSync(handler.stateFile, 'not json');
  await new Promise(resolve => setTimeout(resolve, 5));
  await handler.loadState();

  assert.equal(backups().length, 2);
  assert.ok(backups().some(f => fs.readFileSync(path.join(dir, f), 'utf8') === 'not json'));
});

function captureErrors(t) {
  const calls = [];
  const original = logger.error;
  logger.error = (message, meta) => calls.push({ message, meta });
  t.after(() => { logger.error = original; });
  return calls;
}

test('names the backup of a corrupt state file in the load error', async (t) => {
  const { handler } = createHandler();
  const dir = path.dirname(handler.stateFile);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(handler.stateFile, 'not json');
  const errors = captureErrors(t);

  await handler.loadState();

  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'Failed to load issue state, starting fresh');
  assert.match(errors[0].meta.backup, /issue-state\.json\.corrupt-\d+$/);
  assert.equal(fs.readFileSync(errors[0].meta.backup, 'utf8'), 'not json');
});

test('does not name a backup when the unreadable state file cannot be copied', async (t) => {
  const { handler } = createHandler();
  const dir = path.dirname(handler.stateFile);
  // A directory in place of the file: reading and copying both fail, as for
  // a file without read permission (which root could still read)
  fs.mkdirSync(handler.stateFile, { recursive: true });
  const errors = captureErrors(t);

  const state = await handler.loadState();

  assert.deepEqual(state.repositories, {});
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /could not be backed up and the next save replaces it/);
  assert.equal(errors[0].meta.backup, undefined);
  assert.ok(errors[0].meta.backupError);
  assert.ok(!fs.readdirSync(dir).some(f => f.startsWith('issue-state.json.corrupt-')));
});

function writeState(handler, state) {
  fs.mkdirSync(path.dirname(handler.stateFile), { recursive: true });
  fs.writeFileSync(handler.stateFile, JSON.stringify(state));
}

test('backs up a state file that is valid JSON but not an object', async () => {
  const { handler } = createHandler();
  writeState(handler, null);

  const state = await handler.loadState();

  assert.deepEqual(state.repositories, {});
  assert.ok(fs.readdirSync(path.dirname(handler.stateFile)).some(f => f.startsWith('issue-state.json.corrupt-')));
});

for (const [label, repositories] of [['an array', []], ['a string', 'oops'], ['a number', 7]]) {
  test(`stops at the daily target when the repositories section is ${label}`, async () => {
    const { handler, created } = createHandler();
    writeState(handler, { lastDailyReset: new Date().toISOString(), repositories });

    for (let i = 0; i < 5; i++) {
      await handler.processRepositories([repo()], {}, false, config);
    }

    assert.equal(created.length, 3);
    assert.equal(readState(handler).repositories['me/demo'].issuesCreatedToday, 3);
  });
}

for (const [label, entry] of [
  ['missing its count', { todayTarget: 3 }],
  ['with a non-numeric count', { issuesCreatedToday: 'two', todayTarget: 3 }],
  ['with a negative count', { issuesCreatedToday: -4, todayTarget: 3 }],
  ['that is not an object', 5]
]) {
  test(`stops at the daily target for a repository entry ${label}`, async () => {
    const { handler, created } = createHandler();
    writeState(handler, { lastDailyReset: new Date().toISOString(), repositories: { 'me/demo': entry } });

    for (let i = 0; i < 5; i++) {
      await handler.processRepositories([repo()], {}, false, config);
    }

    assert.equal(created.length, 3);
    assert.equal(readState(handler).repositories['me/demo'].issuesCreatedToday, 3);
  });
}

test('keeps a valid count from an existing entry', async () => {
  const { handler, created } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: { 'me/demo': { issuesCreatedToday: 2, todayTarget: 3 } }
  });

  for (let i = 0; i < 3; i++) {
    await handler.processRepositories([repo()], {}, false, config);
  }

  assert.equal(created.length, 1);
});

test('status reports unparseable stored times as absent instead of throwing', async () => {
  const { handler } = createHandler();
  writeState(handler, {
    lastDailyReset: 'not-a-date',
    repositories: {
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: 'garbage', todayTarget: 3, nextIssueTime: 1e20 }
    }
  });

  const { lastDailyReset, repositories: [status] } = await handler.getStatus([repo()], 'UTC');

  assert.equal(lastDailyReset, null);
  // Present but unreadable is not the same as never set; 1e20 still holds the run back
  assert.equal(status.lastIssueTime, 'Unknown');
  assert.equal(status.nextIssueTime, 'Unknown');
});

test('status reports today\'s progress when state is from the current day', async () => {
  const { handler } = createHandler();
  const next = Date.now() + 60 * 60 * 1000;
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 2, lastIssueTime: Date.now(), todayTarget: 3, nextIssueTime: next }
    }
  });

  const { timezone, repositories: [status] } = await handler.getStatus([repo()], 'UTC');

  assert.equal(timezone, 'UTC');
  assert.equal(status.issuesCreatedToday, 2);
  assert.equal(status.todayTarget, 3);
  assert.equal(status.nextIssueTime, new Date(next).toISOString());
});

test('status reports an elapsed issue interval as Any time, matching what the next run does', async () => {
  const { handler, created } = createHandler();
  const elapsed = Date.now() - 60 * 1000;
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: elapsed - 60 * 60 * 1000, todayTarget: 3, nextIssueTime: elapsed }
    }
  });

  const { repositories: [status] } = await handler.getStatus([repo()], 'UTC');
  assert.equal(status.nextIssueTime, 'Any time');

  // The next run does not wait for it either
  await handler.processRepositories([repo()], {}, false, config);
  assert.equal(created.length, 1);
});

test('status does not report a previous day\'s progress as today', async () => {
  const { handler } = createHandler();
  const yesterday = Date.now() - 36 * 60 * 60 * 1000;
  writeState(handler, {
    lastDailyReset: new Date(yesterday).toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 3, lastIssueTime: yesterday, todayTarget: 3, nextIssueTime: yesterday + 1000 }
    }
  });

  const { repositories: [status] } = await handler.getStatus([repo()], 'UTC');

  assert.equal(status.issuesCreatedToday, 0);
  assert.equal(status.todayTarget, 'Not set');
  assert.equal(status.nextIssueTime, 'Any time');
  // Last issue time is still accurate history
  assert.equal(status.lastIssueTime, new Date(yesterday).toISOString());
});

test('status does not report a target rolled for a dailyTarget range that has since changed', async () => {
  const { handler, created } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: null, todayTarget: 5, targetRange: { min: 5, max: 5 }, nextIssueTime: null }
    }
  });
  const edited = repo({ dailyTarget: { min: 2, max: 2 } });

  const { repositories: [status] } = await handler.getStatus([edited], 'UTC');
  assert.equal(status.todayTarget, 'Not set');
  assert.equal(status.issuesCreatedToday, 1);

  // The next run rolls a new target from the edited range instead of using 5
  await handler.processRepositories([edited], {}, false, config);
  assert.equal(created.length, 1);
  assert.equal(readState(handler).repositories['me/demo'].todayTarget, 2);
});

test('status does not report a legacy target outside the configured dailyTarget range', async () => {
  const { handler } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 0, lastIssueTime: null, todayTarget: 9, nextIssueTime: null }
    }
  });

  const { repositories: [status] } = await handler.getStatus([repo({ dailyTarget: { min: 1, max: 4 } })], 'UTC');
  assert.equal(status.todayTarget, 'Not set');
});

test('re-rolls a stored target outside its recorded and configured range', async () => {
  for (const todayTarget of [0, -1, 1, 5, 1000]) {
    const { handler, created } = createHandler();
    writeState(handler, {
      lastDailyReset: new Date().toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 0, lastIssueTime: null, todayTarget, targetRange: { min: 2, max: 4 }, nextIssueTime: null }
      }
    });
    const ranged = repo({ dailyTarget: { min: 2, max: 4 } });

    const { repositories: [status] } = await handler.getStatus([ranged], 'UTC');
    assert.equal(status.todayTarget, 'Not set', `stored ${todayTarget}`);

    await handler.processRepositories([ranged], {}, false, config);
    const saved = readState(handler).repositories['me/demo'];
    assert.ok(saved.todayTarget >= 2 && saved.todayTarget <= 4, `stored ${todayTarget} gave ${saved.todayTarget}`);
    assert.deepEqual(saved.targetRange, { min: 2, max: 4 });
    assert.equal(created.length, 1, `stored ${todayTarget}`);
  }
});

test('keeps a stored target on either end of its recorded range', async () => {
  for (const todayTarget of [2, 4]) {
    const { handler } = createHandler();
    writeState(handler, {
      lastDailyReset: new Date().toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 0, lastIssueTime: null, todayTarget, targetRange: { min: 2, max: 4 }, nextIssueTime: null }
      }
    });

    await handler.processRepositories([repo({ dailyTarget: { min: 2, max: 4 } })], {}, false, config);
    assert.equal(readState(handler).repositories['me/demo'].todayTarget, todayTarget);
  }
});

test('status keeps reporting a rolled target while its dailyTarget range is unchanged', async () => {
  const { handler } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 0, lastIssueTime: null, todayTarget: 3, targetRange: { min: 1, max: 4 }, nextIssueTime: null }
    }
  });

  const { repositories: [status] } = await handler.getStatus([repo({ dailyTarget: { min: 1, max: 4 } })], 'UTC');
  assert.equal(status.todayTarget, 3);
});

test('the daily reset keeps a pending interval from the previous day', async () => {
  const { handler, created } = createHandler();
  const yesterday = Date.now() - 36 * 60 * 60 * 1000;
  const next = Date.now() + 30 * 60 * 1000;
  writeState(handler, {
    lastDailyReset: new Date(yesterday).toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 3, lastIssueTime: yesterday, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: next }
    }
  });

  const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 60, max: 60 } })], {}, false, config);

  assert.equal(created.length, 0);
  assert.match(result.reason, /Waiting for interval/);
  const saved = readState(handler).repositories['me/demo'];
  assert.equal(saved.issuesCreatedToday, 0);
  assert.equal(saved.todayTarget, 3);
  assert.equal(saved.lastIssueTime, yesterday);
  assert.equal(saved.nextIssueTime, next);
});

for (const [label, remainingMs, minutes] of [
  ['under half a minute', 20 * 1000, 1],
  ['a minute and a half', 90 * 1000, 2],
  ['exactly ten minutes', 10 * 60 * 1000, 10]
]) {
  test(`an interval with ${label} left reports ${minutes} minute(s) remaining`, async () => {
    const { handler, created } = createHandler();
    const realNow = Date.now;
    const now = realNow();
    Date.now = () => now;
    try {
      writeState(handler, {
        lastDailyReset: new Date(now).toISOString(),
        repositories: {
          'me/demo': { issuesCreatedToday: 1, lastIssueTime: now - 1000, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: now + remainingMs }
        }
      });

      const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 60, max: 60 } })], {}, false, config);

      assert.equal(created.length, 0);
      assert.equal(result.reason, `Waiting for interval (${minutes} minutes remaining)`);
    } finally {
      Date.now = realNow;
    }
  });
}

// Freezes Date.now so the capped wait can be compared exactly
async function withFrozenNow(fn) {
  // Freezes new Date() too, which processRepositories uses for its clock
  const now = Date.now();
  mock.timers.enable({ apis: ['Date'], now });
  try {
    return await fn(now);
  } finally {
    mock.timers.reset();
  }
}

test('a next issue time written while the clock ran ahead waits at most intervalMinutes.max and is saved capped', async () => {
  const { handler, created } = createHandler();
  await withFrozenNow(async (now) => {
    writeState(handler, {
      lastDailyReset: new Date(now).toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 1, lastIssueTime: now + 365 * 24 * 60 * 60 * 1000, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: now + 366 * 24 * 60 * 60 * 1000 }
      }
    });

    const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 30, max: 90 } })], {}, false, config);

    assert.equal(created.length, 0);
    assert.equal(result.reason, 'Waiting for interval (90 minutes remaining)');
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, now + 90 * 60 * 1000);
  });
});

test('a pending wait longer than a shortened intervalMinutes is cut to the new max', async () => {
  const { handler } = createHandler();
  await withFrozenNow(async (now) => {
    writeState(handler, {
      lastDailyReset: new Date(now).toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 1, lastIssueTime: now, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: now + 600 * 60 * 1000 }
      }
    });

    const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 5, max: 10 } })], {}, false, config);

    assert.equal(result.reason, 'Waiting for interval (10 minutes remaining)');
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, now + 10 * 60 * 1000);
  });
});

test('a pending wait is dropped once intervalMinutes is removed from the repository', async () => {
  const { handler, created } = createHandler();
  await withFrozenNow(async (now) => {
    writeState(handler, {
      lastDailyReset: new Date(now).toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 1, lastIssueTime: now, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: now + 60 * 60 * 1000 }
      }
    });

    const [result] = await handler.processRepositories([repo({ intervalMinutes: null })], {}, false, config);

    assert.equal(created.length, 1);
    assert.equal(result.success, true);
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, null);
  });
});

test('a pending wait within intervalMinutes.max is kept unchanged', async () => {
  const { handler, created } = createHandler();
  await withFrozenNow(async (now) => {
    const next = now + 45 * 60 * 1000;
    writeState(handler, {
      lastDailyReset: new Date(now).toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 1, lastIssueTime: now, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: next }
      }
    });

    const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 30, max: 60 } })], {}, false, config);

    assert.equal(created.length, 0);
    assert.equal(result.reason, 'Waiting for interval (45 minutes remaining)');
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, next);
  });
});

test('a dry run caps a stale wait in memory only and leaves the state file alone', async () => {
  const { handler } = createHandler();
  await withFrozenNow(async (now) => {
    const stale = now + 30 * 24 * 60 * 60 * 1000;
    writeState(handler, {
      lastDailyReset: new Date(now).toISOString(),
      repositories: {
        'me/demo': { issuesCreatedToday: 1, lastIssueTime: now, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: stale }
      }
    });

    const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 10, max: 20 } })], {}, true, config);

    assert.equal(result.reason, 'Waiting for interval (20 minutes remaining)');
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, stale);
  });
});

test('the daily reset clears counts so a new day starts from zero', async () => {
  const { handler, created } = createHandler();
  const yesterday = Date.now() - 36 * 60 * 60 * 1000;
  writeState(handler, {
    lastDailyReset: new Date(yesterday).toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 3, lastIssueTime: yesterday, todayTarget: 3, nextIssueTime: yesterday + 1000 },
      'me/gone': 5
    }
  });

  for (let i = 0; i < 5; i++) {
    await handler.processRepositories([repo()], {}, false, config);
  }

  assert.equal(created.length, 3);
  const { repositories } = readState(handler);
  assert.equal(repositories['me/demo'].issuesCreatedToday, 3);
  assert.deepEqual(repositories['me/gone'], { issuesCreatedToday: 0, lastIssueTime: null, todayTarget: null, nextIssueTime: null });
});

test('status reports a previous day\'s interval that has not elapsed yet', async () => {
  const { handler } = createHandler();
  const yesterday = Date.now() - 36 * 60 * 60 * 1000;
  const next = Date.now() + 30 * 60 * 1000;
  writeState(handler, {
    lastDailyReset: new Date(yesterday).toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 3, lastIssueTime: yesterday, todayTarget: 3, nextIssueTime: next }
    }
  });

  const { repositories: [status] } = await handler.getStatus([repo()], 'UTC');

  assert.equal(status.issuesCreatedToday, 0);
  assert.equal(status.nextIssueTime, new Date(next).toISOString());
});

test('status evaluates the day boundary in the configured timezone', async () => {
  const { handler } = createHandler();
  // 2026-01-01T23:30Z is already Jan 2 in Asia/Manila (UTC+8) but still Jan 1 in UTC
  const reset = new Date('2026-01-01T15:00:00Z');
  const now = new Date('2026-01-01T23:30:00Z');
  writeState(handler, {
    lastDailyReset: reset.toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: reset.getTime(), todayTarget: 3, nextIssueTime: null }
    }
  });

  const RealDate = global.Date;
  global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
    static now() { return now.getTime(); }
  };
  try {
    const utc = await handler.getStatus([repo()], 'UTC');
    const manila = await handler.getStatus([repo()], 'Asia/Manila');
    assert.equal(utc.repositories[0].issuesCreatedToday, 1);
    assert.equal(manila.repositories[0].issuesCreatedToday, 0);
  } finally {
    global.Date = RealDate;
  }
});

test('honors repositorySelection.maxPerExecution', async () => {
  const { handler, created } = createHandler();
  const repos = ['a', 'b', 'c'].map(name => repo({ repo: name }));
  const cfg = { ...config, repositorySelection: { strategy: 'sequential', maxPerExecution: 1 } };

  const results = await handler.processRepositories(repos, {}, false, cfg);

  assert.deepEqual(created.map(c => c.repo), ['a']);
  const notSelected = results.filter(r => r.reason === 'Not selected this run').map(r => r.repo);
  assert.deepEqual(notSelected, ['b', 'c']);
});

test('failed results carry owner and repo so the CLI summary can name them', async () => {
  const { handler } = createHandler();
  handler.client.issues.create = async () => { throw new Error('Not Found'); };

  const results = await handler.processRepositories([repo({ repo: 'broken' })], {}, false, config);

  assert.equal(results.length, 1);
  assert.equal(results[0].success, false);
  assert.equal(results[0].owner, 'me');
  assert.equal(results[0].repo, 'broken');
  assert.deepEqual(describeFailures(results), ['me/broken: Not Found']);
});

test('skipped and created results carry owner and repo', async () => {
  const { handler } = createHandler();
  const repos = [repo({ repo: 'a' }), repo({ repo: 'b' }), repo({ repo: 'off', enabled: false })];
  const cfg = { ...config, repositorySelection: { strategy: 'sequential', maxPerExecution: 1 } };

  const results = await handler.processRepositories(repos, {}, false, cfg);

  for (const r of results) {
    assert.equal(r.owner, 'me');
    assert.ok(!r.repo.includes('/'), `repo should be the bare name, got ${r.repo}`);
  }
  assert.deepEqual(results.map(r => r.repo).sort(), ['a', 'b', 'off']);
});

test('round-robin rotates through repositories across runs', async () => {
  const { handler, created } = createHandler();
  const cursor = { index: 0 };
  handler.cursorStore = {
    getRoundRobinIndex: () => cursor.index,
    setRoundRobinIndex: (index) => { cursor.index = index; }
  };
  const repos = ['a', 'b', 'c'].map(name => repo({ repo: name }));
  const cfg = { ...config, repositorySelection: { strategy: 'round-robin', maxPerExecution: 1 } };

  for (let i = 0; i < 4; i++) {
    await handler.processRepositories(repos, {}, false, cfg);
  }

  assert.deepEqual(created.map(c => c.repo), ['a', 'b', 'c', 'a']);
});

test('round-robin does not skip the next repository when the previous one reached its target', async () => {
  const { handler, created } = createHandler();
  const cursor = { index: 0 };
  handler.cursorStore = {
    getRoundRobinIndex: () => cursor.index,
    setRoundRobinIndex: (index) => { cursor.index = index; }
  };
  const repos = [
    repo({ repo: 'a', dailyTarget: { min: 1, max: 1 } }),
    repo({ repo: 'b' }),
    repo({ repo: 'c' })
  ];
  const cfg = { ...config, repositorySelection: { strategy: 'round-robin', maxPerExecution: 1 } };

  for (let i = 0; i < 3; i++) {
    await handler.processRepositories(repos, {}, false, cfg);
  }

  assert.deepEqual(created.map(c => c.repo), ['a', 'b', 'c']);
});

test('a dry run does not advance the round-robin rotation', async () => {
  const { handler, created } = createHandler();
  const cursor = { index: 1 };
  handler.cursorStore = {
    getRoundRobinIndex: () => cursor.index,
    setRoundRobinIndex: (index) => { cursor.index = index; }
  };
  const repos = ['a', 'b', 'c'].map(name => repo({ repo: name }));
  const cfg = { ...config, repositorySelection: { strategy: 'round-robin', maxPerExecution: 1 } };

  await handler.processRepositories(repos, {}, true, cfg);
  await handler.processRepositories(repos, {}, true, cfg);
  assert.equal(cursor.index, 1);

  await handler.processRepositories(repos, {}, false, cfg);
  assert.deepEqual(created.map(c => c.repo), ['b']);
});

test('selection only spends slots on repositories that can take an issue now', async () => {
  const { handler, created } = createHandler();
  const repos = [
    repo({ repo: 'done', dailyTarget: { min: 1, max: 1 } }),
    repo({ repo: 'open' })
  ];
  const cfg = { ...config, repositorySelection: { strategy: 'sequential', maxPerExecution: 1 } };

  await handler.processRepositories(repos, {}, false, cfg);
  await handler.processRepositories(repos, {}, false, cfg);

  // First run fills 'done'; second run must not waste its only slot on it
  assert.deepEqual(created.map(c => c.repo), ['done', 'open']);
});

test('processes every ready repository when repositorySelection is omitted', async () => {
  const { handler, created } = createHandler();
  const repos = ['a', 'b', 'c'].map(name => repo({ repo: name }));

  await handler.processRepositories(repos, {}, false, config);

  assert.deepEqual(created.map(c => c.repo), ['a', 'b', 'c']);
});

test('renders ${date} and ${time} in the configured timezone', () => {
  const { handler } = createHandler();
  const now = new Date('2026-10-14T23:30:05Z');
  const tzConfig = {
    general: { timezone: 'Asia/Manila' },
    randomization: {},
    contentTemplates: [{ title: 'Update ${date} ${time}', body: 'At ${timestamp} on ${date}' }]
  };

  const { title, body } = handler.generateIssueContent(repo(), tzConfig, now);

  assert.equal(title, 'Update 2026-10-15 07:30:05');
  assert.equal(body, 'At 2026-10-14T23:30:05.000Z on 2026-10-15');
});

test('default issue title uses the configured timezone and falls back to UTC', () => {
  const { handler } = createHandler();
  const now = new Date('2026-10-15T00:05:00Z');

  const la = handler.generateIssueContent(repo(), { general: { timezone: 'America/Los_Angeles' } }, now);
  assert.equal(la.title, 'Automated Issue - 2026-10-14 17:05:00');

  const utc = handler.generateIssueContent(repo(), {}, now);
  assert.equal(utc.title, 'Automated Issue - 2026-10-15 00:05:00');
});

test('inserts configured titles literally, without replacement patterns or nested placeholders', () => {
  const { handler } = createHandler();
  const bugTitle = "Totals show $$ instead of $& for ${date} in $' and $`";
  const config = {
    randomization: { bugTitles: [bugTitle] },
    contentTemplates: [{ title: 'Bug: ${randomBugTitle}', body: '${randomBugTitle} in ${repo}' }]
  };

  const { title, body } = handler.generateIssueContent(repo({ repo: 'shop' }), config, new Date('2026-10-15T00:00:00Z'));

  assert.equal(title, `Bug: ${bugTitle}`);
  assert.equal(body, `${bugTitle} in shop`);
});

test('falls back to the default random titles when a title list is empty', () => {
  const { handler } = createHandler();
  const config = {
    randomization: { bugTitles: [], featureTitles: [], docTitles: [], perfTitles: [] },
    contentTemplates: [{ title: '${randomBugTitle}|${randomFeatureTitle}', body: '${randomDocTitle}|${randomPerfTitle}' }]
  };

  const { title, body } = handler.generateIssueContent(repo(), config);

  assert.equal(title, 'General bug|General feature');
  assert.equal(body, 'General documentation|General performance');
});

test('uses the configured contentTemplate when no contentTemplates list is set', () => {
  const { handler } = createHandler();
  const now = new Date('2026-10-15T00:05:00Z');
  const contentTemplate = { title: 'Progress ${date} for ${repo}', body: 'Logged at ${time}', labels: ['ignored'] };

  for (const contentTemplates of [undefined, []]) {
    const issue = handler.generateIssueContent(repo({ repo: 'shop' }), { contentTemplate, contentTemplates }, now);
    assert.equal(issue.title, 'Progress 2026-10-15 for shop');
    assert.equal(issue.body, 'Logged at 00:05:00');
    // Like simple issue mode, contentTemplate does not add labels
    assert.deepEqual(issue.labels, ['automated']);
  }
});

test('contentTemplates takes precedence over contentTemplate', () => {
  const { handler } = createHandler();
  const issue = handler.generateIssueContent(repo(), {
    contentTemplate: { title: 'Single', body: 'Single body' },
    contentTemplates: [{ title: 'From list', body: 'List body' }]
  });

  assert.equal(issue.title, 'From list');
  assert.equal(issue.body, 'List body');
});

test('fills a field the contentTemplate leaves out with the advanced default', () => {
  const { handler } = createHandler();
  const issue = handler.generateIssueContent(repo(), { contentTemplate: { body: 'Only a body' } }, new Date('2026-10-15T00:05:00Z'));

  assert.equal(issue.title, 'Automated Issue - 2026-10-15 00:05:00');
  assert.equal(issue.body, 'Only a body');
});

test('keeps the dated default title when the config has no contentTemplate', () => {
  const { handler } = createHandler();
  const cfg = loader.validate({ repositories: [{ owner: 'me', repo: 'demo' }] }, { requireToken: false });
  assert.equal(cfg.contentTemplate, DEFAULT_CONTENT_TEMPLATE);

  const issue = handler.generateIssueContent(repo(), cfg, new Date('2026-10-15T00:05:00Z'));

  assert.equal(issue.title, 'Automated Issue - 2026-10-15 00:05:00');
  assert.match(issue.body, /^# Automated Issue/);
});

test('fills ${owner} with the repository owner', () => {
  const { handler } = createHandler();
  const config = { contentTemplates: [{ title: '${owner}/${repo}', body: 'Owned by ${owner}' }] };

  const { title, body } = handler.generateIssueContent(repo({ owner: 'acme-org', repo: 'shop' }), config);

  assert.equal(title, 'acme-org/shop');
  assert.equal(body, 'Owned by acme-org');
});

test('leaves unknown placeholders as written', () => {
  const { handler } = createHandler();
  const config = { contentTemplates: [{ title: '${unknown} ${repo}', body: '${constructor} ${toString}' }] };

  const { title, body } = handler.generateIssueContent(repo({ repo: 'shop' }), config);

  assert.equal(title, '${unknown} shop');
  assert.equal(body, '${constructor} ${toString}');
});

test('caps a title filled from a long randomization title list entry at 256 characters', () => {
  const { handler } = createHandler();
  const config = {
    randomization: { bugTitles: ['Crash '.repeat(60)] },
    contentTemplates: [{ title: 'Bug: ${randomBugTitle}', body: `${'Details '.repeat(9000)}` }]
  };

  const { title, body } = handler.generateIssueContent(repo(), config);

  assert.ok(title.length <= 256);
  assert.ok(title.startsWith('Bug: Crash Crash'));
  assert.ok(title.endsWith('...'));
  assert.ok(body.length <= 65536);
  assert.match(body, /truncated to fit GitHub's issue size limit\)$/);
});

test('waits between repositories that create issues but not after the last one', async () => {
  const { handler, created } = createHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };

  await handler.processRepositories([repo({ repo: 'a' }), repo({ repo: 'b' }), repo({ repo: 'c' })], {}, false, config);

  assert.equal(created.length, 3);
  assert.deepEqual(delays, [1000, 1000]);
});

test('still waits after a failed create, since the request reached the API', async () => {
  const { handler } = createHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };
  handler.client.issues.create = async () => { throw new Error('Validation Failed'); };

  const results = await handler.processRepositories([repo({ repo: 'a' }), repo({ repo: 'b' })], {}, false, config);

  assert.ok(results.every(r => !r.success));
  assert.deepEqual(delays, [1000]);
});

test('does not wait between repositories in a dry run or for skipped repositories', async () => {
  const { handler, created } = createHandler();
  const delays = [];
  handler.delay = async (ms) => { delays.push(ms); };

  const results = await handler.processRepositories([repo({ repo: 'a' }), repo({ repo: 'b' })], {}, true, config);
  assert.equal(created.length, 0);
  assert.ok(results.every(r => r.dryRun));

  // One ready repo plus two that are done for the day: nothing follows the API call
  await handler.processRepositories([
    repo({ repo: 'a' }),
    repo({ repo: 'done-1', dailyTarget: { min: 0, max: 0 } }),
    repo({ repo: 'done-2', enabled: false })
  ], {}, false, config);
  assert.equal(created.length, 1);
  assert.deepEqual(delays, []);
});

test('daily reset follows the calendar day in general.timezone', () => {
  const { handler } = createHandler();
  // 23:30 UTC on Oct 29 is already Oct 30 in Manila (UTC+8)
  const state = { lastDailyReset: '2026-10-29T15:30:00.000Z' };
  const now = new Date('2026-10-29T23:30:00.000Z');
  assert.equal(handler.shouldResetDaily(state, 'UTC', now), false);
  assert.equal(handler.shouldResetDaily(state, 'Asia/Manila', now), true);
  // Same Manila day on both sides of UTC midnight
  assert.equal(handler.shouldResetDaily({ lastDailyReset: '2026-10-29T17:00:00.000Z' }, 'Asia/Manila', new Date('2026-10-30T01:00:00.000Z')), false);
});

test('daily reset does not depend on re-parsing toLocaleString output', (t) => {
  const { handler } = createHandler();
  // Some ICU/V8 pairings render text Date cannot parse back (Invalid Date on both
  // sides compared equal, so the day never rolled over)
  t.mock.method(Date.prototype, 'toLocaleString', () => 'unparseable');
  const state = { lastDailyReset: '2026-10-29T12:00:00.000Z' };
  assert.equal(handler.shouldResetDaily(state, 'UTC', new Date('2026-10-30T12:00:00.000Z')), true);
  assert.equal(handler.shouldResetDaily(state, 'UTC', new Date('2026-10-29T18:00:00.000Z')), false);
});

test('an unparseable lastDailyReset triggers a reset instead of throwing', () => {
  const { handler } = createHandler();
  assert.equal(handler.shouldResetDaily({ lastDailyReset: 'not a date' }, 'UTC'), true);
});

test('uniqueLabels drops repeated labels case-insensitively and keeps the first spelling', () => {
  assert.deepEqual(uniqueLabels(['Bug', 'automated', 'bug', 'automated', 'docs']), ['Bug', 'automated', 'docs']);
  assert.deepEqual(uniqueLabels([]), []);
});

test('a template label that repeats a repository label is sent once', async () => {
  const { handler, created } = createHandler();
  const cfg = {
    ...config,
    contentTemplates: [{ title: 'T', body: 'B', labels: ['Automated', 'bug'] }]
  };

  const preview = handler.generateIssueContent(repo({ labels: ['automated', 'main'] }), cfg);
  assert.deepEqual(preview.labels, ['Automated', 'bug', 'main']);

  await handler.processRepositories([repo({ labels: ['automated', 'BUG'] })], null, false, cfg);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, ['Automated', 'bug']);
});

// A stored next issue time far past the longest configured interval: the system
// clock was stepped back after it was written, or it was hand edited
function writeFarFutureWait(handler, now) {
  writeState(handler, {
    lastDailyReset: new Date(now).toISOString(),
    repositories: {
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: now - 1000, todayTarget: 3, targetRange: { min: 3, max: 3 }, nextIssueTime: now + 30 * 24 * 60 * 60 * 1000 }
    }
  });
}

test('a stored wait past intervalMinutes.max is cut to that bound and then ends', async () => {
  const { handler, created } = createHandler();
  const realNow = Date.now;
  const now = realNow();
  const interval = repo({ intervalMinutes: { min: 30, max: 60 } });
  writeFarFutureWait(handler, now);
  try {
    Date.now = () => now;
    const [waiting] = await handler.processRepositories([interval], {}, false, config, new Date(now));
    assert.equal(created.length, 0);
    assert.equal(waiting.reason, 'Waiting for interval (60 minutes remaining)');
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, now + 60 * 60 * 1000);

    // The saved bound does not move forward again on later runs
    Date.now = () => now + 30 * 60 * 1000;
    const [stillWaiting] = await handler.processRepositories([interval], {}, false, config, new Date(now + 30 * 60 * 1000));
    assert.equal(stillWaiting.reason, 'Waiting for interval (30 minutes remaining)');

    Date.now = () => now + 61 * 60 * 1000;
    const [result] = await handler.processRepositories([interval], {}, false, config, new Date(now + 61 * 60 * 1000));
    assert.equal(result.success, true);
    assert.equal(created.length, 1);
  } finally {
    Date.now = realNow;
  }
});

test('a dry run reports the bounded wait without saving it', async () => {
  const { handler, created } = createHandler();
  const realNow = Date.now;
  const now = realNow();
  writeFarFutureWait(handler, now);
  const stored = readState(handler).repositories['me/demo'].nextIssueTime;
  try {
    Date.now = () => now;
    const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 60, max: 90 } })], {}, true, config, new Date(now));
    assert.equal(created.length, 0);
    assert.equal(result.reason, 'Waiting for interval (90 minutes remaining)');
    assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, stored);
  } finally {
    Date.now = realNow;
  }
});

test('status shows a stored wait past intervalMinutes.max at that bound', async () => {
  const { handler } = createHandler();
  const realNow = Date.now;
  const now = realNow();
  writeFarFutureWait(handler, now);
  try {
    Date.now = () => now;
    const { repositories: [status] } = await handler.getStatus([repo({ intervalMinutes: { min: 60, max: 120 } })], 'UTC');
    assert.equal(status.nextIssueTime, new Date(now + 120 * 60 * 1000).toISOString());
  } finally {
    Date.now = realNow;
  }
});

test('without intervalMinutes a far-future stored wait is cleared instead of honored', async () => {
  const { handler, created } = createHandler();
  const now = Date.now();
  writeFarFutureWait(handler, now);

  const [result] = await handler.processRepositories([repo()], {}, false, config);

  assert.equal(created.length, 1);
  assert.equal(result.success, true);
  assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, null);
});

test('status reports unreadable stored issue times instead of throwing', async () => {
  const { handler } = createHandler();
  writeState(handler, {
    lastDailyReset: new Date().toISOString(),
    repositories: {
      // A hand-edited string and a number past the Date range (which still holds the run back)
      'me/demo': { issuesCreatedToday: 1, lastIssueTime: 'yesterday', todayTarget: 3, nextIssueTime: 1e20 },
      'me/other': { issuesCreatedToday: 1, lastIssueTime: 1e20, todayTarget: 3, nextIssueTime: 'soon' }
    }
  });

  const { repositories: [demo, other] } = await handler.getStatus([repo(), repo({ repo: 'other' })], 'UTC');

  assert.equal(demo.lastIssueTime, 'Unknown');
  assert.equal(demo.nextIssueTime, 'Unknown');
  assert.equal(other.lastIssueTime, 'Unknown');
  // A non-numeric value never makes the run wait (now < 'soon' is false)
  assert.equal(other.nextIssueTime, 'Any time');
});

// A run started just before midnight crosses it during the pause between
// repositories; every issue it creates is counted in the day the run reset to,
// so each one must also be dated in that day
test('dates every issue of a run from the clock reading that counts it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-23T23:59:59.000Z') });
  const { handler, created } = createHandler();
  handler.delay = async () => t.mock.timers.tick(2000);
  const cfg = {
    ...config,
    contentTemplates: [{ title: 'Daily ${repo} ${date}', body: 'At ${date} ${time} (${timestamp})' }]
  };

  await handler.processRepositories([repo({ repo: 'one' }), repo({ repo: 'two' })], null, false, cfg);

  assert.equal(created.length, 2);
  assert.deepEqual(created.map(issue => issue.title), ['Daily one 2026-11-23', 'Daily two 2026-11-23']);
  assert.equal(created[1].body, 'At 2026-11-23 23:59:59 (2026-11-23T23:59:59.000Z)');

  const state = readState(handler);
  assert.equal(state.lastDailyReset, '2026-11-23T23:59:59.000Z');
  assert.equal(state.repositories['me/two'].lastIssueTime, Date.parse('2026-11-23T23:59:59.000Z'));
});

test('processRepositories takes its clock reading from the caller', async () => {
  const { handler, created } = createHandler();
  const at = new Date('2026-03-01T08:30:00.000Z');
  const cfg = { ...config, general: { timezone: 'Asia/Manila' }, contentTemplates: [{ title: '${date} ${time}', body: 'B' }] };

  await handler.processRepositories([repo()], null, false, cfg, at);

  assert.equal(created[0].title, '2026-03-01 16:30:00');
  const state = readState(handler);
  assert.equal(state.lastDailyReset, at.toISOString());
  assert.equal(state.repositories['me/demo'].lastIssueTime, at.getTime());
});

test('a created issue schedules the next one within intervalMinutes', async () => {
  const { handler } = createHandler();
  const before = Date.now();

  const [result] = await handler.processRepositories([repo({ intervalMinutes: { min: 30, max: 90 } })], {}, false, config);
  const after = Date.now();

  assert.equal(result.success, true);
  assert.equal(result.skipped, undefined);
  const saved = readState(handler).repositories['me/demo'];
  assert.ok(saved.lastIssueTime >= before && saved.lastIssueTime <= after);
  const waitMs = saved.nextIssueTime - saved.lastIssueTime;
  assert.equal(waitMs % 60000, 0, 'the interval is a whole number of minutes');
  assert.ok(waitMs >= 30 * 60000 && waitMs <= 90 * 60000, `wait of ${waitMs / 60000} minutes is outside 30-90`);
});

test('the run after a created issue waits out its interval instead of creating another', async () => {
  const { handler, created } = createHandler();
  const spaced = repo({ intervalMinutes: { min: 45, max: 45 } });

  await handler.processRepositories([spaced], {}, false, config);
  const [result] = await handler.processRepositories([spaced], {}, false, config);

  assert.equal(created.length, 1);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /^Waiting for interval \((44|45) minutes remaining\)$/);
  assert.equal(readState(handler).repositories['me/demo'].issuesCreatedToday, 1);
});

test('the run after an elapsed interval creates the next issue and schedules a new wait', async () => {
  const { handler, created } = createHandler();
  const spaced = repo({ intervalMinutes: { min: 45, max: 45 } });

  await handler.processRepositories([spaced], {}, false, config);
  const state = readState(handler);
  const firstNext = Date.now() - 1000;
  state.repositories['me/demo'].nextIssueTime = firstNext;
  writeState(handler, state);

  const [result] = await handler.processRepositories([spaced], {}, false, config);

  assert.equal(created.length, 2);
  assert.equal(result.skipped, undefined);
  const saved = readState(handler).repositories['me/demo'];
  assert.equal(saved.issuesCreatedToday, 2);
  assert.equal(saved.nextIssueTime - saved.lastIssueTime, 45 * 60000);
  assert.ok(saved.nextIssueTime > firstNext);
});

test('without intervalMinutes a created issue sets no wait for the next run', async () => {
  const { handler, created } = createHandler();

  await handler.processRepositories([repo()], {}, false, config);
  await handler.processRepositories([repo()], {}, false, config);

  assert.equal(created.length, 2);
  assert.equal(readState(handler).repositories['me/demo'].nextIssueTime, null);
});

test('a dry run with intervalMinutes does not hold back the next real run', async () => {
  const { handler, created } = createHandler();
  const spaced = repo({ intervalMinutes: { min: 45, max: 45 } });

  const [preview] = await handler.processRepositories([spaced], {}, true, config);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.progress, '1/3');

  const [result] = await handler.processRepositories([spaced], {}, false, config);

  assert.equal(created.length, 1);
  assert.equal(result.skipped, undefined);
  assert.equal(readState(handler).repositories['me/demo'].issuesCreatedToday, 1);
});
