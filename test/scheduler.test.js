import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import scheduler, { scheduleTimezone } from '../src/core/scheduler.js';
import executor from '../src/core/executor.js';
import babysitter from '../src/core/babysitter.js';
import logger from '../src/utils/logger.js';
import cron from 'node-cron';
import { createOctokit } from '../src/github/octokit.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Ticks write a heartbeat; keep it out of the project's data/ directory
const heartbeatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-scheduler-'));
process.env.SDG_HEARTBEAT_FILE = path.join(heartbeatDir, 'heartbeat.json');
test.after(() => fs.rmSync(heartbeatDir, { recursive: true, force: true }));

test('runScheduledTask skips a tick while the previous execution is in flight', async () => {
  const original = executor.execute;
  let calls = 0;
  let release;
  executor.execute = () => {
    calls++;
    return new Promise(resolve => { release = () => resolve({ success: true }); });
  };

  try {
    const first = scheduler.runScheduledTask({});
    const second = await scheduler.runScheduledTask({});
    assert.deepEqual(second, { skipped: true });
    assert.equal(calls, 1);

    release();
    assert.deepEqual(await first, { success: true });

    // Guard is released once the execution finishes
    const third = scheduler.runScheduledTask({});
    release();
    await third;
    assert.equal(calls, 2);
  } finally {
    executor.execute = original;
  }
});

test('runScheduledTask releases the guard when execution throws', async () => {
  const original = executor.execute;
  executor.execute = async () => { throw new Error('boom'); };

  try {
    const result = await scheduler.runScheduledTask({});
    assert.deepEqual(result, { success: false, error: 'boom' });
    assert.equal(scheduler.executing, false);
  } finally {
    executor.execute = original;
  }
});

test('runScheduledTask runs a babysit scan after the execution only when babysit is enabled', async (t) => {
  const originalExecute = executor.execute;
  const originalBabysit = babysitter.execute;
  const order = [];
  executor.execute = async () => { order.push('execute'); return { success: true }; };
  babysitter.execute = async () => { order.push('babysit'); return { success: true, summary: { failed: 0 } }; };
  t.after(() => {
    executor.execute = originalExecute;
    babysitter.execute = originalBabysit;
  });

  assert.deepEqual(await scheduler.runScheduledTask({}), { success: true });
  assert.deepEqual(await scheduler.runScheduledTask({ babysit: { enabled: false } }), { success: true });
  assert.deepEqual(order, ['execute', 'execute']);

  assert.deepEqual(await scheduler.runScheduledTask({ babysit: { enabled: true } }), { success: true });
  assert.deepEqual(order, ['execute', 'execute', 'execute', 'babysit']);
});

test('a failing babysit scan does not change the scheduled execution result', async (t) => {
  const originalExecute = executor.execute;
  const originalBabysit = babysitter.execute;
  executor.execute = async () => ({ success: true });
  babysitter.execute = async () => { throw new Error('engine exploded'); };
  t.after(() => {
    executor.execute = originalExecute;
    babysitter.execute = originalBabysit;
  });

  assert.deepEqual(await scheduler.runScheduledTask({ babysit: { enabled: true } }), { success: true });
  assert.equal(scheduler.executing, false);
});

for (const fails of [false, true]) {
  test(`ticks cannot overlap a babysit scan and resume after it ${fails ? 'fails' : 'succeeds'}`, async (t) => {
    const originalExecute = executor.execute;
    const originalBabysit = babysitter.execute;
    const result = { success: true, summary: { successful: 1 } };
    let executions = 0;
    let scans = 0;
    let finishScan;
    let notifyStarted;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    executor.execute = async () => { executions++; return result; };
    babysitter.execute = () => {
      scans++;
      return new Promise((resolve, reject) => {
        finishScan = () => fails ? reject(new Error('scan failed')) : resolve({ success: true });
        notifyStarted();
      });
    };
    const config = { babysit: { enabled: true } };
    let tick;
    t.after(async () => {
      // Settle an in-flight scan even if an assertion fails.
      finishScan?.();
      await tick;
      executor.execute = originalExecute;
      babysitter.execute = originalBabysit;
    });

    tick = scheduler.runScheduledTask(config);
    await started;
    assert.equal(scheduler.executing, true, 'the guard must cover the babysit phase too');
    const startedAt = scheduler.executionStartedAt;
    assert.equal(typeof startedAt, 'number');
    assert.deepEqual(await scheduler.runScheduledTask(config), { skipped: true });
    assert.equal(executions, 1, 'a skipped tick must not start another execution');
    assert.equal(scans, 1, 'a skipped tick must not start another scan');
    assert.equal(scheduler.executionStartedAt, startedAt);

    finishScan();
    assert.equal(await tick, result, 'the scan outcome must not replace the execution result');
    assert.equal(scheduler.executing, false);
    assert.equal(scheduler.executionStartedAt, null);

    // The next tick must be allowed to execute and scan again.
    const resumed = new Promise(resolve => { notifyStarted = resolve; });
    tick = scheduler.runScheduledTask(config);
    await resumed;
    assert.equal(executions, 2);
    assert.equal(scans, 2);
    finishScan();
    assert.equal(await tick, result);
    assert.equal(scheduler.executing, false);
    assert.equal(scheduler.executionStartedAt, null);
  });
}

