import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { writeHeartbeat, heartbeatFilePath, maxExecutionMs, invalidMaxExecutionMinutes } from '../src/utils/heartbeat.js';
import logger from '../src/utils/logger.js';
import scheduler from '../src/core/scheduler.js';
import executor from '../src/core/executor.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEALTH_CHECK = path.join(root, 'scripts', 'health-check.sh');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-heartbeat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function useHeartbeatFile(t, file) {
  const previous = process.env.SDG_HEARTBEAT_FILE;
  process.env.SDG_HEARTBEAT_FILE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.SDG_HEARTBEAT_FILE;
    else process.env.SDG_HEARTBEAT_FILE = previous;
  });
}

test('writeHeartbeat records the tick time and pid, creating the directory', (t) => {
  const file = path.join(tmpDir(t), 'nested', 'heartbeat.json');
  const now = new Date('2026-10-30T01:02:03.000Z');

  assert.equal(writeHeartbeat({ now, filePath: file }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { lastTickAt: now.toISOString(), pid: process.pid });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['heartbeat.json']);
});

test('writeHeartbeat reports a failure instead of throwing', (t) => {
  const dir = tmpDir(t);
  // A file where the parent directory should be
  fs.writeFileSync(path.join(dir, 'blocker'), '');
  assert.equal(writeHeartbeat({ filePath: path.join(dir, 'blocker', 'heartbeat.json') }), false);
});

test('writeHeartbeat preserves the previous heartbeat and removes a partial temporary write', (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  const original = '{"lastTickAt":"2026-10-30T01:02:03.000Z","pid":123}';
  fs.writeFileSync(file, original);
  const writeFileSync = fs.writeFileSync;
  const warning = t.mock.method(logger, 'warn', () => {});
  const write = t.mock.method(fs, 'writeFileSync', (target) => {
    writeFileSync(target, '{"lastTickAt":');
    throw new Error('disk full');
  });

  assert.equal(writeHeartbeat({ filePath: file }), false);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(write.mock.calls[0].arguments[0], `${file}.${process.pid}.tmp`);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['heartbeat.json']);
  assert.deepEqual(warning.mock.calls[0].arguments, [
    'Failed to write scheduler heartbeat', { file, error: 'disk full' }
  ]);
});

test('writeHeartbeat preserves the previous heartbeat when publishing the replacement fails', (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  const original = '{"lastTickAt":"2026-10-30T01:02:03.000Z","pid":123}';
  fs.writeFileSync(file, original);
  const now = new Date('2026-10-30T02:03:04.000Z');
  let replacement;
  const rename = t.mock.method(fs, 'renameSync', (source) => {
    replacement = JSON.parse(fs.readFileSync(source, 'utf8'));
    throw new Error('read-only file system');
  });

  assert.equal(writeHeartbeat({ now, filePath: file }), false);
  assert.equal(rename.mock.callCount(), 1);
  assert.deepEqual(rename.mock.calls[0].arguments, [`${file}.${process.pid}.tmp`, file]);
  assert.deepEqual(replacement, { lastTickAt: now.toISOString(), pid: process.pid });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['heartbeat.json']);
});

test('writeHeartbeat reports the publishing error even when temporary-file cleanup also fails', (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  const warning = t.mock.method(logger, 'warn', () => {});
  t.mock.method(fs, 'renameSync', () => { throw new Error('publish failed'); });
  const remove = t.mock.method(fs, 'rmSync', () => { throw new Error('cleanup failed'); });
  // Restore before tmpDir's cleanup hook, which also uses rmSync.
  try {
    assert.equal(writeHeartbeat({ filePath: file }), false);
    assert.deepEqual(remove.mock.calls[0].arguments, [`${file}.${process.pid}.tmp`, { force: true }]);
    assert.deepEqual(warning.mock.calls[0].arguments, [
      'Failed to write scheduler heartbeat', { file, error: 'publish failed' }
    ]);
    assert.equal(fs.existsSync(file), false);
  } finally {
    remove.mock.restore();
  }
});

test('heartbeatFilePath honors SDG_HEARTBEAT_FILE', (t) => {
  useHeartbeatFile(t, '/tmp/custom-heartbeat.json');
  assert.equal(heartbeatFilePath(), '/tmp/custom-heartbeat.json');
});

