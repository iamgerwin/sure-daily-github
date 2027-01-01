import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
// The default instance below reads SDG_STATE_FILE on import, before the config loader runs
import '../config/env.js';
import { syncFileSync, syncParentDirSync } from './durable-file.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.join(__dirname, '../..');
const DEFAULT_STATE_FILE = path.join(PROJECT_ROOT, 'data/state.json');

// A relative override is anchored to the project root like the default:
// resolved against the working directory, the scheduler service and a manual
// `cli.js run` started elsewhere would read two different state files, and the
// second would repeat every commit and issue the first already counted today.
// Surrounding whitespace (a systemd Environment= line) is ignored, and a blank
// value keeps the default.
export function stateFilePath() {
  const text = String(process.env.SDG_STATE_FILE ?? '').trim();
  return text ? path.resolve(PROJECT_ROOT, text) : DEFAULT_STATE_FILE;
}

// A leading UTF-8 byte order mark, which JSON.parse does not accept
export const stripBom = (text) => (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;

// Year, month, day and hour of `now` in `timezone`. hourCycle h23 pins
// midnight to "00": `hour12: false` may resolve to h24 and render it as "24",
// which would key the first hour of a day apart from what template-date.js
// (already h23) and every other runtime produce.
function zonedHourParts(timezone, now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

export class StateManager {
  constructor(options = {}) {
    this.filePath = options.filePath || stateFilePath();
    this.state = this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const data = fs.readFileSync(this.filePath, 'utf8');
        // An editor that saves UTF-8 with a byte order mark (Notepad, some
        // Windows tools) leaves valid JSON that JSON.parse rejects; resetting
        // it would zero every counter and repeat today's commits and issues
        const parsed = JSON.parse(stripBom(data));
        // Valid JSON of the wrong shape is replaced on the next save, so it is
        // backed up like unparseable state. Only a malformed repositories
        // section is reset; the rest (e.g. the round-robin cursor) is kept.
        if (!isPlainObject(parsed)) {
          this.backup('Error loading state, starting fresh: state is not a JSON object');
          return { repositories: {}, meta: { version: 2 } };
        }
        if (!isPlainObject(parsed.repositories)) {
          this.backup('Error loading state, resetting repositories: section is not an object');
          parsed.repositories = {};
        }
        // Attach meta version if missing
        if (!parsed.meta) parsed.meta = { version: 2 };
        return parsed;
      }
    } catch (error) {
      // Graceful fallback: back up corrupted state and reinit
      this.backup(`Error loading state, starting fresh: ${error.message}`);
    }
    return { repositories: {}, meta: { version: 2 } };
  }

  // Re-reads the state file, for the start of every execution. The scheduler
  // keeps this instance for its whole life, while a manual `cli.js run`
  // between two ticks updates the file. Without re-reading it, the next tick
  // would check targets against stale counts (repeating commits and issues
  // the other run already made) and its first save would overwrite that run's
  // counts and round-robin cursor.
  reload() {
    this.state = this.load();
    return this.state;
  }

  // The next save replaces the file with the reset state, so the message says
  // whether the original survived: a file that cannot be read (permissions)
  // cannot be copied either, and keeping quiet about it would hide that every
  // counter is about to be lost
  backup(message) {
    const backupFile = `${this.filePath}.bak`;
    let kept = `the original is kept at ${backupFile}`;
    try {
      fs.copyFileSync(this.filePath, backupFile);
    } catch (error) {
      kept = `the original could not be copied to ${backupFile} (${error.message}) and the next save replaces it`;
    }
    console.error(`${message}; ${kept}`);
  }

  // Throws on failure: a commit or issue whose count cannot be persisted would
  // be repeated by every later run (each `cli.js run` reloads the file), so the
  // daily target would never be reached
  save() {
    const tmpFile = `${this.filePath}.${process.pid}.tmp`;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // Write-then-rename so a crash mid-write cannot leave truncated JSON behind,
      // which load() would treat as corrupt and reset every counter to zero
      fs.writeFileSync(tmpFile, JSON.stringify(this.state, null, 2));
      // Flushed before and after the rename, so a power loss cannot leave an
      // empty state file that resets every counter (see durable-file.js)
      syncFileSync(tmpFile);
      fs.renameSync(tmpFile, this.filePath);
      syncParentDirSync(this.filePath);
    } catch (error) {
      try { fs.rmSync(tmpFile, { force: true }); } catch (_) {}
      throw new Error(`Could not save state to ${this.filePath}: ${error.message}`);
    }
  }

  // Call before creating a commit or issue: once the action exists on GitHub, a
  // failed save cannot undo it, so an unwritable state file must stop the run first
  assertWritable() {
    this.save();
  }

  getRepoState(owner, repo) {
    const key = `${owner}/${repo}`;
    // GitHub names are case-insensitive: an entry recorded under other casing is
    // the same repository, so re-casing the config must not reset its counters
    if (!isPlainObject(this.state.repositories[key])) {
      const lower = key.toLowerCase();
      const existing = Object.keys(this.state.repositories)
        .find(k => k.toLowerCase() === lower && isPlainObject(this.state.repositories[k]));
      if (existing) {
        this.state.repositories[key] = this.state.repositories[existing];
        delete this.state.repositories[existing];
      }
    }
    if (!isPlainObject(this.state.repositories[key])) {
      this.state.repositories[key] = {
        // Legacy fields (kept for backward compatibility)
        lastCommitDate: null,
        commitsToday: 0,
        totalCommits: 0,
        // New counters
        counters: {
          hourly: { key: null, count: 0 },
          daily: { key: null, count: 0 },
          weekly: { key: null, count: 0 }
        },
        totals: { issues: 0, commits: 0 }
      };
    }
    return this.state.repositories[key];
  }

  // Compute period keys respecting timezone
  getPeriodKeys(timezone = 'UTC', now = new Date()) {
    const { year: y, month: m, day: d, hour: H } = zonedHourParts(timezone, now);

    // ISO week number, from the same parts: a formatted date string's layout
    // depends on the ICU locale data Node ships with, so splitting it is fragile
    const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    // Thursday in current week decides the year
    date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
    const weekKey = `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;

    const hourKey = `${y}-${m}-${d}T${H}`;
    return {
      hourly: this.isRepeatedHour(hourKey, timezone, now)
        ? `${hourKey}${this.getUtcOffset(timezone, now)}`
        : hourKey,
      daily: `${y}-${m}-${d}`,
      weekly: weekKey
    };
  }

  // "-04:00" style UTC offset of the timezone at `now`
  getUtcOffset(timezone, now) {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' })
      .formatToParts(now).find(p => p.type === 'timeZoneName')?.value || '';
    return name.replace(/^GMT/, '');
  }

  // When clocks fall back (e.g. 01:00-02:00 in America/New_York on the first
  // Sunday of November), the same local hour happens twice. Keyed by the wall
  // clock alone, both real hours would share one hourly window and its cap.
  // Only that repeated hour carries the UTC offset in its key, so every other
  // key keeps the YYYY-MM-DDTHH format (and existing counters stay valid).
  isRepeatedHour(hourKey, timezone, now) {
    const offset = this.getUtcOffset(timezone, now);
    // Offsets shift by 30 or 60 minutes, so a repeat lies within an hour of now
    for (const deltaMin of [-60, -30, 30, 60]) {
      const other = new Date(now.getTime() + deltaMin * 60 * 1000);
      if (this.getUtcOffset(timezone, other) === offset) continue;
      const parts = zonedHourParts(timezone, other);
      if (`${parts.year}-${parts.month}-${parts.day}T${parts.hour}` === hourKey) return true;
    }
    return false;
  }

  ensureWindows(owner, repo, timezone = 'UTC', now = new Date()) {
    const repoState = this.getRepoState(owner, repo);
    const keys = this.getPeriodKeys(timezone, now);

    // A window or total of the wrong shape (hand edit, older schema) falls back to
    // a fresh one instead of crashing the run or blocking the repo for good
    const counters = repoState.counters = isPlainObject(repoState.counters) ? repoState.counters : {};
    for (const period of ['hourly', 'daily', 'weekly']) {
      const window = isPlainObject(counters[period]) ? counters[period] : (counters[period] = { key: null, count: 0 });
      if (!isCount(window.count)) window.count = 0;
    }

    if (counters.hourly.key !== keys.hourly) {
      counters.hourly.key = keys.hourly;
      counters.hourly.count = 0;
    }
    if (counters.daily.key !== keys.daily) {
      counters.daily.key = keys.daily;
      counters.daily.count = 0;
      // Maintain legacy daily counter; lastCommitDate only moves when a commit is recorded
      repoState.commitsToday = 0;
    }
    if (counters.weekly.key !== keys.weekly) {
      counters.weekly.key = keys.weekly;
      counters.weekly.count = 0;
    }

    // Ensure totals object
    if (!isPlainObject(repoState.totals)) repoState.totals = { issues: 0, commits: 0 };
    for (const total of ['issues', 'commits']) {
      if (!isCount(repoState.totals[total])) repoState.totals[total] = 0;
    }

    // Legacy fields feed `status`; a string count would otherwise concatenate
    // ("5" + 1 = "51") and a missing one would show as undefined
    for (const legacy of ['commitsToday', 'totalCommits']) {
      if (!isCount(repoState[legacy])) repoState[legacy] = 0;
    }
    if (typeof repoState.lastCommitDate !== 'string') repoState.lastCommitDate = null;

    return counters;
  }

  isWithinLimits(owner, repo, limits = {}, timezone = 'UTC', now = new Date()) {
    const counters = this.ensureWindows(owner, repo, timezone, now);

    const hourlyMax = limits.hourlyMax ?? Infinity;
    const dailyMax = limits.dailyMax ?? Infinity;
    const weeklyMax = limits.weeklyMax ?? Infinity;

    const allowed = counters.hourly.count < hourlyMax && counters.daily.count < dailyMax && counters.weekly.count < weeklyMax;

    return {
      allowed,
      counts: {
        hourly: counters.hourly.count,
        daily: counters.daily.count,
        weekly: counters.weekly.count
      },
      limits: { hourlyMax, dailyMax, weeklyMax }
    };
  }

  recordAction(owner, repo, { type = 'issue', timezone = 'UTC', now = new Date() } = {}) {
    const repoState = this.getRepoState(owner, repo);
    const counters = this.ensureWindows(owner, repo, timezone, now);
    // A failed save reports the action as failed, so it must not stay counted in
    // memory for a later save (next repo or issue) to persist
    const before = structuredClone(repoState);

    counters.hourly.count += 1;
    counters.daily.count += 1;
    counters.weekly.count += 1;

    if (type === 'commit') {
      repoState.totals.commits += 1;
      // Maintain legacy fields for backward compatibility
      repoState.lastCommitDate = counters.daily.key;
      repoState.commitsToday += 1;
      repoState.totalCommits += 1;
    } else {
      repoState.totals.issues += 1;
    }

    try {
      this.save();
    } catch (error) {
      for (const key of Object.keys(repoState)) delete repoState[key];
      Object.assign(repoState, before);
      throw error;
    }
  }

  getCounts(owner, repo, timezone = 'UTC', now = new Date()) {
    const counters = this.ensureWindows(owner, repo, timezone, now);
    return { hourly: counters.hourly.count, daily: counters.daily.count, weekly: counters.weekly.count };
  }

  // A { min, max } range rolls one target per repository per day, persisted so
  // every run that day (and `status`) agree on it. Changing the range re-rolls.
  getDailyTarget(owner, repo, { min, max }, timezone = 'UTC', now = new Date()) {
    if (min === max) return max;
    const repoState = this.getRepoState(owner, repo);
    const day = this.getPeriodKeys(timezone, now).daily;
    const saved = repoState.dailyTarget;
    // A value outside its own range (hand edit, older schema) is re-rolled: 0
    // would block the repository all day and a huge one would lift the cap
    if (saved?.day === day && saved.min === min && saved.max === max
      && Number.isInteger(saved.value) && saved.value >= min && saved.value <= max) {
      return saved.value;
    }
    const value = crypto.randomInt(min, max + 1);
    repoState.dailyTarget = { day, min, max, value };
    // `status` rolls the target too and must not fail on read-only state; a run
    // still fails when it records the action. Unsaved, the next process re-rolls.
    try {
      this.save();
    } catch (error) {
      console.error(error.message);
    }
    return value;
  }

  // Round-robin repository selection cursor, persisted so rotation continues across runs
  getRoundRobinIndex() {
    const index = this.state.roundRobin?.index;
    return Number.isInteger(index) && index >= 0 ? index : 0;
  }

  // A failed save leaves the cursor where it was: the scheduler keeps this
  // state in memory across ticks, so a moved but unsaved cursor would skip
  // repositories on the next tick and be persisted by the next successful save
  setRoundRobinIndex(index) {
    const hadCursor = Object.hasOwn(this.state, 'roundRobin');
    const previous = this.state.roundRobin;
    this.state.roundRobin = { index };
    try {
      this.save();
    } catch (error) {
      if (hadCursor) this.state.roundRobin = previous;
      else delete this.state.roundRobin;
      throw error;
    }
  }

  // Backward compatible methods
  isCommitNeeded(owner, repo, targetCount = 1, timezone = 'UTC', now = new Date()) {
    const { allowed } = this.isWithinLimits(owner, repo, { dailyMax: targetCount }, timezone, now);
    return allowed;
  }

  recordCommit(owner, repo, timezone = 'UTC', now = new Date()) {
    this.recordAction(owner, repo, { type: 'commit', timezone, now });
  }
}

export default new StateManager();