test('GitHub requests are aborted after GITHUB_REQUEST_TIMEOUT_MS', async () => {
  // Server accepts connections but never responds
  const server = http.createServer(() => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  process.env.GITHUB_REQUEST_TIMEOUT_MS = '200';
  try {
    const octokit = createOctokit({ baseUrl: `http://127.0.0.1:${port}`, retry: { retries: 0 } });
    const started = Date.now();
    await assert.rejects(octokit.request('GET /user'));
    assert.ok(Date.now() - started < 5000, 'request should be aborted quickly');
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
    server.closeAllConnections();
    server.close();
  }
});

test('handleShutdown stops the scheduler and exits when no babysit scan is running', (t) => {
  const originalRunning = babysitter.isRunning;
  babysitter.isRunning = () => false;
  t.after(() => { babysitter.isRunning = originalRunning; });

  let stopped = false;
  scheduler.task = { stop: () => { stopped = true; } };
  scheduler.running = true;
  const exits = [];

  assert.equal(scheduler.handleShutdown('SIGTERM', { exit: code => exits.push(code) }), true);
  assert.equal(stopped, true);
  assert.equal(scheduler.isRunning(), false);
  assert.deepEqual(exits, [0]);
});

test('handleShutdown leaves the exit to an in-flight babysit scan', (t) => {
  const originalRunning = babysitter.isRunning;
  babysitter.isRunning = () => true;
  t.after(() => { babysitter.isRunning = originalRunning; });

  scheduler.task = { stop: () => {} };
  scheduler.running = true;
  const exits = [];

  assert.equal(scheduler.handleShutdown('SIGINT', { exit: code => exits.push(code) }), false);
  assert.equal(scheduler.isRunning(), false);
  assert.deepEqual(exits, []);

  // A repeated signal still defers to the babysit scan
  assert.equal(scheduler.handleShutdown('SIGINT', { exit: code => exits.push(code) }), false);
  assert.deepEqual(exits, []);
});

test('handleShutdown waits for an in-flight execution and exits once it finishes', async (t) => {
  const originalRunning = babysitter.isRunning;
  const originalExecute = executor.execute;
  const originalBabysit = babysitter.execute;
  babysitter.isRunning = () => false;
  let release;
  executor.execute = () => new Promise(resolve => { release = () => resolve({ success: true }); });
  let babysitCalls = 0;
  babysitter.execute = async () => { babysitCalls++; return { success: true }; };
  t.after(() => {
    babysitter.isRunning = originalRunning;
    executor.execute = originalExecute;
    babysitter.execute = originalBabysit;
  });

  scheduler.task = { stop: () => {} };
  scheduler.running = true;
  const exits = [];

  const tick = scheduler.runScheduledTask({ babysit: { enabled: true } });
  assert.equal(scheduler.handleShutdown('SIGTERM', { exit: code => exits.push(code) }), false);
  assert.equal(scheduler.isRunning(), false);
  assert.deepEqual(exits, []);

  release();
  assert.deepEqual(await tick, { success: true });
  assert.deepEqual(exits, [0]);
  // The babysit scan that would follow the execution is skipped on shutdown
  assert.equal(babysitCalls, 0);
  assert.equal(scheduler.pendingExit, null);
});

test('a second signal exits at once while an execution is still in flight', async (t) => {
  const originalRunning = babysitter.isRunning;
  const originalExecute = executor.execute;
  babysitter.isRunning = () => false;
  let release;
  executor.execute = () => new Promise(resolve => { release = () => resolve({ success: true }); });
  t.after(() => {
    babysitter.isRunning = originalRunning;
    executor.execute = originalExecute;
  });

  const exits = [];
  const tick = scheduler.runScheduledTask({});
  assert.equal(scheduler.handleShutdown('SIGINT', { exit: code => exits.push(code) }), false);
  assert.equal(scheduler.handleShutdown('SIGINT', { exit: code => exits.push(code) }), true);
  assert.deepEqual(exits, [0]);

  // The finished execution does not exit a second time
  release();
  await tick;
  assert.deepEqual(exits, [0]);
});

test('installSignalHandlers handles SIGINT and SIGTERM until removed', (t) => {
  const originalRunning = babysitter.isRunning;
  babysitter.isRunning = () => false;
  t.after(() => { babysitter.isRunning = originalRunning; });

  const exits = [];
  const before = { SIGINT: process.listenerCount('SIGINT'), SIGTERM: process.listenerCount('SIGTERM') };
  const remove = scheduler.installSignalHandlers({ exit: code => exits.push(code) });
  try {
    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGTERM', 'SIGTERM');
    assert.deepEqual(exits, [0, 0]);
  } finally {
    remove();
  }
  assert.equal(process.listenerCount('SIGINT'), before.SIGINT);
  assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM);
});