test('heartbeatFilePath anchors a relative SDG_HEARTBEAT_FILE to the project root, not the working directory', (t) => {
  useHeartbeatFile(t, ' run/heartbeat.json ');
  const cwd = process.cwd();
  process.chdir(os.tmpdir());
  t.after(() => process.chdir(cwd));
  assert.equal(heartbeatFilePath(), path.join(root, 'run', 'heartbeat.json'));
});

test('heartbeatFilePath uses an absolute SDG_HEARTBEAT_FILE exactly as given, trailing spaces included', (t) => {
  useHeartbeatFile(t, '/tmp/custom heartbeat.json  ');
  assert.equal(heartbeatFilePath(), '/tmp/custom heartbeat.json  ');
});

test('heartbeatFilePath keeps the default for a blank SDG_HEARTBEAT_FILE', (t) => {
  useHeartbeatFile(t, '   ');
  assert.equal(heartbeatFilePath(), path.join(root, 'data', 'scheduler-heartbeat.json'));
});

// health-check.sh resolves a relative SDG_HEARTBEAT_FILE against the app
// directory, so the service must too, whatever its working directory
test('heartbeatFilePath resolves a relative SDG_HEARTBEAT_FILE against the project root', (t) => {
  useHeartbeatFile(t, 'run/tick.json');
  const cwd = process.cwd();
  process.chdir(os.tmpdir());
  t.after(() => process.chdir(cwd));
  assert.equal(heartbeatFilePath(), path.join(root, 'run', 'tick.json'));
});

test('heartbeatFilePath trims SDG_HEARTBEAT_FILE and keeps the default when it is blank', (t) => {
  useHeartbeatFile(t, '  /tmp/custom-heartbeat.json\t');
  assert.equal(heartbeatFilePath(), '/tmp/custom-heartbeat.json');
  process.env.SDG_HEARTBEAT_FILE = '   ';
  assert.equal(heartbeatFilePath(), path.join(root, 'data', 'scheduler-heartbeat.json'));
  process.env.SDG_HEARTBEAT_FILE = '';
  assert.equal(heartbeatFilePath(), path.join(root, 'data', 'scheduler-heartbeat.json'));
});

test('every scheduled tick writes a heartbeat, including one skipped for overlap', async (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  useHeartbeatFile(t, file);
  const original = executor.execute;
  let release;
  executor.execute = () => new Promise(resolve => { release = () => resolve({ success: true }); });
  t.after(() => { executor.execute = original; });

  const first = scheduler.runScheduledTask({});
  assert.ok(fs.existsSync(file), 'the tick that runs writes a heartbeat');

  fs.rmSync(file);
  assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
  assert.ok(fs.existsSync(file), 'a skipped tick still proves the timer fires');

  release();
  await first;
});

function useMaxExecutionMinutes(t, value) {
  const previous = process.env.SDG_MAX_EXECUTION_MINUTES;
  process.env.SDG_MAX_EXECUTION_MINUTES = value;
  t.after(() => {
    if (previous === undefined) delete process.env.SDG_MAX_EXECUTION_MINUTES;
    else process.env.SDG_MAX_EXECUTION_MINUTES = previous;
  });
}

test('a skipped tick stops refreshing the heartbeat once the execution exceeds SDG_MAX_EXECUTION_MINUTES', async (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  useHeartbeatFile(t, file);
  useMaxExecutionMinutes(t, '60');
  const original = executor.execute;
  let release;
  executor.execute = () => new Promise(resolve => { release = () => resolve({ success: true }); });
  t.after(() => { executor.execute = original; });

  const first = scheduler.runScheduledTask({});

  fs.rmSync(file);
  assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
  assert.ok(fs.existsSync(file), 'an execution within the limit keeps the heartbeat fresh');

  fs.rmSync(file);
  scheduler.executionStartedAt = Date.now() - 61 * 60 * 1000;
  assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
  assert.ok(!fs.existsSync(file), 'a hung execution must let the heartbeat go stale');

  release();
  await first;
});

