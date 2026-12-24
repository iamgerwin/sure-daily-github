import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { acquireRunLock, lockFilePath, resolveLockPath, staleMs } from '../src/utils/run-lock.js';
import logger from '../src/utils/logger.js';
import executor from '../src/core/executor.js';

const execFileP = promisify(execFile);

function useTmpLockFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-lock-'));
  const filePath = path.join(dir, 'nested', 'run.lock');
  process.env.SDG_RUN_LOCK_FILE = filePath;
  t.after(() => {
    delete process.env.SDG_RUN_LOCK_FILE;
    delete process.env.SDG_RUN_LOCK_STALE_MS;
  });
  return filePath;
}

// The parent process (the test runner) is guaranteed to be alive
function writeForeignLock(filePath, { pid = process.ppid, startedAt = Date.now() } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ pid, startedAt }));
}

test('acquireRunLock is exclusive until released', (t) => {
  const filePath = useTmpLockFile(t);

  const first = acquireRunLock();
  assert.equal(first.acquired, true);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.pid);

  const second = acquireRunLock();
  assert.equal(second.acquired, false);
  assert.equal(second.holder.pid, process.pid);

  first.release();
  assert.equal(fs.existsSync(filePath), false);

  const third = acquireRunLock();
  assert.equal(third.acquired, true);
  third.release();
});

test('acquireRunLock refuses a lock held by another live process', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath);

  const result = acquireRunLock();
  assert.equal(result.acquired, false);
  assert.equal(result.holder.pid, process.ppid);
});

test('acquireRunLock reclaims a lock left by a dead process', (t) => {
  const filePath = useTmpLockFile(t);
  // PIDs are capped well below this on Linux and macOS
  writeForeignLock(filePath, { pid: 2 ** 30 });

  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
});

test('acquireRunLock reclaims a lock an earlier process left under our own PID', (t) => {
  // A container restart gives the service the same PID (1) every time, so a
  // lock from the crashed previous run names this live process
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: process.pid, startedAt: Date.now() - 60 * 1000 });

  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
  assert.equal(fs.existsSync(filePath), false);
});

test('a lock this process holds stays held against its own second acquire', (t) => {
  const filePath = useTmpLockFile(t);
  const first = acquireRunLock({ now: 1000 });
  assert.equal(first.acquired, true);

  const again = acquireRunLock({ now: Date.now() });
  assert.equal(again.acquired, false);
  assert.equal(again.holder.startedAt, 1000);
  first.release();
});

test('a stale release handle does not remove a later lock of the same process', (t) => {
  const filePath = useTmpLockFile(t);
  const first = acquireRunLock({ now: 1000 });
  first.release();

  const second = acquireRunLock({ now: 2000 });
  assert.equal(second.acquired, true);
  first.release();
  assert.equal(fs.existsSync(filePath), true, 'the second acquisition still holds the lock');
  assert.equal(acquireRunLock().acquired, false);

  second.release();
  assert.equal(fs.existsSync(filePath), false);
});

test('a stale release handle cannot remove a lock reacquired at the same time', (t) => {
  const filePath = useTmpLockFile(t);
  const first = acquireRunLock({ now: 1000 });
  const firstRaw = fs.readFileSync(filePath, 'utf8');
  first.release();

  const second = acquireRunLock({ now: 1000 });
  t.after(() => second.release());
  assert.equal(second.acquired, true);
  const secondRaw = fs.readFileSync(filePath, 'utf8');
  assert.notEqual(secondRaw, firstRaw, 'each acquisition has a distinct identity');

  first.release();
  assert.equal(fs.readFileSync(filePath, 'utf8'), secondRaw);
  assert.equal(acquireRunLock({ now: 1000 }).acquired, false);

  second.release();
  assert.equal(fs.existsSync(filePath), false);
});

test('a replaced same-time lock is not removed by its previous owner', (t) => {
  const filePath = useTmpLockFile(t);
  const first = acquireRunLock({ now: 1000 });
  t.after(() => first.release());
  fs.rmSync(filePath);

  const second = acquireRunLock({ now: 1000 });
  t.after(() => second.release());
  assert.equal(second.acquired, true);
  const secondRaw = fs.readFileSync(filePath, 'utf8');

  first.release();
  assert.equal(fs.readFileSync(filePath, 'utf8'), secondRaw);
  assert.equal(acquireRunLock({ now: 1000 }).acquired, false);

  second.release();
  assert.equal(fs.existsSync(filePath), false);
});