test('babysitter.isRunning reflects whether a scan holds the lock', () => {
  assert.equal(babysitter.isRunning(), false);
  babysitter.lock = { release() {} };
  try {
    assert.equal(babysitter.isRunning(), true);
  } finally {
    babysitter.lock = null;
  }
});

// Replaces node-cron's schedule() with a recorder, so start() can be checked
// without a real timer firing; the scheduler is stopped after the test
function stubCronSchedule(t) {
  const original = cron.schedule;
  const scheduled = [];
  cron.schedule = (expression, callback, options) => {
    const task = { stopped: false, stop() { this.stopped = true; } };
    scheduled.push({ expression, callback, options, task });
    return task;
  };
  t.after(() => {
    if (scheduler.isRunning()) scheduler.stop();
    cron.schedule = original;
  });
  return scheduled;
}

function blockedHeartbeat(t) {
  const dir = fs.mkdtempSync(path.join(heartbeatDir, 'blocked-'));
  const parent = path.join(dir, 'parent');
  const file = path.join(parent, 'heartbeat.json');
  fs.writeFileSync(parent, 'not a directory');
  const previous = process.env.SDG_HEARTBEAT_FILE;
  process.env.SDG_HEARTBEAT_FILE = file;
  t.after(() => { process.env.SDG_HEARTBEAT_FILE = previous; });
  return {
    file,
    repair() {
      fs.unlinkSync(parent);
      fs.mkdirSync(parent);
    }
  };
}

test('scheduler starts despite a heartbeat failure and recovers on the next cron tick', async (t) => {
  const scheduled = stubCronSchedule(t);
  const heartbeat = blockedHeartbeat(t);
  const config = { schedule: { enabled: true, cron: '0 9 * * *' }, general: {} };
  const result = { success: true, summary: { successful: 1 } };
  let executions = 0;
  t.mock.method(executor, 'execute', async (received) => {
    assert.equal(received, config);
    executions++;
    return result;
  });

  assert.equal(scheduler.start(config), true);
  assert.equal(scheduler.isRunning(), true);
  assert.equal(scheduled.length, 1);
  assert.equal(fs.existsSync(heartbeat.file), false);

  assert.equal(await scheduled[0].callback(), result);
  assert.equal(executions, 1, 'a failed heartbeat must not prevent execution');
  assert.equal(scheduler.executing, false);
  assert.equal(scheduler.executionStartedAt, null);

  heartbeat.repair();
  assert.equal(await scheduled[0].callback(), result);
  assert.equal(executions, 2);
  const recorded = JSON.parse(fs.readFileSync(heartbeat.file, 'utf8'));
  assert.equal(recorded.pid, process.pid);
  assert.ok(Number.isFinite(Date.parse(recorded.lastTickAt)));
  assert.deepEqual(fs.readdirSync(path.dirname(heartbeat.file)), ['heartbeat.json']);
});

test('failed overlap heartbeats preserve the execution guard and recover without a second execution', async (t) => {
  const heartbeat = blockedHeartbeat(t);
  const previousLimit = process.env.SDG_MAX_EXECUTION_MINUTES;
  process.env.SDG_MAX_EXECUTION_MINUTES = '0';
  t.after(() => {
    if (previousLimit === undefined) delete process.env.SDG_MAX_EXECUTION_MINUTES;
    else process.env.SDG_MAX_EXECUTION_MINUTES = previousLimit;
  });
  let release;
  let executions = 0;
  t.mock.method(executor, 'execute', () => {
    executions++;
    return new Promise(resolve => { release = resolve; });
  });
  const first = scheduler.runScheduledTask({});
  const startedAt = scheduler.executionStartedAt;
  try {
    assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
    assert.equal(fs.existsSync(heartbeat.file), false);
    assert.equal(scheduler.executing, true);
    assert.equal(scheduler.executionStartedAt, startedAt);

    heartbeat.repair();
    assert.deepEqual(await scheduler.runScheduledTask({}), { skipped: true });
    assert.equal(JSON.parse(fs.readFileSync(heartbeat.file, 'utf8')).pid, process.pid);
    assert.equal(executions, 1);
    assert.equal(scheduler.executing, true);
    assert.equal(scheduler.executionStartedAt, startedAt);
  } finally {
    release({ success: true });
    await first;
  }
  assert.equal(scheduler.executing, false);
  assert.equal(scheduler.executionStartedAt, null);
});

