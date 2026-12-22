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
// alive. A live holder refreshes it (see refreshLock), so only a lock nobody
// refreshes, one left behind under a reused PID, gets this old.
const DEFAULT_STALE_MS = 2 * 60 * 60 * 1000;
// A held lock is refreshed this often (at most), well inside the stale window
const MAX_REFRESH_MS = 10 * 60 * 1000;
const MIN_REFRESH_MS = 10;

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

function lockFilePath() {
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

function parseStaleMs(raw) {
  const text = String(raw ?? '').trim();
  const ms = Number(text);
  return { text, ms, valid: /^[0-9]+$/.test(text) && Number.isSafeInteger(ms) && ms > 0 };
}

export function staleMs(...args) {
  const fromEnv = args.length === 0;
  const raw = fromEnv ? process.env.SDG_RUN_LOCK_STALE_MS : args[0];
  const { text, ms, valid } = parseStaleMs(raw);
  if (fromEnv && (valid || text === '')) warnedStaleValue = undefined;
  if (valid) return ms;
  if (fromEnv && text !== '' && warnedStaleValue !== raw) {
    warnedStaleValue = raw;
    logger.warn('Ignoring SDG_RUN_LOCK_STALE_MS (expected a positive whole number of milliseconds); using the 2-hour default', { value: raw });
  }
  return DEFAULT_STALE_MS;
}

// The raw SDG_RUN_LOCK_STALE_MS when it is set but not a positive whole number
// of milliseconds (`4h`, `-1`, `0`, `1e7`), else null. Such a value falls back
// to the 2-hour default (staleMs warns about it once), so a run raised past 2
// hours on purpose (long test suites) can have its lock reclaimed by a
// concurrent run that then races it.
export function invalidRunLockStaleMs(raw = process.env.SDG_RUN_LOCK_STALE_MS) {
  const { text, valid } = parseStaleMs(raw);
  return text === '' || valid ? null : raw;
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

// How often a held lock rewrites its refreshedAt: a quarter of the stale
// window, so a live holder is never judged stale by its age
function refreshIntervalMs() {
  return clampTimerMs(Math.max(MIN_REFRESH_MS, Math.min(Math.floor(staleMs() / 4), MAX_REFRESH_MS)));
}

// The age fallback covers a reused PID, so it must not depend on startedAt
// being sane: a missing or non-numeric value has no age (stale), and a value
// further ahead than the limit (the clock was stepped back, e.g. a reboot
// before NTP sync) is measured as distance, otherwise the lock would block
// every run until the clock caught up with it. A pid of 0 or below names no
// single process: kill(0) and kill(-n) signal a process group (or every
// process), so a corrupt lock holding one would look alive until the age limit.
// A live holder keeps refreshedAt current, so its age is measured from the last
// refresh: a babysit or fix-conflicts run longer than the window keeps its
// lock, while a lock whose PID was reused by an unrelated process stops being
// refreshed and ages out.
function isStale(holder, raw, filePath, now, limitMs) {
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return true;
  if (holder.pid === process.pid) return heldLocks.get(filePath) !== raw;
  if (!isProcessAlive(holder.pid)) return true;
  if (!Number.isFinite(holder.startedAt)) return true;
  const lastSeen = Number.isFinite(holder.refreshedAt) ? holder.refreshedAt : holder.startedAt;
  return Math.abs(now - lastSeen) > limitMs;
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

// Rewrites refreshedAt on a lock this process still holds. Checking the file
// and then overwriting it would race a reclaim in between (the overwrite could
// replace a lock another process just took, leaving two holders), so like
// reclaimStaleLock it moves the lock aside atomically, checks that what it
// moved is still ours, and publishes the refreshed lock with an exclusive
// create: if anyone took the path meanwhile, theirs wins and ours is lost.
// A lock that is not ours is put back untouched. Never throws: it runs from a
// timer, and a failed refresh only shortens the lock's life.
// Returns 'refreshed', 'lost' (the lock is gone or someone else's) or 'failed'
// (a filesystem error left our lock as it was).
function refreshLock(filePath, held, now = Date.now()) {
  const moved = `${filePath}.${process.pid}.${Date.now()}.refresh`;
  try {
    fs.renameSync(filePath, moved);
  } catch (error) {
    return error.code === 'ENOENT' ? 'lost' : 'failed';
  }
  // Puts the moved file back unchanged, unless the path was taken meanwhile
  const putBack = () => {
    try {
      fs.linkSync(moved, filePath);
    } catch (error) {
      if (NO_LINK_CODES.has(error.code) && !fs.existsSync(filePath)) fs.renameSync(moved, filePath);
    }
  };
  try {
    const raw = readRaw(moved);
    if (raw === null) {
      // Unreadable (e.g. EACCES): we cannot tell whose it is, so keep it
      putBack();
      return 'failed';
    }
    if (raw !== held.raw) {
      putBack();
      return 'lost';
    }
    // Keep this acquisition's token so the lock still identifies it
    const contents = JSON.stringify({ pid: process.pid, startedAt: held.startedAt, token: held.token, refreshedAt: now });
    try {
      createLockFile(filePath, contents);
    } catch (error) {
      if (error.code === 'EEXIST') return 'lost';
      // Could not publish the refresh: restore the lock as it was
      putBack();
      return readRaw(filePath) === raw ? 'failed' : 'lost';
    }
    if (heldLocks.get(filePath) === held.raw) heldLocks.set(filePath, contents);
    held.raw = contents;
    return 'refreshed';
  } catch (_) {
    return 'failed';
  } finally {
    try { fs.rmSync(moved, { force: true }); } catch (_) {}
  }
}

// Acquires an exclusive cross-process lock so concurrent executions (e.g. the
// scheduler service plus a manual `run`) cannot race on the state files.
// Returns { acquired: true, release, refresh, lost } or { acquired: false, holder }.
// `lost` turns true (with a warning, and refreshing stops) once a refresh finds
// the lock removed or taken over, so a caller can decide whether to stop.
// While held, the lock is refreshed every `refreshMs` so a run longer than
// SDG_RUN_LOCK_STALE_MS is not mistaken for a reused PID; release stops it.
// `filePath` selects a separate lock (pr-maint ticks must not wait on `run`).
export function acquireRunLock({ now = Date.now(), filePath = lockFilePath(), refreshMs = refreshIntervalMs() } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Read up front, not only when a live holder is found, so an invalid value
  // is reported on the first run rather than the first contended one
  const limitMs = staleMs();

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // PID and timestamp can repeat when a lock is released and reacquired
      // within one millisecond. Give each acquisition its own identity so an
      // earlier release handle cannot remove the new owner's lock.
      const token = randomUUID();
      const raw = JSON.stringify({ pid: process.pid, startedAt: now, token });
      createLockFile(filePath, raw);
      heldLocks.set(filePath, raw);
      const held = { raw, startedAt: now, token, lost: false };
      let timer = null;
      const refresh = (at) => {
        if (held.lost) return false;
        const outcome = refreshLock(filePath, held, at);
        if (outcome === 'lost') {
          // Another run may now be working on the state files: stop refreshing
          // and say so, since nothing else would surface it
          held.lost = true;
          clearInterval(timer);
          logger.warn('Run lock was removed or taken over while held; this run no longer holds it', { lockFile: filePath, pid: process.pid });
        } else if (outcome === 'failed') {
          logger.warn('Could not refresh the run lock; it ages out if this keeps failing', { lockFile: filePath });
        }
        return outcome === 'refreshed';
      };
      // Unref'd: a held lock must not keep a finished process alive.
      // The timer only fires while the event loop is free, so every long wait
      // in a locked run (installs, test suites, git, gh) must stay async: a
      // spawnSync/execSync would block refreshes until the lock aged out.
      // test/run-lock.test.js fails if src/ starts using those; code that must
      // block for long should call lock.refresh() around the wait instead.
      timer = setInterval(() => refresh(), refreshMs);
      timer.unref();
      return {
        acquired: true,
        refresh,
        // True once a refresh found the lock gone or someone else's
        get lost() { return held.lost; },
        release: () => {
          clearInterval(timer);
          releaseRunLock(filePath, held.raw);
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

function releaseRunLock(filePath, contents) {
  if (heldLocks.get(filePath) === contents) heldLocks.delete(filePath);
  // Only remove the lock if it is still this acquisition's (it may have been
  // reclaimed as stale, or released and taken again by this same process)
  if (readRaw(filePath) === contents) {
    fs.rmSync(filePath, { force: true });
  }
}