// The hang limit spans the babysit scan that follows the execution, so a long
// scan can trip it; the logs name the running phase so that is recognizable
test('the hang limit covers the babysit scan and the skip logs name the running phase', async (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  useHeartbeatFile(t, file);
  useMaxExecutionMinutes(t, '60');
  const warn = t.mock.method(logger, 'warn', () => {});
  const error = t.mock.method(logger, 'error', () => {});
  const originalExecute = executor.execute;
  const originalBabysit = scheduler.runScheduledBabysit;
  let releaseExecution;
  let releaseScan;
  let scanStarted;
  const scanning = new Promise(resolve => { scanStarted = resolve; });
  executor.execute = () => new Promise(resolve => { releaseExecution = () => resolve({ success: true }); });
  scheduler.runScheduledBabysit = () => {
    scanStarted();
    return new Promise(resolve => { releaseScan = () => resolve(null); });
  };
  t.after(() => {
    executor.execute = originalExecute;
    scheduler.runScheduledBabysit = originalBabysit;
  });

  const first = scheduler.runScheduledTask({ babysit: { enabled: true } });
  assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
  assert.equal(warn.mock.calls.at(-1).arguments[1].phase, 'execution');

  releaseExecution();
  await scanning;
  assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
  assert.equal(warn.mock.calls.at(-1).arguments[1].phase, 'babysit');

  fs.rmSync(file);
  scheduler.executionStartedAt = Date.now() - 61 * 60 * 1000;
  assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
  assert.ok(!fs.existsSync(file), 'a scan past the limit lets the heartbeat go stale');
  assert.equal(error.mock.calls.at(-1).arguments[0], 'Previous execution exceeded SDG_MAX_EXECUTION_MINUTES, not refreshing the heartbeat');
  assert.equal(error.mock.calls.at(-1).arguments[1].phase, 'babysit');

  releaseScan();
  await first;
  assert.equal(scheduler.phase, null);
});

test('the babysit phase is skipped when babysit is not enabled', async (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  useHeartbeatFile(t, file);
  const originalExecute = executor.execute;
  const originalBabysit = scheduler.runScheduledBabysit;
  let scans = 0;
  executor.execute = async () => ({ success: true });
  scheduler.runScheduledBabysit = async () => { scans++; return null; };
  t.after(() => {
    executor.execute = originalExecute;
    scheduler.runScheduledBabysit = originalBabysit;
  });

  await scheduler.runScheduledTask({});
  await scheduler.runScheduledTask({ babysit: { enabled: false } });
  assert.equal(scans, 0);
  await scheduler.runScheduledTask({ babysit: { enabled: true } });
  assert.equal(scans, 1);
  assert.equal(scheduler.phase, null);
});

test('maxExecutionMs is off unless SDG_MAX_EXECUTION_MINUTES is whole minutes', (t) => {
  useMaxExecutionMinutes(t, 'abc');
  assert.equal(maxExecutionMs(), 0);
  process.env.SDG_MAX_EXECUTION_MINUTES = '090';
  assert.equal(maxExecutionMs(), 90 * 60 * 1000);
});

test('maxExecutionMs ignores whitespace around SDG_MAX_EXECUTION_MINUTES', (t) => {
  useMaxExecutionMinutes(t, ' 45 ');
  assert.equal(maxExecutionMs(), 45 * 60 * 1000);
  process.env.SDG_MAX_EXECUTION_MINUTES = '30\n';
  assert.equal(maxExecutionMs(), 30 * 60 * 1000);
  assert.equal(invalidMaxExecutionMinutes(), null);
});

test('invalidMaxExecutionMinutes reports only a set value that is not whole minutes', (t) => {
  useMaxExecutionMinutes(t, '1h');
  assert.equal(invalidMaxExecutionMinutes(), '1h');
  process.env.SDG_MAX_EXECUTION_MINUTES = '-5';
  assert.equal(invalidMaxExecutionMinutes(), '-5');
  process.env.SDG_MAX_EXECUTION_MINUTES = '2.5';
  assert.equal(invalidMaxExecutionMinutes(), '2.5');
  for (const value of ['', '   ', '0', '90']) {
    process.env.SDG_MAX_EXECUTION_MINUTES = value;
    assert.equal(invalidMaxExecutionMinutes(), null, `"${value}" is valid or unset`);
  }
  delete process.env.SDG_MAX_EXECUTION_MINUTES;
  assert.equal(invalidMaxExecutionMinutes(), null);
});