test('acquireRunLock reclaims unreadable or expired locks', (t) => {
  const filePath = useTmpLockFile(t);

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{not json');
  let result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();

  process.env.SDG_RUN_LOCK_STALE_MS = '1000';
  writeForeignLock(filePath, { startedAt: Date.now() - 5000 });
  result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
});

test('acquireRunLock reclaims a live-PID lock without a usable start time', (t) => {
  const filePath = useTmpLockFile(t);

  for (const startedAt of [null, '2026-01-01T00:00:00Z', 'soon']) {
    writeForeignLock(filePath, { startedAt });
    const result = acquireRunLock();
    assert.equal(result.acquired, true, `startedAt ${JSON.stringify(startedAt)}`);
    result.release();
  }
});

// kill(0, 0) and kill(-1, 0) succeed (they signal a process group, or every
// process), so these must not be read as a live holder
test('acquireRunLock reclaims a fresh lock whose pid names no single process', (t) => {
  const filePath = useTmpLockFile(t);

  for (const pid of [0, -1, -process.ppid]) {
    writeForeignLock(filePath, { pid });
    const result = acquireRunLock();
    assert.equal(result.acquired, true, `pid ${pid}`);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.pid);
    result.release();
  }
});

test('acquireRunLock ages a lock dated ahead of the clock by its distance', (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '1000';

  // Slightly ahead (clock nudged back a little): still held
  writeForeignLock(filePath, { startedAt: Date.now() + 500 });
  let result = acquireRunLock();
  assert.equal(result.acquired, false);

  // Far ahead (clock stepped back past the limit): reclaimed, not held until
  // the clock catches up
  writeForeignLock(filePath, { startedAt: Date.now() + 60 * 60 * 1000 });
  result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
});

test('a held lock is refreshed so a long run outlives the stale window', (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '1000';

  // Taken 5 seconds ago: without a refresh its age alone would reclaim it
  const lock = acquireRunLock({ now: Date.now() - 5000 });
  assert.equal(lock.acquired, true);
  assert.equal(lock.refresh(), true);

  const contents = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(contents.pid, process.pid);
  assert.ok(Date.now() - contents.refreshedAt < 1000, 'refreshedAt is current');
  assert.ok(Date.now() - contents.startedAt >= 5000, 'startedAt keeps the acquisition time');

  const second = acquireRunLock();
  assert.equal(second.acquired, false, 'a refreshed live lock is not reclaimed');
  lock.release();
  assert.equal(fs.existsSync(filePath), false, 'release still removes a refreshed lock');
});

test('acquireRunLock ages a live-PID lock from its last refresh', (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '1000';

  // Old start, recent refresh: the holder is still working
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ pid: process.ppid, startedAt: Date.now() - 60000, refreshedAt: Date.now() }));
  assert.equal(acquireRunLock().acquired, false);

  // Refreshes stopped (a reused PID no longer refreshes): reclaimed
  fs.writeFileSync(filePath, JSON.stringify({ pid: process.ppid, startedAt: Date.now() - 60000, refreshedAt: Date.now() - 5000 }));
  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
});

test('refresh leaves a lock that now belongs to someone else untouched', (t) => {
  const filePath = useTmpLockFile(t);

  const warn = t.mock.method(logger, 'warn', () => {});
  const lock = acquireRunLock();
  writeForeignLock(filePath, { startedAt: 12345 });
  assert.equal(lock.lost, false);
  assert.equal(lock.refresh(), false);
  assert.equal(lock.lost, true, 'the handle reports the lock as lost');
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /taken over/);
  assert.equal(lock.refresh(), false, 'a lost lock is not refreshed again');
  assert.equal(warn.mock.callCount(), 1, 'the loss is warned about once');
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { pid: process.ppid, startedAt: 12345 });
  assert.deepEqual(lockDirEntries(filePath), ['run.lock'], 'no temp file left behind');
  lock.release();
  assert.equal(fs.existsSync(filePath), true);
});

