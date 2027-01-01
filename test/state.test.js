import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { StateManager } from '../src/utils/state.js';

function tmpStateFile(name = 'state-test.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-state-'));
  return path.join(dir, name);
}

test('StateManager initializes and persists counters', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });

  const owner = 'me';
  const repo = 'demo';

  // Initially allowed with zero counts
  let check = sm.isWithinLimits(owner, repo, { dailyMax: 1 }, 'UTC');
  assert.equal(check.allowed, true);
  assert.equal(check.counts.daily, 0);

  // Record one action
  sm.recordAction(owner, repo, { type: 'issue', timezone: 'UTC' });
  check = sm.isWithinLimits(owner, repo, { dailyMax: 1 }, 'UTC');
  assert.equal(check.allowed, false);
  assert.equal(check.counts.daily, 1);

  // Reload from disk and confirm persistence
  const sm2 = new StateManager({ filePath });
  const check2 = sm2.isWithinLimits(owner, repo, { dailyMax: 1 }, 'UTC');
  assert.equal(check2.allowed, false);
  assert.equal(check2.counts.daily, 1);
});

test('Hourly/Daily/Weekly windows reset across boundaries', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  const owner = 'me';
  const repo = 'demo';
  const tz = 'UTC';

  // Set a fixed time
  const t1 = new Date(Date.UTC(2025, 0, 6, 10, 0, 0)); // Mon Jan 6 2025 10:00 UTC (ISO week 2)
  sm.ensureWindows(owner, repo, tz, t1);
  sm.recordAction(owner, repo, { type: 'issue', timezone: tz, now: t1 });

  // Same hour/day/week should not reset
  let counters = sm.ensureWindows(owner, repo, tz, new Date(Date.UTC(2025, 0, 6, 10, 30, 0)));
  assert.equal(counters.hourly.count, 1);
  assert.equal(counters.daily.count, 1);
  assert.equal(counters.weekly.count, 1);

  // Next hour: hourly resets, others persist
  counters = sm.ensureWindows(owner, repo, tz, new Date(Date.UTC(2025, 0, 6, 11, 0, 0)));
  assert.equal(counters.hourly.count, 0);
  assert.equal(counters.daily.count, 1);
  assert.equal(counters.weekly.count, 1);

  // Next day: daily resets, weekly persists
  counters = sm.ensureWindows(owner, repo, tz, new Date(Date.UTC(2025, 0, 7, 9, 0, 0)));
  assert.equal(counters.daily.count, 0);
  assert.equal(counters.weekly.count, 1);

  // Next week: weekly resets
  counters = sm.ensureWindows(owner, repo, tz, new Date(Date.UTC(2025, 0, 13, 9, 0, 0))); // Next Monday
  assert.equal(counters.weekly.count, 0);
});

test('Backward compatibility: isCommitNeeded and recordCommit map to daily', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  const owner = 'me';
  const repo = 'demo';
  const tz = 'UTC';

  // Need one commit
  assert.equal(sm.isCommitNeeded(owner, repo, 1, tz), true);
  sm.recordCommit(owner, repo, tz);
  assert.equal(sm.isCommitNeeded(owner, repo, 1, tz), false);
});

test('StateManager persists the round-robin cursor', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  assert.equal(sm.getRoundRobinIndex(), 0);

  sm.setRoundRobinIndex(3);
  assert.equal(new StateManager({ filePath }).getRoundRobinIndex(), 3);

  // Invalid persisted values fall back to the start of the rotation
  fs.writeFileSync(filePath, JSON.stringify({ repositories: {}, roundRobin: { index: -2 } }));
  assert.equal(new StateManager({ filePath }).getRoundRobinIndex(), 0);
});

test('a round-robin cursor whose save fails stays where it was', (t) => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  sm.setRoundRobinIndex(2);

  t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
  assert.throws(() => sm.setRoundRobinIndex(3), /Could not save state to .*: disk full/);
  fs.renameSync.mock.restore();

  // The same process (a long-running scheduler) still starts the next tick at 2,
  // and a later successful save does not persist the unsaved move
  assert.equal(sm.getRoundRobinIndex(), 2);
  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).roundRobin, { index: 2 });
});

