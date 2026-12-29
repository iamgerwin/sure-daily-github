import fs from 'fs';
import path from 'path';

// Copies an unreadable state or ledger file aside before the next save
// replaces it, and returns the backup's path. Throws when the copy fails, so
// the caller never names a backup that does not exist.
//
// The backup is `<file>.bak`, unless that already holds an earlier incident's
// different bytes: copying over it would destroy the only copy of the counters,
// budgets or breakers that incident lost. A new incident then gets its own
// `<file>.bak-<ms>` instead. A load of the same unchanged file (the next
// `status` or dry run, which never save) reuses the backup that already holds
// those bytes rather than adding another copy.
export function backupFileSync(filePath, { now = Date.now } = {}) {
  const primary = `${filePath}.bak`;
  let raw = null;
  try {
    raw = fs.readFileSync(filePath);
  } catch (_) {
    // Unreadable: the copy below fails the same way and reports why
  }

  if (raw !== null) {
    const existing = existingBackups(filePath).find(candidate => sameBytes(candidate, raw));
    if (existing) return existing;
  }

  // Only a regular file at .bak is an earlier backup worth keeping; anything
  // else there (a directory) makes the copy fail and is reported as such
  const target = isRegularFile(primary) ? `${filePath}.bak-${now()}` : primary;
  fs.copyFileSync(filePath, target);
  return target;
}

// `<file>.bak` first, then `<file>.bak-<ms>` copies, oldest first
function existingBackups(filePath) {
  const base = path.basename(filePath);
  let names = [];
  try {
    names = fs.readdirSync(path.dirname(filePath));
  } catch (_) {
    return [];
  }
  const stamped = names
    .filter(name => name.startsWith(`${base}.bak-`) && /^\d+$/.test(name.slice(base.length + 5)))
    .sort((a, b) => Number(a.slice(base.length + 5)) - Number(b.slice(base.length + 5)));
  return [`${base}.bak`, ...stamped]
    .map(name => path.join(path.dirname(filePath), name))
    .filter(isRegularFile);
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function sameBytes(filePath, raw) {
  try {
    return fs.readFileSync(filePath).equals(raw);
  } catch (_) {
    return false;
  }
}