test('start schedules nothing when the schedule is disabled or missing', (t) => {
  const scheduled = stubCronSchedule(t);

  assert.equal(scheduler.start({ schedule: { enabled: false, cron: '0 9 * * *' }, general: {} }), false);
  assert.equal(scheduler.start({ general: {} }), false);
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduled.length, 0);
});

test('start rejects an invalid cron expression and stays stopped', (t) => {
  const scheduled = stubCronSchedule(t);

  assert.throws(
    () => scheduler.start({ schedule: { enabled: true, cron: 'every morning' }, general: {} }),
    /Invalid cron expression: every morning/
  );
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduler.task, null);
  assert.equal(scheduled.length, 0);
});

test('start refuses a second schedule while running and can start again after stop', (t) => {
  const scheduled = stubCronSchedule(t);
  const cfg = { schedule: { enabled: true, cron: '0 9 * * *' }, general: {} };

  assert.equal(scheduler.start(cfg), true);
  assert.equal(scheduler.isRunning(), true);
  assert.equal(scheduler.start(cfg), false);
  assert.equal(scheduled.length, 1, 'a second start must not add another cron task');

  assert.equal(scheduler.stop(), true);
  assert.equal(scheduled[0].task.stopped, true);
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduler.task, null);
  assert.equal(scheduler.stop(), false, 'stopping twice is a no-op');

  assert.equal(scheduler.start(cfg), true);
  assert.equal(scheduled.length, 2);
});

test('start fires in schedule.timezone, then general.timezone, then UTC', (t) => {
  const scheduled = stubCronSchedule(t);
  const cases = [
    [{ timezone: 'Asia/Manila' }, { timezone: 'Europe/Berlin' }, 'Asia/Manila'],
    [{}, { timezone: 'Europe/Berlin' }, 'Europe/Berlin'],
    [{}, {}, 'UTC']
  ];

  for (const [schedule, general, expected] of cases) {
    assert.equal(scheduler.start({ schedule: { enabled: true, cron: '*/30 * * * *', ...schedule }, general }), true);
    scheduler.stop();
    assert.equal(scheduled.at(-1).options.timezone, expected);
    assert.equal(scheduled.at(-1).expression, '*/30 * * * *');
  }
});

test('each cron tick runs a scheduled execution with the started config', async (t) => {
  const scheduled = stubCronSchedule(t);
  const originalExecute = executor.execute;
  const seen = [];
  executor.execute = async (cfg) => { seen.push(cfg); return { success: true }; };
  t.after(() => { executor.execute = originalExecute; });
  const cfg = { schedule: { enabled: true, cron: '0 9 * * *' }, general: {} };

  assert.equal(scheduler.start(cfg), true);
  assert.deepEqual(await scheduled[0].callback(), { success: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], cfg);
});

// docs/SCHEDULER_SETUP.md promises nothing is created on start: a restart
// (health check, deploy) must not add an execution outside the cron schedule
test('start runs no execution before the first cron tick', async (t) => {
  const scheduled = stubCronSchedule(t);
  const originalExecute = executor.execute;
  let calls = 0;
  executor.execute = async () => { calls++; return { success: true }; };
  t.after(() => { executor.execute = originalExecute; });

  assert.equal(scheduler.start({ schedule: { enabled: true, cron: '*/30 * * * *' }, general: {} }), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);

  await scheduled[0].callback();
  assert.equal(calls, 1);
});

test('runScheduledTask returns a locked or failed execution result unchanged', async (t) => {
  const originalExecute = executor.execute;
  const originalBabysit = babysitter.execute;
  let babysitRuns = 0;
  babysitter.execute = async () => { babysitRuns++; return { success: true, summary: { failed: 0 } }; };
  t.after(() => {
    executor.execute = originalExecute;
    babysitter.execute = originalBabysit;
  });

  const locked = { success: false, locked: true, error: 'Run lock held by PID 1' };
  executor.execute = async () => locked;
  assert.equal(await scheduler.runScheduledTask({}), locked);

  const failed = { success: false, error: 'config gone' };
  executor.execute = async () => failed;
  assert.equal(await scheduler.runScheduledTask({ babysit: { enabled: true } }), failed);
  // The babysit scan is independent of the execution outcome
  assert.equal(babysitRuns, 1);
  assert.equal(scheduler.executing, false);
});