test('a first round-robin cursor whose save fails leaves no cursor behind', (t) => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });

  t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
  assert.throws(() => sm.setRoundRobinIndex(1), /disk full/);
  fs.renameSync.mock.restore();

  assert.equal(sm.getRoundRobinIndex(), 0);
  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(filePath, 'utf8')), 'roundRobin'), false);
});

test('save writes atomically and leaves no temp file behind', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });

  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(parsed.repositories['me/demo'].totals.commits, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
});

test('crash mid-write keeps the previous state file intact and cleans up the temp file', (t) => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });

  // Simulate the process dying halfway through serializing the state
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data) => {
    realWrite(file, String(data).slice(0, 10));
    throw new Error('simulated crash');
  });

  assert.throws(
    () => sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' }),
    /Could not save state to .*: simulated crash/
  );
  fs.writeFileSync.mock.restore();

  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
  const reloaded = new StateManager({ filePath });
  assert.equal(reloaded.getRepoState('me', 'demo').totals.commits, 1);
});

test('an action whose save fails is not persisted by a later successful save', (t) => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });
  const repoState = sm.getRepoState('me', 'demo');

  t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
  assert.throws(() => sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' }), /disk full/);
  fs.renameSync.mock.restore();

  assert.equal(sm.getCounts('me', 'demo').daily, 1);
  assert.equal(repoState.totalCommits, 1);
  sm.setRoundRobinIndex(1);
  const saved = new StateManager({ filePath }).getRepoState('me', 'demo');
  assert.equal(saved.counters.daily.count, 1);
  assert.equal(saved.totals.commits, 1);
  assert.equal(saved.commitsToday, 1);
});

test('getDailyTarget still returns the rolled target when the state cannot be saved', (t) => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  t.mock.method(fs, 'renameSync', () => { throw new Error('read-only file system'); });
  const errors = [];
  t.mock.method(console, 'error', (message) => errors.push(message));

  const target = sm.getDailyTarget('me', 'demo', { min: 2, max: 3 }, 'UTC', new Date('2026-10-18T10:00:00Z'));
  assert.ok(target === 2 || target === 3);
  assert.match(errors[0], /Could not save state to .*: read-only file system/);
});

test('lastCommitDate tracks the last recorded commit, not the last window check', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const tz = 'Asia/Manila';
  const commitDay = new Date('2025-03-10T02:00:00Z'); // 2025-03-10 10:00 in Manila
  const laterDay = new Date('2025-03-14T02:00:00Z');

  // Window checks and issue actions on a fresh repo do not invent a commit date
  sm.isWithinLimits('me', 'demo', { dailyMax: 1 }, tz, commitDay);
  sm.recordAction('me', 'demo', { type: 'issue', timezone: tz, now: commitDay });
  assert.equal(sm.getRepoState('me', 'demo').lastCommitDate, null);

  sm.recordCommit('me', 'demo', tz, commitDay);
  assert.equal(sm.getRepoState('me', 'demo').lastCommitDate, '2025-03-10');

  // Rolling into a later day resets today's count but keeps the real last commit date
  sm.isWithinLimits('me', 'demo', { dailyMax: 1 }, tz, laterDay);
  const repoState = sm.getRepoState('me', 'demo');
  assert.equal(repoState.lastCommitDate, '2025-03-10');
  assert.equal(repoState.commitsToday, 0);

  sm.recordCommit('me', 'demo', tz, laterDay);
  assert.equal(sm.getRepoState('me', 'demo').lastCommitDate, '2025-03-14');
});

test('getDailyTarget rolls a range once per day and keeps it across reloads', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  const day1 = new Date('2026-10-18T10:00:00Z');
  const range = { min: 3, max: 8 };

  const target = sm.getDailyTarget('me', 'demo', range, 'UTC', day1);
  assert.ok(Number.isInteger(target) && target >= 3 && target <= 8);
  for (let i = 0; i < 20; i++) {
    assert.equal(sm.getDailyTarget('me', 'demo', range, 'UTC', day1), target);
  }
  assert.equal(new StateManager({ filePath }).getDailyTarget('me', 'demo', range, 'UTC', day1), target);
});