function captureLogs(t) {
  const calls = [];
  for (const level of ['info', 'warn']) {
    const original = logger[level];
    logger[level] = (message, meta) => calls.push({ level, message, meta });
    t.after(() => { logger[level] = original; });
  }
  return calls;
}

test('start warns when SDG_MAX_EXECUTION_MINUTES is set but not whole minutes', (t) => {
  useHeartbeatFile(t, path.join(tmpDir(t), 'heartbeat.json'));
  useMaxExecutionMinutes(t, '2h');
  const calls = captureLogs(t);
  t.after(() => scheduler.stop());

  assert.equal(scheduler.start({ schedule: { enabled: true, cron: '0 0 1 1 *' }, general: {} }), true);
  const started = calls.find(c => c.message === 'Scheduler started');
  assert.equal(started.meta.maxExecutionMinutes, 'off');
  const warning = calls.find(c => c.level === 'warn' && /SDG_MAX_EXECUTION_MINUTES/.test(c.message));
  assert.ok(warning, 'an invalid limit is reported');
  assert.equal(warning.meta.value, '2h');
});

test('start logs the active execution limit without a warning', (t) => {
  useHeartbeatFile(t, path.join(tmpDir(t), 'heartbeat.json'));
  useMaxExecutionMinutes(t, '120');
  const calls = captureLogs(t);
  t.after(() => scheduler.stop());

  assert.equal(scheduler.start({ schedule: { enabled: true, cron: '0 0 1 1 *' }, general: {} }), true);
  assert.equal(calls.find(c => c.message === 'Scheduler started').meta.maxExecutionMinutes, 120);
  assert.equal(calls.filter(c => c.level === 'warn').length, 0);
});

