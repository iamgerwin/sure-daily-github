import fs from 'fs';
import path from 'path';
import { readLedgerObject, ledgerFilePath } from './ledger-file.js';
import { syncFileSync, syncParentDirSync } from './durable-file.js';

// SDG_CONFLICT_FIXER_STATE_FILE, a relative value anchored to the project root
export const fixerLedgerFilePath = () => ledgerFilePath('SDG_CONFLICT_FIXER_STATE_FILE', 'data/conflict-fixer-state.json');

const FINISHED_STATUSES = new Set(['fixed', 'needs-manual-review', 'failed']);

// Fixer outcomes that count as an attempt on this head SHA; anything else
// (stale status, moved head, dry run) leaves no entry behind
const LEDGER_STATUS = {
  fixed: 'fixed',
  'needs-manual-review': 'needs-manual-review',
  error: 'failed'
};

// Lowercased like the babysit and pr-maint ledgers: GitHub names are
// case-insensitive, so a config spelling change must not lose the cooldown
export function ledgerKey(owner, repo, number) {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

// Folds entries written under a mixed-case key (before keys were lowercased)
// into the lowercase key; when two spellings collide the latest attempt wins
function normalizeKeys(entries) {
  const normalized = {};
  for (const [key, entry] of Object.entries(entries)) {
    const lower = key.toLowerCase();
    const existing = normalized[lower];
    if (!existing || (entry?.startedAt ?? 0) > (existing?.startedAt ?? 0)) {
      normalized[lower] = entry;
    }
  }
  return normalized;
}

// Whether `at` lies within `windowMs` of `now`, measured as a distance as the
// run lock and the pr-maint write budget do: after the clock is stepped back (a
// reboot before NTP sync), an attempt stamped ahead of now would otherwise count
// as fresh until the clock caught up with it, keeping that PR skipped on its
// head SHA, and its entry unpruned, for the whole step on top of the configured
// window. Non-numeric stamps are never within.
function withinWindow(now, at, windowMs) {
  return Number.isFinite(at) && Math.abs(now - at) < windowMs;
}

// An entry stops blocking once its in-progress TTL or finished cooldown has
// passed (and an interrupted one never blocks), so past the longer of the two
// windows it only takes space; a malformed entry never blocks either
function pruneExpired(entries, now, { attemptTtlMs, retryCooldownMs }) {
  const maxAgeMs = Math.max(attemptTtlMs, retryCooldownMs);
  if (!Number.isFinite(maxAgeMs)) return;
  for (const [key, entry] of Object.entries(entries)) {
    const at = entry && typeof entry === 'object' ? (entry.finishedAt ?? entry.startedAt) : null;
    if (!withinWindow(now, at, maxAgeMs)) delete entries[key];
  }
}

// Records per-PR fix attempts keyed by head SHA so overlapping or repeated
// runs do not clone and test the same commit again
export class FixerLedger {
  constructor({ filePath } = {}) {
    this.filePath = filePath || fixerLedgerFilePath();
  }

  load() {
    const parsed = readLedgerObject(this.filePath, 'conflict-fixer ledger');
    return parsed ? normalizeKeys(parsed) : {};
  }

  // Temp file + rename so a crash mid-write never leaves a truncated ledger.
  // A failed write or rename removes the temp file before rethrowing, so
  // repeated failures do not leave one orphaned file per process in data/.
  save(entries) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpFile = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(entries, null, 2));
      // Flushed before and after the rename, so a power loss cannot leave an
      // empty ledger that resets every recorded attempt and budget (see durable-file.js)
      syncFileSync(tmpFile);
      fs.renameSync(tmpFile, this.filePath);
      syncParentDirSync(this.filePath);
    } catch (error) {
      try { fs.rmSync(tmpFile, { force: true }); } catch (_) {}
      throw error;
    }
  }

  update(mutate) {
    const entries = this.load();
    mutate(entries);
    this.save(entries);
  }

  // Returns a skip reason, or null when the PR is eligible
  skipReason(key, headSha, { now = Date.now(), attemptTtlMs, retryCooldownMs }) {
    const entry = this.load()[key];
    if (!entry || entry.headSha !== headSha) return null;
    if (entry.status === 'in-progress' && withinWindow(now, entry.startedAt, attemptTtlMs)) {
      return 'already-in-progress';
    }
    if (FINISHED_STATUSES.has(entry.status) && withinWindow(now, entry.finishedAt, retryCooldownMs)) {
      return 'already-attempted';
    }
    return null;
  }

  // Starting an attempt also drops entries that can no longer cause a skip, so
  // the ledger holds recent attempts instead of every PR ever attempted.
  // `windows` is the same { attemptTtlMs, retryCooldownMs } given to skipReason;
  // without it nothing is pruned.
  start(key, headSha, now = Date.now(), windows = null) {
    this.update(entries => {
      if (windows) pruneExpired(entries, now, windows);
      entries[key] = { headSha, status: 'in-progress', startedAt: now, finishedAt: null };
    });
  }

  finish(key, fixerStatus, now = Date.now()) {
    this.update(entries => {
      const status = LEDGER_STATUS[fixerStatus];
      if (!status) {
        delete entries[key];
      } else if (entries[key]) {
        entries[key] = { ...entries[key], status, finishedAt: now };
      }
    });
  }

  markInterrupted(keys, now = Date.now()) {
    this.update(entries => {
      for (const key of keys) {
        if (entries[key]?.status === 'in-progress') {
          entries[key] = { ...entries[key], status: 'interrupted', finishedAt: now };
        }
      }
    });
  }
}