test('runScheduledTask logs repositories that failed in a completed execution', async (t) => {
  const originalExecute = executor.execute;
  const originalError = logger.error;
  const errors = [];
  logger.error = (message, meta) => { errors.push({ message, meta }); };
  t.after(() => {
    executor.execute = originalExecute;
    logger.error = originalError;
  });

  const partial = {
    success: true,
    results: [
      { owner: 'o', repo: 'ok', success: true },
      { owner: 'o', repo: 'bad', success: false, error: 'Not Found' }
    ],
    summary: { total: 2, successful: 1, previewed: 0, skipped: 0, failed: 1 }
  };
  executor.execute = async () => partial;
  assert.equal(await scheduler.runScheduledTask({}), partial);
  assert.deepEqual(errors, [{
    message: 'Scheduled task had failures',
    meta: { summary: partial.summary, failures: ['o/bad: Not Found'] }
  }]);

  // A run with no failed repositories logs no error
  errors.length = 0;
  executor.execute = async () => ({ success: true, results: [], summary: { total: 0, failed: 0 } });
  await scheduler.runScheduledTask({});
  assert.deepEqual(errors, []);
});

test('scheduleTimezone prefers schedule.timezone, then general.timezone, then UTC', () => {
  assert.equal(scheduleTimezone({ schedule: { timezone: 'Asia/Tokyo' }, general: { timezone: 'Europe/Berlin' } }), 'Asia/Tokyo');
  assert.equal(scheduleTimezone({ schedule: {}, general: { timezone: 'Europe/Berlin' } }), 'Europe/Berlin');
  assert.equal(scheduleTimezone({ schedule: {}, general: {} }), 'UTC');
  assert.equal(scheduleTimezone(undefined), 'UTC');
});

test('runScheduledBabysit logs a held run lock as a warning and failed scans as errors', async (t) => {
  const originalBabysit = babysitter.execute;
  const originalWarn = logger.warn;
  const originalError = logger.error;
  const logs = [];
  logger.warn = (message, meta) => logs.push({ level: 'warn', message, meta });
  logger.error = (message, meta) => logs.push({ level: 'error', message, meta });
  t.after(() => {
    babysitter.execute = originalBabysit;
    logger.warn = originalWarn;
    logger.error = originalError;
  });
  const cfg = { babysit: { enabled: true } };
  const scan = async (result) => {
    babysitter.execute = async () => result;
    logs.length = 0;
    assert.equal(await scheduler.runScheduledBabysit(cfg), result);
    return logs.map(({ level, message, meta }) => ({ level, message, meta }));
  };

  // A clean scan logs nothing
  assert.deepEqual(await scan({ success: true, summary: { failed: 0 } }), []);

  // Another process holding the lock is expected, not a failure
  const locked = { success: false, locked: true, error: 'Run lock held by PID 7' };
  assert.deepEqual(await scan(locked), [{
    level: 'warn',
    message: 'Another process holds the run lock, skipped babysit scan',
    meta: { error: 'Run lock held by PID 7' }
  }]);

  // A scan that failed outright, and one that finished with failed comments
  const failed = { success: false, error: 'GitHub authentication failed' };
  assert.deepEqual(await scan(failed), [{
    level: 'error',
    message: 'Scheduled babysit scan had failures',
    meta: { error: 'GitHub authentication failed', summary: undefined }
  }]);
  const partial = { success: true, summary: { prs: 2, failed: 1 } };
  assert.deepEqual(await scan(partial), [{
    level: 'error',
    message: 'Scheduled babysit scan had failures',
    meta: { error: undefined, summary: { prs: 2, failed: 1 } }
  }]);

  // A missing result is reported instead of throwing on result.locked
  assert.deepEqual(await scan(undefined), [{
    level: 'error',
    message: 'Scheduled babysit scan had failures',
    meta: { error: undefined, summary: undefined }
  }]);
});

test('runScheduledBabysit returns null without scanning when babysit is not enabled', async (t) => {
  const originalBabysit = babysitter.execute;
  let calls = 0;
  babysitter.execute = async () => { calls++; return { success: true }; };
  t.after(() => { babysitter.execute = originalBabysit; });

  assert.equal(await scheduler.runScheduledBabysit({}), null);
  assert.equal(await scheduler.runScheduledBabysit({ babysit: { enabled: false } }), null);
  assert.equal(calls, 0);
});