test('start writes a heartbeat before the first tick', (t) => {
  const file = path.join(tmpDir(t), 'heartbeat.json');
  useHeartbeatFile(t, file);
  t.after(() => scheduler.stop());

  assert.equal(scheduler.start({ schedule: { enabled: true, cron: '0 0 1 1 *' }, general: {} }), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
});

// Runs scripts/health-check.sh against a stub systemctl that records every
// call and, unless `active` is false, reports the service as active.
// `heartbeat` is where the stale/fresh heartbeat is written, `dotenv` the
// app's .env contents and `env` extra variables for the script.
// `heartbeatFile` is passed as SDG_HEARTBEAT_FILE (relative to `dir` for the
// written heartbeat) and `cwd` is the script's working directory.
function runHealthCheck(t, { heartbeatAgeMinutes, maxAge, active = true, restartExitCode = 0, dir = tmpDir(t), heartbeatFile, heartbeat = path.join(dir, heartbeatFile ?? path.join('data', 'scheduler-heartbeat.json')), dotenv, env: extraEnv = {}, cwd }) {
  const bin = path.join(dir, 'bin');
  const calls = path.join(dir, 'systemctl-calls');
  fs.mkdirSync(bin, { recursive: true });
  const isActive = active ? 'exit 0' : 'exit 3';
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/bash\necho "$*" >> "${calls}"\n[ "$1" = show ] && echo 4242\n[ "$1" = is-active ] && ${isActive}\n[ "$1" = restart ] && exit ${restartExitCode}\nexit 0\n`, { mode: 0o755 });
  // sleep after a restart is not worth waiting for in a test
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });

  if (dotenv !== undefined) fs.writeFileSync(path.join(dir, '.env'), dotenv);
  if (heartbeatAgeMinutes !== undefined) {
    fs.mkdirSync(path.dirname(heartbeat), { recursive: true });
    fs.writeFileSync(heartbeat, '{}');
    const mtime = new Date(Date.now() - heartbeatAgeMinutes * 60 * 1000);
    fs.utimesSync(heartbeat, mtime, mtime);
  }

  const env = { PATH: `${bin}:${process.env.PATH}`, SDG_APP_DIR: dir, ...extraEnv };
  if (maxAge !== undefined) env.HEARTBEAT_MAX_AGE_MINUTES = String(maxAge);
  if (heartbeatFile !== undefined) env.SDG_HEARTBEAT_FILE = heartbeatFile;
  const { status } = spawnSync('bash', [HEALTH_CHECK], { env, cwd });

  return {
    status,
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [],
    log: fs.readFileSync(path.join(dir, 'logs', 'health-check.log'), 'utf8')
  };
}

test('health-check restarts a running service whose heartbeat is older than the limit', (t) => {
  const { calls, log } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge: 90 });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /heartbeat is 120 minutes old/);
});

test('health-check resolves a relative SDG_HEARTBEAT_FILE against the install directory, not its working directory', (t) => {
  // cron starts the script in the user's home directory, not the install
  const { calls, log } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge: 90, heartbeatFile: 'run/heartbeat.json', cwd: tmpDir(t) });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /heartbeat is 120 minutes old/);
  assert.doesNotMatch(log, /No scheduler heartbeat/);
});

test('health-check drops whitespace around a relative SDG_HEARTBEAT_FILE, as the scheduler does', (t) => {
  const dir = tmpDir(t);
  const { calls, log } = runHealthCheck(t, {
    dir, heartbeatAgeMinutes: 120, maxAge: 90,
    heartbeat: path.join(dir, 'run', 'heartbeat.json'),
    env: { SDG_HEARTBEAT_FILE: ' run/heartbeat.json ' }
  });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /heartbeat is 120 minutes old/);
});

test('health-check keeps the default heartbeat for a blank SDG_HEARTBEAT_FILE, as the scheduler does', (t) => {
  const { calls, log } = runHealthCheck(t, {
    heartbeatAgeMinutes: 120, maxAge: 90,
    env: { SDG_HEARTBEAT_FILE: '   ' }
  });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /heartbeat is 120 minutes old/);
});

test('health-check leaves a running service with a fresh heartbeat alone', (t) => {
  const { calls } = runHealthCheck(t, { heartbeatAgeMinutes: 10, maxAge: 90 });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
});

test('health-check skips the hang check unless HEARTBEAT_MAX_AGE_MINUTES is set', (t) => {
  const { calls } = runHealthCheck(t, { heartbeatAgeMinutes: 600 });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
});

test('health-check does not restart when no heartbeat has been written yet', (t) => {
  const { calls, log } = runHealthCheck(t, { maxAge: 90 });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  assert.match(log, /No scheduler heartbeat/);
});

// The service reads SDG_HEARTBEAT_FILE from .env through dotenv; cron runs the
// health check without it, so the script has to read the same file
test('health-check finds a heartbeat moved by SDG_HEARTBEAT_FILE in the app .env', (t) => {
  const dir = tmpDir(t);
  const heartbeat = path.join(dir, 'elsewhere', 'tick.json');
  const { calls, log } = runHealthCheck(t, {
    dir,
    heartbeat,
    heartbeatAgeMinutes: 120,
    maxAge: 90,
    dotenv: `GITHUB_TOKEN=ghp_x\n# SDG_HEARTBEAT_FILE=/nowhere.json\nexport SDG_HEARTBEAT_FILE="${heartbeat}"\n`
  });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /heartbeat is 120 minutes old/);
});

test('health-check reads an unquoted .env value without its comment or trailing spaces', (t) => {
  const dir = tmpDir(t);
  const heartbeat = path.join(dir, 'elsewhere', 'tick.json');
  const { calls } = runHealthCheck(t, {
    dir,
    heartbeat,
    heartbeatAgeMinutes: 120,
    maxAge: 90,
    dotenv: `SDG_HEARTBEAT_FILE = ${heartbeat}   # moved off the data volume\r\n`
  });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
});

test('health-check resolves a relative SDG_HEARTBEAT_FILE against the app directory', (t) => {
  const dir = tmpDir(t);
  const { calls } = runHealthCheck(t, {
    dir,
    heartbeat: path.join(dir, 'run', 'tick.json'),
    heartbeatAgeMinutes: 120,
    maxAge: 90,
    dotenv: "SDG_HEARTBEAT_FILE='run/tick.json'\n"
  });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
});

test('health-check prefers SDG_HEARTBEAT_FILE from the environment over .env', (t) => {
  const dir = tmpDir(t);
  const heartbeat = path.join(dir, 'from-env.json');
  const { calls, log } = runHealthCheck(t, {
    dir,
    heartbeat,
    heartbeatAgeMinutes: 10,
    maxAge: 90,
    dotenv: `SDG_HEARTBEAT_FILE=${path.join(dir, 'missing.json')}\n`,
    env: { SDG_HEARTBEAT_FILE: heartbeat }
  });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  assert.doesNotMatch(log, /No scheduler heartbeat/);
});

