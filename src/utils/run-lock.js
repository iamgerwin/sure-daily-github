import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { clampTimerMs } from './process.js';
import logger from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Anchored to the project root so the service and a manual `cli.js run` share it
const DEFAULT_LOCK_FILE = path.join(__dirname, '../../data/run.lock');
// Fallback for PID reuse: a lock older than this is reclaimed even if its PID is
// alive. A live holder refreshes its start time (see startRefresh), so only a
// lock nobody refreshes, one left behind under a reused PID, gets this old.
const DEFAULT_STALE_MS = 2 * 60 * 60 * 1000;

const PROJECT_ROOT = path.join(__dirname, '../..');

// A lock only excludes processes that agree on its path. A relative override
// would resolve against each process's working directory, so the service (run
// from its WorkingDirectory) and a manual `cli.js run` started elsewhere would
// take different locks and race on the state files. Relative values are
// anchored to the project root like the default; surrounding whitespace (a
// systemd Environment= line) is ignored, and a blank value keeps the default.
export function resolveLockPath(value, defaultPath) {
  const text = String(value ?? '').trim();
  if (!text) return defaultPath;
  return path.resolve(PROJECT_ROOT, text);
}

export function lockFilePath() {
  return resolveLockPath(process.env.SDG_RUN_LOCK_FILE, DEFAULT_LOCK_FILE);
}

// Whole milliseconds only, ignoring surrounding whitespace (a systemd
// Environment= or env-file line), as GITHUB_REQUEST_RETRIES is read. Number()
// also accepts "0x10", "1e-3" or "0.5": each a stale age of a few milliseconds
// or less, so any second run would reclaim a live holder's lock and race it on
// the state files the lock protects. Anything else keeps the 2 hour default.
// When read from SDG_RUN_LOCK_STALE_MS (no argument), a non-blank invalid value
// is reported once (again only after the setting changes), so a typo meant to
// lengthen the limit for a long run is not silently left at 2 hours, and the
// lock refresh re-reading it does not repeat the warning.
let warnedStaleValue;

export function staleMs(...args) {
  const fromEnv = args.length === 0;
  const raw = fromEnv ? process.env.SDG_RUN_LOCK_STALE_MS : args[0];
  const text = String(raw ?? '').trim();
  const ms = Number(text);
  const valid = /^[0-9]+$/.test(text) && Number.isSafeInteger(ms) && ms > 0;
  if (fromEnv && (valid || text === '')) warnedStaleValue = undefined;
  if (valid) return ms;
  if (fromEnv && text !== '' && warnedStaleValue !== raw) {
    warnedStaleValue = raw;
    logger.warn('Ignoring SDG_RUN_LOCK_STALE_MS (expected a positive whole number of milliseconds); using the 2-hour default', { value: raw });
  }
  return DEFAULT_STALE_MS;
}

// Contents of each lock this process currently holds, by path. A lock naming
// our own PID that is not in here was written by an earlier process that got
// the same PID: in a container the service is PID 1 on every start, so after a
// crash or a killed stop its lock would otherwise look held by a live process
// until the age limit, skipping every run in between.
const heldLocks = new Map();

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user
    return error.code === 'EPERM';
  }
}

function readRaw(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return null;
  }
}

function parseLock(raw) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

// The age fallback covers a reused PID, so it must not depend on startedAt
// being sane: a missing or non-numeric value has no age (stale), and a value
// further ahead than the limit (the clock was stepped back, e.g. a reboot
// before NTP sync) is measured as distance, otherwise the lock would block
// every run until the clock caught up with it. A pid of 0 or below names no
// single process: kill(0) and kill(-n) signal a process group (or every
// process), so a corrupt lock holding one would look alive until the age limit.
function isStale(holder, raw, filePath, now, limitMs) {
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return true;
  if (holder.pid === process.pid) return heldLocks.get(filePath) !== raw;
  if (!isProcessAlive(holder.pid)) return true;
  if (!Number.isFinite(holder.startedAt)) return true;
  return Math.abs(now - holder.startedAt) > limitMs;
}

// Filesystems without hard links; fall back to a plain exclusive create there
const NO_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