test('getDailyTarget re-rolls on a new day or a changed range, and returns fixed targets as-is', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const day1 = new Date('2026-10-18T10:00:00Z');
  const day2 = new Date('2026-10-19T10:00:00Z');

  sm.getDailyTarget('me', 'demo', { min: 1, max: 100 }, 'UTC', day1);
  sm.getDailyTarget('me', 'demo', { min: 1, max: 100 }, 'UTC', day2);
  assert.equal(sm.getRepoState('me', 'demo').dailyTarget.day, '2026-10-19');

  const narrowed = sm.getDailyTarget('me', 'demo', { min: 4, max: 5 }, 'UTC', day2);
  assert.ok(narrowed === 4 || narrowed === 5);
  assert.deepEqual(sm.getRepoState('me', 'demo').dailyTarget, { day: '2026-10-19', min: 4, max: 5, value: narrowed });

  assert.equal(sm.getDailyTarget('me', 'fixed', { min: 7, max: 7 }, 'UTC', day1), 7);
  assert.equal(sm.getRepoState('me', 'fixed').dailyTarget, undefined);
});

test('getDailyTarget ignores a malformed saved target', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const now = new Date('2026-10-18T10:00:00Z');
  sm.getRepoState('me', 'demo').dailyTarget = { day: '2026-10-18', min: 2, max: 3, value: 'lots' };

  const target = sm.getDailyTarget('me', 'demo', { min: 2, max: 3 }, 'UTC', now);
  assert.ok(target === 2 || target === 3);
});

test('getDailyTarget re-rolls a saved target outside its own range', () => {
  const filePath = tmpStateFile();
  const now = new Date('2026-10-18T10:00:00Z');
  const range = { min: 2, max: 3 };

  for (const value of [0, -1, 4, 1000000]) {
    const sm = new StateManager({ filePath });
    sm.getRepoState('me', 'demo').dailyTarget = { day: '2026-10-18', ...range, value };
    sm.save();

    const target = new StateManager({ filePath }).getDailyTarget('me', 'demo', range, 'UTC', now);
    assert.ok(target === 2 || target === 3, `saved value ${value} gave ${target}`);
    const reloaded = new StateManager({ filePath }).getRepoState('me', 'demo').dailyTarget;
    assert.deepEqual(reloaded, { day: '2026-10-18', ...range, value: target });
  }
});

test('getDailyTarget keeps a saved target at either end of its range', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const now = new Date('2026-10-18T10:00:00Z');
  for (const value of [2, 5]) {
    sm.getRepoState('me', 'demo').dailyTarget = { day: '2026-10-18', min: 2, max: 5, value };
    assert.equal(sm.getDailyTarget('me', 'demo', { min: 2, max: 5 }, 'UTC', now), value);
  }
});

test('a repository re-cased in the config keeps its counters', () => {
  const filePath = tmpStateFile();
  const now = new Date(Date.UTC(2025, 0, 6, 10, 0, 0));
  const sm = new StateManager({ filePath });
  sm.recordCommit('IamGerwin', 'Demo', 'UTC', now);

  const sm2 = new StateManager({ filePath });
  assert.equal(sm2.isCommitNeeded('iamgerwin', 'demo', 1, 'UTC', now), false);
  assert.equal(sm2.getRepoState('iamgerwin', 'demo').totalCommits, 1);

  // The entry moves to the new casing instead of being duplicated
  sm2.recordCommit('iamgerwin', 'demo', 'UTC', now);
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(Object.keys(saved.repositories), ['iamgerwin/demo']);
  assert.equal(saved.repositories['iamgerwin/demo'].counters.daily.count, 2);
});

test('an exact-case entry wins over a differently cased one', () => {
  const filePath = tmpStateFile();
  const now = new Date(Date.UTC(2025, 0, 6, 10, 0, 0));
  const sm = new StateManager({ filePath });
  sm.recordCommit('me', 'demo', 'UTC', now);
  sm.state.repositories['Me/Demo'] = { counters: {}, totals: { issues: 0, commits: 0 } };

  assert.equal(sm.getRepoState('me', 'demo').totalCommits, 1);
  assert.ok(sm.state.repositories['Me/Demo']);
});