test('a lock deleted externally is reported lost and the timer stops refreshing it', async (t) => {
  const filePath = useTmpLockFile(t);
  const warn = t.mock.method(logger, 'warn', () => {});

  const lock = acquireRunLock({ refreshMs: 20 });
  fs.rmSync(filePath);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(lock.lost, true);
  assert.equal(fs.existsSync(filePath), false, 'a refresh never recreates a deleted lock');
  assert.equal(warn.mock.callCount(), 1, 'the timer stopped after the first lost refresh');
  assert.equal(lock.refresh(), false);
  lock.release();
});

test('a refresh that fails on a read-only directory keeps the lock and retries', (t) => {
  const filePath = useTmpLockFile(t);
  const warn = t.mock.method(logger, 'warn', () => {});
  const dir = path.dirname(filePath);

  const lock = acquireRunLock();
  const before = fs.readFileSync(filePath, 'utf8');
  fs.chmodSync(dir, 0o555);
  t.after(() => fs.chmodSync(dir, 0o755));
  // Root ignores directory permissions, so there is no failure to observe
  let writable = true;
  try { fs.writeFileSync(path.join(dir, 'probe'), ''); fs.rmSync(path.join(dir, 'probe')); } catch (_) { writable = false; }

  const result = lock.refresh();
  if (!writable) {
    assert.equal(result, false);
    assert.equal(lock.lost, false, 'a filesystem error does not give the lock up');
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    assert.match(warn.mock.calls[0].arguments[0], /Could not refresh/);
  }
  fs.chmodSync(dir, 0o755);
  assert.equal(lock.refresh(), true, 'the next refresh succeeds once the directory is writable');
  assert.deepEqual(lockDirEntries(filePath), ['run.lock'], 'no temp file left behind');
  lock.release();
  assert.equal(fs.existsSync(filePath), false);
});

test('acquireRunLock ages a refreshedAt dated ahead of the clock by its distance', (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '1000';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  // Slightly ahead (clock skew): still held
  fs.writeFileSync(filePath, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), refreshedAt: Date.now() + 500 }));
  assert.equal(acquireRunLock().acquired, false);

  // Far ahead (clock stepped back): reclaimed rather than blocking until the clock catches up
  fs.writeFileSync(filePath, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), refreshedAt: Date.now() + 60000 }));
  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
});

test('refresh never throws and keeps a lock it cannot read', (t) => {
  const filePath = useTmpLockFile(t);
  const warn = t.mock.method(logger, 'warn', () => {});

  const lock = acquireRunLock();
  const before = fs.readFileSync(filePath, 'utf8');
  fs.chmodSync(filePath, 0o000);
  t.after(() => fs.rmSync(path.dirname(filePath), { recursive: true, force: true }));
  // Root reads the file regardless of its mode, so the refresh just succeeds
  const unreadable = (() => { try { fs.readFileSync(filePath); return false; } catch (_) { return true; } })();

  let result;
  assert.doesNotThrow(() => { result = lock.refresh(); });
  fs.chmodSync(filePath, 0o644);
  if (unreadable) {
    assert.equal(result, false);
    assert.equal(lock.lost, false, 'an unreadable lock is not treated as taken over');
    assert.equal(fs.readFileSync(filePath, 'utf8'), before, 'the lock is put back unchanged');
    assert.equal(warn.mock.callCount(), 1);
  }
  assert.deepEqual(lockDirEntries(filePath), ['run.lock'], 'no temp file left behind');
  lock.release();
  assert.equal(fs.existsSync(filePath), false);
});

test('refresh never overwrites a lock another process takes mid-refresh', (t) => {
  const filePath = useTmpLockFile(t);

  const lock = acquireRunLock();
  // Another process reclaims the path while ours is moved aside
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === filePath && !fs.existsSync(filePath)) writeForeignLock(filePath, { startedAt: 777 });
    return link(from, to);
  });
  assert.equal(lock.refresh(), false);
  t.mock.restoreAll();

  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { pid: process.ppid, startedAt: 777 });
  assert.deepEqual(lockDirEntries(filePath), ['run.lock'], 'no temp file left behind');
  lock.release();
  assert.equal(fs.existsSync(filePath), true, 'release leaves the other holder alone');
});