// Publishes the lock fully written: the contents go to a private temp file that
// is then hard-linked into place, which fails with EEXIST if the lock exists.
// A plain open('wx') + write leaves an empty lock visible for a moment, and a
// concurrent caller would read it as unparseable, treat it as stale and take it.
function createLockFile(filePath, contents) {
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, contents, { flag: 'wx' });
  try {
    fs.linkSync(tmpFile, filePath);
  } catch (error) {
    if (!NO_LINK_CODES.has(error.code)) throw error;
    fs.writeFileSync(filePath, contents, { flag: 'wx' });
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

// Two callers can judge the same lock stale; if the slower one simply deleted
// the lock path it would delete the lock the faster one had just created, and
// both would run. Renaming is atomic, so exactly one caller moves the lock aside,
// and a caller that moved a lock other than the stale one it read (a fresh lock
// taken meanwhile) puts it back before giving up.
// The fresh lock is put back by hard-linking the moved file, which writes no
// data: rewriting it through a new temp file fails on a full disk or quota,
// and the moved copy is then deleted, so the live holder would lose its lock
// and the next caller would run alongside it. Like createLockFile, the link
// fails with EEXIST if a lock was taken meanwhile; a filesystem without hard
// links falls back to rewriting the contents.
function restoreLock(moved, filePath, raw) {
  try {
    fs.linkSync(moved, filePath);
  } catch (error) {
    if (!NO_LINK_CODES.has(error.code)) throw error;
    createLockFile(filePath, raw);
  }
}

function reclaimStaleLock(filePath, staleRaw) {
  const moved = `${filePath}.${process.pid}.${Date.now()}.stale`;
  try {
    fs.renameSync(filePath, moved);
  } catch (error) {
    // Already reclaimed by someone else
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const raw = readRaw(moved);
    if (raw !== null && raw !== staleRaw) {
      try {
        restoreLock(moved, filePath, raw);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  } finally {
    fs.rmSync(moved, { force: true });
  }
}

// Acquires an exclusive cross-process lock so concurrent executions (e.g. the
// scheduler service plus a manual `run`) cannot race on the state files.
// Returns { acquired: true, release } or { acquired: false, holder }.
// `filePath` selects a separate lock (pr-maint ticks must not wait on `run`).
export function acquireRunLock({ now = Date.now(), filePath = lockFilePath() } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Read up front, not only when a live holder is found, so an invalid value
  // is reported on the first run rather than the first contended one
  const limitMs = staleMs();

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // PID and timestamp can repeat when a lock is released and reacquired
      // within one millisecond. Give each acquisition its own identity so an
      // earlier release handle cannot remove the new owner's lock.
      const contents = JSON.stringify({ pid: process.pid, startedAt: now, token: randomUUID() });
      createLockFile(filePath, contents);
      heldLocks.set(filePath, contents);
      const held = { contents };
      const stopRefresh = startRefresh(filePath, held);
      return {
        acquired: true,
        release: () => {
          stopRefresh();
          releaseRunLock(filePath, held.contents);
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    const raw = readRaw(filePath);
    const holder = parseLock(raw);
    if (attempt > 0 || !isStale(holder, raw, filePath, now, limitMs)) {
      return { acquired: false, holder };
    }
    reclaimStaleLock(filePath, raw);
  }
}

// A run that outlasts the stale age (a babysit scan of several PRs, a long
// test gate) would otherwise have its live lock reclaimed by the next tick or
// a manual run, and both would update the state files at once. While held,
// the lock's start time is rewritten every quarter of the stale age, so its
// age never reaches the limit. Only a lock still holding this acquisition's
// contents is refreshed; one that was released or reclaimed stops the timer.
// The timer is unref'd so it never keeps the process alive.
function startRefresh(filePath, held) {
  const timer = setInterval(() => {
    const next = refreshLock(filePath, held.contents);
    if (next === null) {
      clearInterval(timer);
      return;
    }
    if (heldLocks.get(filePath) === held.contents) heldLocks.set(filePath, next);
    held.contents = next;
  }, clampTimerMs(Math.max(10, Math.floor(staleMs() / 4))));
  timer.unref();
  return () => clearInterval(timer);
}

// Replaces the lock with a fresh start time through a temp file and rename, so
// a reader never sees it partly written. Returns the new contents, the current
// ones when the rewrite failed (a full disk; the next tick tries again), or
// null when the lock is no longer ours. Never throws: it runs from a timer,
// where an exception would crash the process.
function refreshLock(filePath, current) {
  if (readRaw(filePath) !== current) return null;
  // Keep this acquisition's token so the lock still identifies it
  const token = parseLock(current)?.token ?? randomUUID();
  const next = JSON.stringify({ pid: process.pid, startedAt: Date.now(), token });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.refresh.tmp`;
  try {
    fs.writeFileSync(tmpFile, next, { flag: 'wx' });
    fs.renameSync(tmpFile, filePath);
    return next;
  } catch (_) {
    try { fs.rmSync(tmpFile, { force: true }); } catch (_) {}
    return current;
  }
}

function releaseRunLock(filePath, contents) {
  if (heldLocks.get(filePath) === contents) heldLocks.delete(filePath);
  // Only remove the lock if it is still this acquisition's (it may have been
  // reclaimed as stale, or released and taken again by this same process)
  if (readRaw(filePath) === contents) {
    fs.rmSync(filePath, { force: true });
  }
}