test('the default state instance honors SDG_STATE_FILE from .env, imported the way the CLI imports it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-state-env-'));
  const stateFile = path.join(dir, 'custom-state.json');
  fs.writeFileSync(path.join(dir, '.env'), `SDG_STATE_FILE=${stateFile}\n`);

  // The CLI imports the executor (and with it the state singleton) before the config loader
  const executorUrl = new URL('../src/core/executor.js', import.meta.url).href;
  const stateUrl = new URL('../src/utils/state.js', import.meta.url).href;
  const script = `await import(${JSON.stringify(executorUrl)});
    const { default: state } = await import(${JSON.stringify(stateUrl)});
    process.stdout.write(state.filePath);`;

  const env = { ...process.env };
  delete env.SDG_STATE_FILE;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, env, encoding: 'utf8' });

  assert.equal(output, stateFile);
});

test('getPeriodKeys keeps the repeated fall-back hour as two hourly windows', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const tz = 'America/New_York';
  // 2026-11-01: 01:00-02:00 local happens at 05:xxZ (EDT, -04:00) and again at 06:xxZ (EST, -05:00)
  const first = sm.getPeriodKeys(tz, new Date('2026-11-01T05:10:00Z'));
  const second = sm.getPeriodKeys(tz, new Date('2026-11-01T06:10:00Z'));
  assert.equal(first.hourly, '2026-11-01T01-04:00');
  assert.equal(second.hourly, '2026-11-01T01-05:00');
  assert.equal(sm.getPeriodKeys(tz, new Date('2026-11-01T05:59:59Z')).hourly, '2026-11-01T01-04:00');
  assert.equal(sm.getPeriodKeys(tz, new Date('2026-11-01T06:59:59Z')).hourly, '2026-11-01T01-05:00');
  assert.equal(first.daily, second.daily);

  // The hours around it keep the plain YYYY-MM-DDTHH key
  assert.equal(sm.getPeriodKeys(tz, new Date('2026-11-01T04:59:59Z')).hourly, '2026-11-01T00');
  assert.equal(sm.getPeriodKeys(tz, new Date('2026-11-01T07:00:00Z')).hourly, '2026-11-01T02');
});

// Emulates Node 18's ICU data, where an hour without an explicit hourCycle (or
// with hour12: false) resolves to h24 and renders midnight as "24". Newer Node
// defaults to h23, so without this the test would pass even if state.js lost
// its explicit hourCycle and regressed to T24 keys on Node 18.
function withH24DefaultHourCycle(fn) {
  const Original = Intl.DateTimeFormat;
  function H24DateTimeFormat(locales, options) {
    if (options && options.hour !== undefined && options.hourCycle === undefined) {
      const { hour12, ...rest } = options;
      if (hour12 !== true) options = { ...rest, hourCycle: 'h24' };
    }
    return new Original(locales, options);
  }
  H24DateTimeFormat.prototype = Original.prototype;
  H24DateTimeFormat.supportedLocalesOf = Original.supportedLocalesOf;
  Intl.DateTimeFormat = H24DateTimeFormat;
  try {
    return fn();
  } finally {
    Intl.DateTimeFormat = Original;
  }
}

test('h24 emulation renders midnight as 24 unless hourCycle h23 is explicit', () => {
  const midnight = new Date('2026-10-15T00:10:00Z');
  withH24DefaultHourCycle(() => {
    const hourOf = (options) => new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', hour: '2-digit', ...options })
      .formatToParts(midnight).find(p => p.type === 'hour').value;
    assert.equal(hourOf({ hour12: false }), '24');
    assert.equal(hourOf({ hourCycle: 'h23' }), '00');
  });
});

test('getPeriodKeys names the midnight hour 00 even when the runtime defaults to h24', () => {
  withH24DefaultHourCycle(() => {
    const sm = new StateManager({ filePath: tmpStateFile() });
    assert.equal(sm.getPeriodKeys('UTC', new Date('2026-10-15T00:10:00Z')).hourly, '2026-10-15T00');
    assert.equal(sm.getPeriodKeys('Asia/Manila', new Date('2026-10-14T16:30:00Z')).hourly, '2026-10-15T00');
  });
});

test('getPeriodKeys names the midnight hour 00', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  assert.deepEqual(sm.getPeriodKeys('UTC', new Date('2026-10-15T00:10:00Z')), {
    hourly: '2026-10-15T00',
    daily: '2026-10-15',
    weekly: '2026-W42'
  });
  // Local midnight in a non-UTC timezone (16:30Z is 00:30 on Oct 15 in Asia/Manila)
  assert.equal(sm.getPeriodKeys('Asia/Manila', new Date('2026-10-14T16:30:00Z')).hourly, '2026-10-15T00');
  assert.equal(sm.getPeriodKeys('UTC', new Date('2026-10-14T23:59:59Z')).hourly, '2026-10-14T23');
});