test('the refresh timer runs while the lock is held and stops on release', async (t) => {
  const filePath = useTmpLockFile(t);

  const lock = acquireRunLock({ refreshMs: 20 });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(Number.isFinite(JSON.parse(fs.readFileSync(filePath, 'utf8')).refreshedAt), 'timer refreshed the lock');

  lock.release();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fs.existsSync(filePath), false, 'no refresh recreates a released lock');
});

test('staleMs reads whole milliseconds and ignores surrounding whitespace', () => {
  assert.equal(staleMs('1000'), 1000);
  assert.equal(staleMs(' 7200000\n'), 7200000);
});

test('staleMs keeps the 2 hour default for values that are not whole milliseconds', () => {
  const twoHours = 2 * 60 * 60 * 1000;
  for (const value of [undefined, '', '   ', '0', '-5', '0.5', '1e-3', '1e3', '0x10', '2h', 'Infinity', '9'.repeat(20)]) {
    assert.equal(staleMs(value), twoHours, `value ${JSON.stringify(value)}`);
  }
});

test('a hex SDG_RUN_LOCK_STALE_MS does not let a second run take a live lock', (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '0x10';

  // Held by a live process for 5 seconds: well inside the 2 hour default,
  // but far past the 16ms that Number('0x10') would have given
  writeForeignLock(filePath, { startedAt: Date.now() - 5000 });
  const result = acquireRunLock();
  assert.equal(result.acquired, false);
  assert.equal(result.holder.pid, process.ppid);
});

test('release does not remove a lock that now belongs to someone else', (t) => {
  const filePath = useTmpLockFile(t);

  const lock = acquireRunLock();
  writeForeignLock(filePath);
  lock.release();
  assert.equal(fs.existsSync(filePath), true);
});

test('acquireRunLock with a filePath is independent of the shared run lock', (t) => {
  const filePath = useTmpLockFile(t);
  const other = path.join(path.dirname(filePath), 'pr-maint.lock');

  const shared = acquireRunLock();
  const separate = acquireRunLock({ filePath: other });
  assert.equal(shared.acquired, true);
  assert.equal(separate.acquired, true);
  assert.equal(acquireRunLock({ filePath: other }).acquired, false);

  separate.release();
  assert.equal(fs.existsSync(other), false);
  assert.equal(fs.existsSync(filePath), true);
  shared.release();
});

test('executor.execute skips when another process holds the lock', async (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath);

  const original = executor.run;
  let calls = 0;
  executor.run = async () => { calls++; return { success: true }; };
  t.after(() => { executor.run = original; });

  const result = await executor.execute({});
  assert.equal(result.success, false);
  assert.equal(result.locked, true);
  assert.match(result.error, new RegExp(`pid ${process.ppid}`));
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(filePath), true, 'foreign lock must be left in place');
});

test('executor.execute releases the lock even when the run throws', async (t) => {
  const filePath = useTmpLockFile(t);

  const original = executor.run;
  executor.run = async () => {
    assert.equal(fs.existsSync(filePath), true, 'lock is held during the run');
    throw new Error('boom');
  };
  t.after(() => { executor.run = original; });

  await assert.rejects(executor.execute({}), /boom/);
  assert.equal(fs.existsSync(filePath), false);
});

function lockDirEntries(filePath) {
  return fs.readdirSync(path.dirname(filePath)).sort();
}

test('acquireRunLock never exposes a partially written lock', (t) => {
  const filePath = useTmpLockFile(t);
  const originalLink = fs.linkSync;
  let seen = null;
  t.mock.method(fs, 'linkSync', (src, dest) => {
    // The lock path must not exist before the link, and the source is complete
    assert.equal(fs.existsSync(dest), false);
    seen = JSON.parse(fs.readFileSync(src, 'utf8'));
    return originalLink(src, dest);
  });

  const lock = acquireRunLock();
  assert.equal(lock.acquired, true);
  assert.equal(seen.pid, process.pid);
  assert.deepEqual(lockDirEntries(filePath), ['run.lock'], 'temp file is cleaned up');
  lock.release();
});

test('acquireRunLock leaves no temp file behind when the lock is held', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath);

  const result = acquireRunLock();
  assert.equal(result.acquired, false);
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
});

