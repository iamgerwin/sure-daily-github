import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// Isolate state before the executor imports it; the run lock path is read per
// call, so each test points SDG_RUN_LOCK_FILE at its own directory
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-exec-lock-'));
process.env.SDG_STATE_FILE = path.join(stateDir, 'state.json');
process.env.SDG_ISSUE_STATE_FILE = path.join(stateDir, 'issue-state.json');

const { default: executor } = await import('../src/core/executor.js');
const { default: logger } = await import('../src/utils/logger.js');

function useLockFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-exec-lock-'));
  const lockFile = path.join(dir, 'run.lock');
  const previous = process.env.SDG_RUN_LOCK_FILE;
  process.env.SDG_RUN_LOCK_FILE = lockFile;
  for (const level of ['info', 'warn', 'error']) mock.method(logger, level, () => {});
  t.after(() => {
    mock.restoreAll();
    if (previous === undefined) delete process.env.SDG_RUN_LOCK_FILE;
    else process.env.SDG_RUN_LOCK_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return lockFile;
}

test('execute skips the run and names the holder when another live process holds the lock', async (t) => {
  const lockFile = useLockFile(t);
  const holder = { pid: process.ppid, startedAt: Date.now() };
  fs.writeFileSync(lockFile, JSON.stringify(holder));
  const run = mock.method(executor, 'run', async () => ({ success: true }));

  const result = await executor.execute({});

  assert.equal(run.mock.callCount(), 0);
  assert.equal(result.success, false);
  assert.equal(result.locked, true);
  assert.equal(result.error, `Another execution is already in progress (pid ${process.ppid})`);
  // The other process's lock is left untouched
  assert.deepEqual(JSON.parse(fs.readFileSync(lockFile, 'utf8')), holder);
});

test('execute returns an error without running when the lock cannot be created', async (t) => {
  const lockFile = useLockFile(t);
  // The lock directory is a regular file, so creating it fails
  fs.writeFileSync(path.join(path.dirname(lockFile), 'blocker'), '');
  process.env.SDG_RUN_LOCK_FILE = path.join(path.dirname(lockFile), 'blocker', 'run.lock');
  const run = mock.method(executor, 'run', async () => ({ success: true }));

  const result = await executor.execute({});

  assert.equal(run.mock.callCount(), 0);
  assert.equal(result.success, false);
  assert.equal(result.locked, undefined);
  assert.match(result.error, /^Failed to acquire run lock: (EEXIST|ENOTDIR)/);
});

test('execute holds the lock during the run and releases it afterwards', async (t) => {
  const lockFile = useLockFile(t);
  let heldDuringRun = null;
  const run = mock.method(executor, 'run', async (cfg) => {
    heldDuringRun = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    return { success: true, results: [], cfg };
  });

  const cfg = { general: {} };
  const result = await executor.execute(cfg);

  assert.equal(run.mock.callCount(), 1);
  assert.equal(run.mock.calls[0].arguments[0], cfg);
  assert.equal(result.success, true);
  assert.equal(heldDuringRun.pid, process.pid);
  assert.equal(fs.existsSync(lockFile), false);
});

test('execute releases the lock when the run throws', async (t) => {
  const lockFile = useLockFile(t);
  mock.method(executor, 'run', async () => {
    throw new Error('boom');
  });

  await assert.rejects(executor.execute({}), /boom/);
  assert.equal(fs.existsSync(lockFile), false);

  // The next execution is not blocked by the failed one
  const run = mock.method(executor, 'run', async () => ({ success: true }));
  assert.equal((await executor.execute({})).success, true);
  assert.equal(run.mock.callCount(), 1);
});

test('execute reclaims a lock older than the stale window and runs', async (t) => {
  const lockFile = useLockFile(t);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, startedAt: Date.now() - 3 * 60 * 60 * 1000 }));
  const run = mock.method(executor, 'run', async () => ({ success: true }));

  const result = await executor.execute({});

  assert.equal(run.mock.callCount(), 1);
  assert.equal(result.success, true);
  assert.equal(fs.existsSync(lockFile), false);
});

test('execute reclaims a lock left by a process that is gone', async (t) => {
  const lockFile = useLockFile(t);
  // A finished child's pid is no longer alive
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, startedAt: Date.now() }));
  const run = mock.method(executor, 'run', async () => ({ success: true }));

  const result = await executor.execute({});

  assert.equal(run.mock.callCount(), 1);
  assert.equal(result.success, true);
  assert.equal(fs.existsSync(lockFile), false);
});

test('execute re-reads the state file under the lock before running', async (t) => {
  useLockFile(t);
  const { default: state } = await import('../src/utils/state.js');
  const now = new Date('2026-10-14T10:00:00Z');
  // The scheduler process loaded the state before another process committed
  state.reload();
  const other = new (state.constructor)({ filePath: state.filePath });
  other.recordCommit('me', 'demo', 'UTC', now);
  assert.equal(state.isCommitNeeded('me', 'demo', 1, 'UTC', now), true);

  let neededDuringRun = null;
  mock.method(executor, 'run', async () => {
    neededDuringRun = state.isCommitNeeded('me', 'demo', 1, 'UTC', now);
    return { success: true };
  });

  assert.equal((await executor.execute({})).success, true);
  assert.equal(neededDuringRun, false);
});

test('execute does not read the state file when another process holds the lock', async (t) => {
  const lockFile = useLockFile(t);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, startedAt: Date.now() }));
  const { default: state } = await import('../src/utils/state.js');
  const reload = mock.method(state, 'reload');

  const result = await executor.execute({});

  assert.equal(result.locked, true);
  assert.equal(reload.mock.callCount(), 0);
});