test('getPeriodKeys leaves spring-forward and offset-free hours unchanged', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  // 2026-03-08: 02:00 EST jumps to 03:00 EDT, no hour repeats
  assert.equal(sm.getPeriodKeys('America/New_York', new Date('2026-03-08T06:30:00Z')).hourly, '2026-03-08T01');
  assert.equal(sm.getPeriodKeys('America/New_York', new Date('2026-03-08T07:15:00Z')).hourly, '2026-03-08T03');
  assert.equal(sm.getPeriodKeys('UTC', new Date('2026-11-01T05:10:00Z')).hourly, '2026-11-01T05');
  assert.equal(sm.getPeriodKeys('Asia/Manila', new Date('2026-11-01T05:10:00Z')).hourly, '2026-11-01T13');
});

test('hourly cap applies to each real hour when clocks fall back', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const tz = 'America/New_York';
  const firstPass = new Date('2026-11-01T05:30:00Z'); // 01:30 EDT
  const secondPass = new Date('2026-11-01T06:30:00Z'); // 01:30 EST, one real hour later

  sm.recordAction('me', 'demo', { timezone: tz, now: firstPass });
  assert.equal(sm.isWithinLimits('me', 'demo', { hourlyMax: 1 }, tz, firstPass).allowed, false);

  const later = sm.isWithinLimits('me', 'demo', { hourlyMax: 1 }, tz, secondPass);
  assert.equal(later.allowed, true);
  assert.deepEqual(later.counts, { hourly: 0, daily: 1, weekly: 1 });
});

// The weekly cap is keyed by ISO 8601 week, whose year is the year of the
// week's Thursday: the days around New Year belong to the neighboring year's
// week, and a calendar-year key would reset the weekly count mid-week
test('getPeriodKeys names ISO weeks that cross a calendar year boundary', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const week = (iso, tz = 'UTC') => sm.getPeriodKeys(tz, new Date(iso)).weekly;

  // Monday Dec 30 2024 opens 2025's first week
  assert.equal(week('2024-12-30T12:00:00Z'), '2025-W01');
  assert.equal(week('2008-12-29T00:00:00Z'), '2009-W01');
  // Sunday Jan 3 2021 still closes 2020's 53rd week
  assert.equal(week('2020-12-31T12:00:00Z'), '2020-W53');
  assert.equal(week('2021-01-03T12:00:00Z'), '2020-W53');
  // 2026 has 53 weeks; the last ends Sunday Jan 3 2027, the next starts Monday
  assert.equal(week('2026-12-31T12:00:00Z'), '2026-W53');
  assert.equal(week('2027-01-03T23:59:59Z'), '2026-W53');
  assert.equal(week('2027-01-04T00:00:00Z'), '2027-W01');
});

test('getPeriodKeys takes the week from the configured timezone, not UTC', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });

  // Sunday 17:00 UTC is already Monday 01:00 in Manila: a new week there
  const sundayEvening = new Date('2026-12-06T17:00:00Z');
  assert.equal(sm.getPeriodKeys('UTC', sundayEvening).weekly, '2026-W49');
  assert.equal(sm.getPeriodKeys('Asia/Manila', sundayEvening).weekly, '2026-W50');

  // New Year's Day 05:00 UTC is still Dec 31 in Los Angeles
  const newYearUtc = new Date('2027-01-01T05:00:00Z');
  const la = sm.getPeriodKeys('America/Los_Angeles', newYearUtc);
  assert.equal(la.daily, '2026-12-31');
  assert.equal(la.weekly, '2026-W53');
});

test('the weekly cap carries over New Year and resets on the ISO week Monday', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const limits = { weeklyMax: 2 };
  const record = iso => sm.recordAction('me', 'demo', { type: 'issue', timezone: 'UTC', now: new Date(iso) });
  const check = iso => sm.isWithinLimits('me', 'demo', limits, 'UTC', new Date(iso));

  record('2026-12-30T10:00:00Z');
  record('2026-12-31T10:00:00Z');

  // Jan 2 2027 is the same ISO week (2026-W53): the cap still holds
  const sameWeek = check('2027-01-02T10:00:00Z');
  assert.equal(sameWeek.allowed, false);
  assert.equal(sameWeek.counts.weekly, 2);
  assert.equal(sameWeek.counts.daily, 0);

  // Monday Jan 4 2027 opens 2027-W01
  const nextWeek = check('2027-01-04T00:00:00Z');
  assert.equal(nextWeek.allowed, true);
  assert.equal(nextWeek.counts.weekly, 0);
});