test('acquireRunLock falls back to an exclusive create without hard links', (t) => {
  const filePath = useTmpLockFile(t);
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
  });

  const first = acquireRunLock();
  assert.equal(first.acquired, true);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.pid);
  assert.equal(acquireRunLock().acquired, false, 'fallback is still exclusive');
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
  first.release();
});

test('acquireRunLock surfaces unexpected link errors', (t) => {
  const filePath = useTmpLockFile(t);
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('disk gone'), { code: 'EIO' });
  });

  assert.throws(() => acquireRunLock(), /disk gone/);
  assert.deepEqual(lockDirEntries(filePath), []);
});

test('acquireRunLock does not delete a fresh lock taken while reclaiming a stale one', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });

  // Another caller reclaims the same stale lock and publishes its own first
  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    fs.rmSync(filePath);
    writeForeignLock(filePath);
    return originalRename(src, dest);
  });

  const result = acquireRunLock();
  assert.equal(result.acquired, false);
  assert.equal(result.holder.pid, process.ppid);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.ppid, 'fresh lock is put back');
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
});

// Another caller reclaims the same stale lock and publishes its own first;
// from then on every new file write fails as on a full disk
function raceFreshLockThenFillDisk(t, filePath) {
  const originalRename = fs.renameSync;
  const originalWrite = fs.writeFileSync;
  let diskFull = false;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    fs.rmSync(filePath);
    writeForeignLock(filePath);
    diskFull = true;
    return originalRename(src, dest);
  });
  t.mock.method(fs, 'writeFileSync', (...args) => {
    if (diskFull) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    return originalWrite(...args);
  });
}

test('acquireRunLock puts a fresh lock back without writing when the disk is full', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });
  raceFreshLockThenFillDisk(t, filePath);

  // This caller cannot take a lock on a full disk either, but the live
  // holder's lock must survive its attempt
  assert.throws(() => acquireRunLock(), /no space left/);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.ppid, 'fresh lock is put back');
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
});

test('acquireRunLock puts a fresh lock back on a filesystem without hard links', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
  });
  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    fs.rmSync(filePath);
    writeForeignLock(filePath);
    return originalRename(src, dest);
  });

  const result = acquireRunLock();
  assert.equal(result.acquired, false);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.ppid, 'fresh lock is put back');
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
});

test('acquireRunLock surfaces a failure to put a fresh lock back', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });
  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    fs.rmSync(filePath);
    writeForeignLock(filePath);
    const result = originalRename(src, dest);
    // Only the restore links; the first acquire attempt already ran
    t.mock.method(fs, 'linkSync', () => {
      throw Object.assign(new Error('disk gone'), { code: 'EIO' });
    });
    return result;
  });

  assert.throws(() => acquireRunLock(), /disk gone/);
});

test('acquireRunLock surfaces a failure to move a stale lock aside and keeps it', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });

  assert.throws(() => acquireRunLock(), /permission denied/);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, 2 ** 30);
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
});

test('acquireRunLock takes the lock when a stale one was already reclaimed by someone else', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });

  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    fs.rmSync(filePath);
    return originalRename(src, dest);
  });

  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pid, process.pid);
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
  result.release();
});

test('acquireRunLock leaves no moved-aside file after reclaiming a stale lock', (t) => {
  const filePath = useTmpLockFile(t);
  writeForeignLock(filePath, { pid: 2 ** 30 });

  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  assert.deepEqual(lockDirEntries(filePath), ['run.lock']);
  result.release();
});

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withLockEnv(t, value) {
  const previous = process.env.SDG_RUN_LOCK_FILE;
  if (value === undefined) delete process.env.SDG_RUN_LOCK_FILE;
  else process.env.SDG_RUN_LOCK_FILE = value;
  t.after(() => {
    if (previous === undefined) delete process.env.SDG_RUN_LOCK_FILE;
    else process.env.SDG_RUN_LOCK_FILE = previous;
  });
}

test('lockFilePath defaults to data/run.lock under the project root', (t) => {
  withLockEnv(t, undefined);
  assert.equal(lockFilePath(), path.join(PROJECT_ROOT, 'data', 'run.lock'));
});

test('lockFilePath keeps the default for a blank or whitespace-only override', (t) => {
  for (const value of ['', '   ', '\t']) {
    withLockEnv(t, value);
    assert.equal(lockFilePath(), path.join(PROJECT_ROOT, 'data', 'run.lock'), JSON.stringify(value));
  }
});

