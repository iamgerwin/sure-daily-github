import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { backupFileSync } from './backup-file.js';

const PROJECT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');

// The ledger path from an environment override, or `defaultFile` (relative to
// the project root) when it is unset. A relative override is anchored to the
// project root like the default, not the working directory: otherwise the
// scheduler service and a manual run started elsewhere keep two ledgers, and
// the second repeats the writes, replies and fix attempts the first recorded.
// Surrounding whitespace (a systemd Environment= line) is ignored, and a blank
// value keeps the default.
export function ledgerFilePath(envName, defaultFile) {
  const text = String(process.env[envName] ?? '').trim();
  return path.resolve(PROJECT_ROOT, text || defaultFile);
}

// Contents already copied to .bak, per file, so the repeated loads of one run
// (scan, start, finish) report and copy the same broken file only once
const backedUp = new Map();

// Reads a JSON-object ledger. Returns the parsed object, or null when the file
// is missing or unreadable. An unreadable ledger is replaced by the next save,
// which would silently drop every cooldown, budget and breaker it held, so the
// original is first copied to `<file>.bak` and reported, as state.js and the
// babysitter ledger do. A leading UTF-8 byte order mark (left by an editor that
// saved a hand edit) is skipped: JSON.parse rejects it, and treating the file
// as unreadable would reset every round budget and breaker it holds.
export function readLedgerObject(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') backupUnreadable(filePath, null, label, error.message);
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch (error) {
    backupUnreadable(filePath, raw, label, error.message);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    backupUnreadable(filePath, raw, label, 'not a JSON object');
    return null;
  }
  backedUp.delete(filePath);
  return parsed;
}

function backupUnreadable(filePath, raw, label, reason) {
  if (backedUp.has(filePath) && backedUp.get(filePath) === raw) return;
  backedUp.set(filePath, raw);
  // A file that cannot be read (permissions) cannot be copied either; saying it
  // was kept would hide that the next save replaces the only copy. An earlier
  // incident's different .bak is kept (see backup-file.js).
  let kept;
  try {
    kept = `the original is kept at ${backupFileSync(filePath)}`;
  } catch (error) {
    kept = `the original could not be copied to ${filePath}.bak (${error.message}) and the next save replaces it`;
  }
  console.error(`Error loading ${label} (${reason}), starting fresh; ${kept}`);
}