test('health-check keeps the default heartbeat when .env does not set one', (t) => {
  const { calls } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge: 90, dotenv: 'LOG_LEVEL=info\n' });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
});

// cron runs the health check without the service's .env, so a limit set only
// there must still turn the hang check on
test('health-check reads HEARTBEAT_MAX_AGE_MINUTES from the app .env', (t) => {
  const { calls, log } = runHealthCheck(t, {
    heartbeatAgeMinutes: 120,
    dotenv: 'GITHUB_TOKEN=ghp_x\nexport HEARTBEAT_MAX_AGE_MINUTES="90"  \n'
  });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /\(limit 90,/);
});

test('health-check leaves a fresh heartbeat alone under a limit from the app .env', (t) => {
  const { calls } = runHealthCheck(t, {
    heartbeatAgeMinutes: 10,
    dotenv: 'HEARTBEAT_MAX_AGE_MINUTES=90 # three ticks of */30\n'
  });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
});

test('health-check prefers HEARTBEAT_MAX_AGE_MINUTES from the environment over .env', (t) => {
  const { calls, log } = runHealthCheck(t, {
    heartbeatAgeMinutes: 120,
    maxAge: 180,
    dotenv: 'HEARTBEAT_MAX_AGE_MINUTES=90\n'
  });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  assert.doesNotMatch(log, /minutes old/);
});

test('health-check keeps an empty HEARTBEAT_MAX_AGE_MINUTES in the environment over .env', (t) => {
  const { calls } = runHealthCheck(t, {
    heartbeatAgeMinutes: 600,
    maxAge: '',
    dotenv: 'HEARTBEAT_MAX_AGE_MINUTES=90\n'
  });
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
});

test('health-check logs and ignores a non-numeric limit from the app .env', (t) => {
  const { calls, log, status } = runHealthCheck(t, {
    heartbeatAgeMinutes: 600,
    dotenv: 'HEARTBEAT_MAX_AGE_MINUTES=1h\n'
  });
  assert.equal(status, 0);
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  assert.match(log, /Ignoring HEARTBEAT_MAX_AGE_MINUTES=1h/);
});

test('health-check reads a limit with a leading zero as decimal', (t) => {
  const { calls, log, status } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge: '090' });
  assert.equal(status, 0);
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /\(limit 90,/);
});

test('health-check ignores whitespace around the limit', (t) => {
  for (const maxAge of [' 90', '90 ', '\t90\n']) {
    const { calls, log, status } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge });
    assert.equal(status, 0);
    assert.ok(calls.includes('restart sure-daily-github'), `${JSON.stringify(maxAge)}: ${calls.join('\n')}`);
    assert.match(log, /\(limit 90,/);
    assert.doesNotMatch(log, /Ignoring HEARTBEAT_MAX_AGE_MINUTES/);
  }
});

test('health-check treats a whitespace-only limit as unset without a warning', (t) => {
  const { calls, log, status } = runHealthCheck(t, { heartbeatAgeMinutes: 600, maxAge: '  ' });
  assert.equal(status, 0);
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  assert.doesNotMatch(log, /Ignoring HEARTBEAT_MAX_AGE_MINUTES/);
});

// Bash arithmetic wraps at 64 bits: 2^64 + 1 would read as a 1-minute limit,
// and 153722867280912931 minutes overflows to a negative number of seconds
for (const maxAge of ['18446744073709551617', '153722867280912931', '99999999999999999999']) {
  test(`health-check does not restart a healthy service for a huge limit (${maxAge})`, (t) => {
    const { calls, status } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge });
    assert.equal(status, 0);
    assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  });
}

test('health-check does not count leading zeros toward the huge-limit cap', (t) => {
  const { calls, log } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge: '0000000000090' });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /\(limit 90,/);
});