test('lockFilePath anchors a relative override to the project root, not the working directory', (t) => {
  const cwd = process.cwd();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-lock-cwd-'));
  process.chdir(elsewhere);
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  withLockEnv(t, '  var/run.lock  ');
  assert.equal(lockFilePath(), path.join(PROJECT_ROOT, 'var', 'run.lock'));
});

test('lockFilePath keeps an absolute override as given', (t) => {
  const absolute = path.join(os.tmpdir(), 'sdg-abs', 'run.lock');
  withLockEnv(t, absolute);
  assert.equal(lockFilePath(), absolute);
});

test('callers in different working directories share one lock for a relative override', (t) => {
  // data/ is gitignored, so a fresh checkout may not have it yet
  fs.mkdirSync(path.join(PROJECT_ROOT, 'data'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(PROJECT_ROOT, 'data', '.sdg-lock-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withLockEnv(t, path.relative(PROJECT_ROOT, path.join(dir, 'run.lock')));

  const cwd = process.cwd();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-lock-cwd-'));
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  const first = acquireRunLock();
  assert.equal(first.acquired, true);
  assert.ok(fs.existsSync(path.join(dir, 'run.lock')));

  process.chdir(elsewhere);
  const second = acquireRunLock();
  assert.equal(second.acquired, false, 'a run from another directory sees the same lock');
  assert.equal(second.holder.pid, process.pid);

  first.release();
  assert.equal(fs.existsSync(path.join(dir, 'run.lock')), false);
});

// The refresh timer cannot fire while the event loop is blocked, so a locked
// run that waits on a synchronous child process would lose its lock after the
// stale window, as before refreshes existed
test('src never blocks the event loop on a synchronous child process', () => {
  const srcDir = path.join(path.dirname(new URL(import.meta.url).pathname), '../src');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') && /\b(spawnSync|execSync|execFileSync)\s*\(/.test(fs.readFileSync(full, 'utf8'))) {
        offenders.push(path.relative(srcDir, full));
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, []);
});

function captureWarnings(t) {
  const warnings = [];
  const original = logger.warn;
  logger.warn = (message, meta) => warnings.push({ message, meta });
  t.after(() => { logger.warn = original; });
  return warnings;
}

test('staleMs reads whole milliseconds and ignores surrounding whitespace', (t) => {
  const warnings = captureWarnings(t);
  t.after(() => { delete process.env.SDG_RUN_LOCK_STALE_MS; });

  delete process.env.SDG_RUN_LOCK_STALE_MS;
  assert.equal(staleMs(), 2 * 60 * 60 * 1000);
  for (const [value, expected] of [['', 7200000], ['   ', 7200000], ['1000', 1000], [' 14400000\n', 14400000]]) {
    process.env.SDG_RUN_LOCK_STALE_MS = value;
    assert.equal(staleMs(), expected, JSON.stringify(value));
  }
  assert.deepEqual(warnings, []);
});

test('staleMs keeps the default for an invalid value and warns once per value', (t) => {
  const warnings = captureWarnings(t);
  t.after(() => { delete process.env.SDG_RUN_LOCK_STALE_MS; });

  // Each was previously either read loosely (1.5ms, 16ms, 1000ms) or silently
  // replaced by the default
  const invalid = ['4h', '1.5', '0x10', '1e3', '-5', '0', '99999999999999999999'];
  for (const value of invalid) {
    process.env.SDG_RUN_LOCK_STALE_MS = value;
    assert.equal(staleMs(), 7200000, value);
    assert.equal(staleMs(), 7200000, value);
  }
  assert.deepEqual(warnings.map(w => w.meta.value), invalid);
  assert.ok(warnings.every(w => /SDG_RUN_LOCK_STALE_MS/.test(w.message)));
});

test('acquireRunLock reports an invalid SDG_RUN_LOCK_STALE_MS without contention and holds a live lock for 2 hours', (t) => {
  const filePath = useTmpLockFile(t);
  const warnings = captureWarnings(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '3h';

  const own = acquireRunLock();
  assert.equal(own.acquired, true);
  own.release();
  assert.deepEqual(warnings.map(w => w.meta.value), ['3h']);

  // One hour old: within the default, so a live holder keeps it
  writeForeignLock(filePath, { startedAt: Date.now() - 60 * 60 * 1000 });
  assert.equal(acquireRunLock().acquired, false);
  // Past the default: reclaimed
  writeForeignLock(filePath, { startedAt: Date.now() - 3 * 60 * 60 * 1000 });
  const result = acquireRunLock();
  assert.equal(result.acquired, true);
  result.release();
});

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('resolveLockPath anchors a relative override to the project root, not the working directory', () => {
  const fallback = path.join(projectRoot, 'data', 'run.lock');
  assert.equal(resolveLockPath('tmp/run.lock', fallback), path.join(projectRoot, 'tmp', 'run.lock'));
  assert.equal(resolveLockPath('  tmp/run.lock\n', fallback), path.join(projectRoot, 'tmp', 'run.lock'));
  assert.equal(resolveLockPath('/var/lib/sdg/run.lock', fallback), '/var/lib/sdg/run.lock');
  assert.equal(resolveLockPath(undefined, fallback), fallback);
  assert.equal(resolveLockPath('', fallback), fallback);
  assert.equal(resolveLockPath('   ', fallback), fallback);
});

test('a relative SDG_RUN_LOCK_FILE excludes processes started from different directories', async (t) => {
  const relative = `data/test-relative-${process.pid}-${Date.now()}.lock`;
  const absolute = path.join(projectRoot, relative);
  process.env.SDG_RUN_LOCK_FILE = relative;
  t.after(() => {
    delete process.env.SDG_RUN_LOCK_FILE;
    fs.rmSync(absolute, { force: true });
  });

  const lock = acquireRunLock();
  assert.equal(lock.acquired, true);
  assert.ok(fs.existsSync(absolute), 'lock is created under the project root');
  try {
    // A second process with another working directory must see the same lock
    const script = `import { acquireRunLock } from ${JSON.stringify(path.join(projectRoot, 'src/utils/run-lock.js'))};
      const r = acquireRunLock(); console.log(JSON.stringify({ acquired: r.acquired, pid: r.holder?.pid }));
      if (r.acquired) r.release();`;
    const { stdout } = await execFileP(process.execPath, ['--input-type=module', '-e', script], {
      cwd: os.tmpdir(),
      env: { ...process.env, SDG_RUN_LOCK_FILE: relative }
    });
    assert.deepEqual(JSON.parse(stdout), { acquired: false, pid: process.pid });
  } finally {
    lock.release();
  }
});

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('a held lock keeps refreshing its start time so a long run is not reclaimed', async (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '200';

  const lock = acquireRunLock({ now: Date.now() - 10 * 60 * 1000 });
  assert.equal(lock.acquired, true);
  t.after(() => lock.release());

  // Several refresh intervals (a quarter of the stale age) pass while it is held
  await wait(400);
  const holder = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(holder.pid, process.pid);
  // Another process measures the age from the last refresh: it stays fresh
  assert.ok(Date.now() - holder.refreshedAt < 200, `lock age ${Date.now() - holder.refreshedAt}ms`);

  // Still held against a second acquire, and released by the original handle
  assert.equal(acquireRunLock().acquired, false);
  lock.release();
  assert.equal(fs.existsSync(filePath), false);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), []);
});

test('a released lock stops refreshing and never recreates the lock file', async (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '100';

  const lock = acquireRunLock();
  lock.release();
  await wait(150);
  assert.equal(fs.existsSync(filePath), false);

  // A lock taken by another process afterwards is left as written
  writeForeignLock(filePath, { startedAt: 12345 });
  await wait(150);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { pid: process.ppid, startedAt: 12345 });
});

test('a held lock replaced by another process is not overwritten by the refresh', async (t) => {
  const filePath = useTmpLockFile(t);
  process.env.SDG_RUN_LOCK_STALE_MS = '100';

  const lock = acquireRunLock();
  // Reclaimed by someone else (e.g. after this process was suspended past the limit)
  fs.writeFileSync(filePath, JSON.stringify({ pid: process.ppid, startedAt: 12345 }));
  await wait(150);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { pid: process.ppid, startedAt: 12345 });

  // Releasing the old handle leaves the other process's lock in place
  lock.release();
  assert.equal(fs.existsSync(filePath), true);
});
