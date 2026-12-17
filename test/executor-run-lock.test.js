import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// Isolate state and run lock before the executor imports them
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-executor-lock-'));
process.env.SDG_STATE_FILE = path.join(stateDir, 'state.json');
process.env.SDG_ISSUE_STATE_FILE = path.join(stateDir, 'issue-state.json');
const lockFile = path.join(stateDir, 'run.lock');
process.env.SDG_RUN_LOCK_FILE = lockFile;

const { default: executor } = await import('../src/core/executor.js');

const cfg = { general: { mode: 'commit' }, repositories: [] };

test.afterEach(() => {
  mock.restoreAll();
  process.env.SDG_RUN_LOCK_FILE = lockFile;
  fs.rmSync(lockFile, { force: true });
});

test('execute runs while holding the run lock and releases it afterwards', async () => {
  let lockDuringRun = null;
  const run = mock.method(executor, 'run', async (override) => {
    lockDuringRun = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    return { success: true, results: [], override };
  });

  const result = await executor.execute(cfg);

  assert.equal(run.mock.callCount(), 1);
  assert.equal(result.success, true);
  assert.equal(result.override, cfg, 'the config override reaches run');
  assert.equal(lockDuringRun.pid, process.pid);
  assert.equal(fs.existsSync(lockFile), false, 'the lock is released after the run');
});

test('execute skips the run while another live process holds the lock', async () => {
  // The parent process is alive for the whole test, and a fresh startedAt is not stale
  const holder = JSON.stringify({ pid: process.ppid, startedAt: Date.now() });
  fs.writeFileSync(lockFile, holder);
  const run = mock.method(executor, 'run', async () => ({ success: true }));

  const result = await executor.execute(cfg);

  assert.equal(run.mock.callCount(), 0, 'no handler runs without the lock');
  assert.equal(result.success, false);
  assert.equal(result.locked, true);
  assert.match(result.error, new RegExp(`Another execution is already in progress \\(pid ${process.ppid}\\)`));
  assert.equal(fs.readFileSync(lockFile, 'utf8'), holder, "the other process's lock is left untouched");
});

test('execute reclaims a lock left by a process that is gone', async () => {
  // A finished child's pid is no longer alive
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, startedAt: Date.now() }));
  const run = mock.method(executor, 'run', async () => ({ success: true, results: [] }));

  const result = await executor.execute(cfg);

  assert.equal(run.mock.callCount(), 1);
  assert.equal(result.success, true);
  assert.equal(fs.existsSync(lockFile), false);
});

test('execute releases the lock when the run throws', async () => {
  mock.method(executor, 'run', async () => { throw new Error('boom'); });

  await assert.rejects(executor.execute(cfg), /boom/);

  assert.equal(fs.existsSync(lockFile), false, 'a failed run must not leave the lock behind');

  // The next execution is not locked out
  const run = mock.method(executor, 'run', async () => ({ success: true, results: [] }));
  const result = await executor.execute(cfg);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(result.success, true);
});

test('execute reports a lock that cannot be created instead of throwing', async () => {
  // The lock directory would have to be created inside a regular file
  const notADir = path.join(stateDir, 'not-a-directory');
  fs.writeFileSync(notADir, '');
  process.env.SDG_RUN_LOCK_FILE = path.join(notADir, 'run.lock');
  const run = mock.method(executor, 'run', async () => ({ success: true }));

  const result = await executor.execute(cfg);

  assert.equal(run.mock.callCount(), 0);
  assert.equal(result.success, false);
  assert.equal(result.locked, undefined, 'a broken lock path is a failure, not a held lock');
  // mkdir reports EEXIST or ENOTDIR depending on the platform
  assert.match(result.error, /^Failed to acquire run lock: .*not-a-directory/);
});