test('health-check does not restart again when the last hang restart left the heartbeat stale', (t) => {
  const dir = tmpDir(t);
  const first = runHealthCheck(t, { dir, heartbeatAgeMinutes: 120, maxAge: 90 });
  assert.ok(first.calls.includes('restart sure-daily-github'), first.calls.join('\n'));

  // The restarted service never rewrote the heartbeat (e.g. it cannot write it)
  fs.rmSync(path.join(dir, 'systemctl-calls'));
  const second = runHealthCheck(t, { dir, heartbeatAgeMinutes: 150, maxAge: 90 });
  assert.equal(second.status, 0);
  assert.ok(!second.calls.some(c => c.startsWith('restart')), second.calls.join('\n'));
  assert.match(second.log, /was not refreshed after the hang restart.*Not restarting again/);
});

test('health-check restarts a hang again once the heartbeat was refreshed after the last restart', (t) => {
  const dir = tmpDir(t);
  runHealthCheck(t, { dir, heartbeatAgeMinutes: 120, maxAge: 90 });
  // The previous restart was followed by a fresh heartbeat, which then went stale again
  const marker = path.join(dir, 'logs', 'health-check-hang-restart');
  const old = new Date(Date.now() - 300 * 60 * 1000);
  fs.utimesSync(marker, old, old);

  fs.rmSync(path.join(dir, 'systemctl-calls'));
  const { calls } = runHealthCheck(t, { dir, heartbeatAgeMinutes: 120, maxAge: 90 });
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
});

test('health-check ignores a non-numeric limit and exits cleanly', (t) => {
  const { calls, log, status } = runHealthCheck(t, { heartbeatAgeMinutes: 600, maxAge: 'abc' });
  assert.equal(status, 0);
  assert.ok(!calls.some(c => c.startsWith('restart')), calls.join('\n'));
  assert.match(log, /Ignoring HEARTBEAT_MAX_AGE_MINUTES=abc/);
});

test('health-check exits 1 when the service does not come back after a restart', (t) => {
  const { calls, log, status } = runHealthCheck(t, { active: false });
  assert.equal(status, 1);
  assert.ok(calls.includes('restart sure-daily-github'), calls.join('\n'));
  assert.match(log, /Failed to restart service/);
});

test('health-check reports a failed restart even when the old service remains active', (t) => {
  const { calls, log, status } = runHealthCheck(t, {
    heartbeatAgeMinutes: 120, maxAge: 90, restartExitCode: 1
  });
  assert.equal(status, 1);
  assert.equal(calls.filter(c => c === 'restart sure-daily-github').length, 1);
  assert.equal(calls.filter(c => c === 'is-active --quiet sure-daily-github').length, 1);
  assert.match(log, /Failed to restart service/);
  assert.doesNotMatch(log, /Service restarted successfully/);
});

test('health-check reports a failed restart for a stopped service', (t) => {
  const { calls, log, status } = runHealthCheck(t, { active: false, restartExitCode: 4 });
  assert.equal(status, 1);
  assert.equal(calls.filter(c => c === 'restart sure-daily-github').length, 1);
  assert.equal(calls.filter(c => c === 'is-active --quiet sure-daily-github').length, 1);
  assert.match(log, /Failed to restart service/);
  assert.doesNotMatch(log, /Service restarted successfully/);
});

test('health-check confirms a successful restart of a hung service', (t) => {
  const { calls, log, status } = runHealthCheck(t, { heartbeatAgeMinutes: 120, maxAge: 90 });
  assert.equal(status, 0);
  assert.equal(calls.filter(c => c === 'restart sure-daily-github').length, 1);
  assert.equal(calls.filter(c => c === 'is-active --quiet sure-daily-github').length, 2);
  assert.match(log, /Service restarted successfully/);
  assert.doesNotMatch(log, /Failed to restart service/);
});

test('a tick still runs the execution when the heartbeat cannot be written', async (t) => {
  const dir = tmpDir(t);
  // A file where the heartbeat's directory should be
  fs.writeFileSync(path.join(dir, 'blocker'), '');
  useHeartbeatFile(t, path.join(dir, 'blocker', 'heartbeat.json'));
  const original = executor.execute;
  let executed = false;
  executor.execute = async () => { executed = true; return { success: true }; };
  t.after(() => { executor.execute = original; });

  assert.deepEqual(await scheduler.runScheduledTask({}), { success: true });
  assert.ok(executed);
});