// Emulates ICU data that renders en-CA dates as M/D/YYYY and resolves
// `hour12: false` to h24 (midnight as "24"); hourCycle h23 is honored
function withQuirkyDateFormat(fn) {
  const Original = Intl.DateTimeFormat;
  function Quirky(locale, options = {}) {
    const inner = new Original(locale, options);
    const h24 = options.hour12 === false && !options.hourCycle;
    return {
      resolvedOptions: () => inner.resolvedOptions(),
      formatToParts: (date) => inner.formatToParts(date)
        .map(p => (h24 && p.type === 'hour' && p.value === '00' ? { ...p, value: '24' } : p)),
      format: (date) => {
        const parts = Object.fromEntries(inner.formatToParts(date).map(p => [p.type, p.value]));
        return parts.year && parts.month && parts.day && !parts.hour
          ? `${Number(parts.month)}/${Number(parts.day)}/${parts.year}`
          : inner.format(date);
      }
    };
  }
  Intl.DateTimeFormat = Quirky;
  try {
    return fn();
  } finally {
    Intl.DateTimeFormat = Original;
  }
}

test('getPeriodKeys does not depend on the formatted date layout', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const now = new Date('2026-12-13T10:00:00Z');
  const expected = sm.getPeriodKeys('UTC', now);
  assert.deepEqual(expected, { hourly: '2026-12-13T10', daily: '2026-12-13', weekly: '2026-W50' });
  assert.deepEqual(withQuirkyDateFormat(() => sm.getPeriodKeys('UTC', now)), expected);
  // Year boundary: 2027-01-01 is a Friday, so it still belongs to 2026-W53
  assert.equal(withQuirkyDateFormat(() => sm.getPeriodKeys('UTC', new Date('2027-01-01T12:00:00Z'))).weekly, '2026-W53');
});

test('getPeriodKeys keys the midnight hour as 00 even where hour12:false means h24', () => {
  const sm = new StateManager({ filePath: tmpStateFile() });
  const keys = withQuirkyDateFormat(() => sm.getPeriodKeys('Asia/Manila', new Date('2026-12-12T16:30:00Z')));
  assert.equal(keys.hourly, '2026-12-13T00');
  assert.equal(keys.daily, '2026-12-13');
});

test('reload picks up counts another process saved since this instance loaded', () => {
  const filePath = tmpStateFile();
  const now = new Date('2026-10-14T10:00:00Z');
  // The long-running scheduler's instance, loaded before the other run
  const scheduler = new StateManager({ filePath });
  assert.equal(scheduler.isCommitNeeded('me', 'demo', 1, 'UTC', now), true);

  // A manual `run` in another process commits and saves
  const manual = new StateManager({ filePath });
  manual.recordCommit('me', 'demo', 'UTC', now);
  manual.setRoundRobinIndex(3);

  // Without reloading, the stale copy still needs the commit
  assert.equal(scheduler.isCommitNeeded('me', 'demo', 1, 'UTC', now), true);

  scheduler.reload();
  assert.equal(scheduler.isCommitNeeded('me', 'demo', 1, 'UTC', now), false);
  assert.equal(scheduler.getRoundRobinIndex(), 3);

  // Its next save keeps the other run's count instead of overwriting it
  scheduler.recordCommit('other', 'repo', 'UTC', now);
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(saved.repositories['me/demo'].counters.daily.count, 1);
  assert.equal(saved.repositories['other/repo'].counters.daily.count, 1);
  assert.equal(saved.roundRobin.index, 3);
});

test('reload of a missing state file starts from empty state', () => {
  const filePath = tmpStateFile();
  const sm = new StateManager({ filePath });
  sm.recordCommit('me', 'demo', 'UTC');
  fs.rmSync(filePath);

  sm.reload();
  assert.deepEqual(sm.state, { repositories: {}, meta: { version: 2 } });
});
