import cron from 'node-cron';
import logger from '../utils/logger.js';
import executor, { describeFailures } from './executor.js';
import babysitter from './babysitter.js';
import { writeHeartbeat, maxExecutionMs, invalidMaxExecutionMinutes } from '../utils/heartbeat.js';

const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM'];

// The timezone the cron fires in: schedule.timezone, else general.timezone,
// else UTC. Shared with `validate` so it reports the zone start() uses.
export function scheduleTimezone(cfg) {
  return cfg?.schedule?.timezone || cfg?.general?.timezone || 'UTC';
}

class Scheduler {
  constructor() {
    this.task = null;
    this.running = false;
    this.executing = false;
    this.executionStartedAt = null;
    // 'execution' or 'babysit' while a tick is in flight, else null. The hang
    // limit covers the whole tick, so the logs name which part is running.
    this.phase = null;
    // Set by a shutdown signal that arrived mid-execution; called once it ends
    this.pendingExit = null;
  }

  // Runs one scheduled execution, skipping the tick if the previous one is
  // still in flight so concurrent runs cannot race on the state files
  async runScheduledTask(config) {
    if (this.executing) {
      const startedAt = new Date(this.executionStartedAt).toISOString();
      const phase = this.phase;
      const limitMs = maxExecutionMs();
      if (limitMs > 0 && Date.now() - this.executionStartedAt > limitMs) {
        // A hung execution: withhold the heartbeat so the health check restarts
        // us. The limit spans the babysit scan too, so name the running phase:
        // a long but healthy scan here means the limit is set too low.
        logger.error('Previous execution exceeded SDG_MAX_EXECUTION_MINUTES, not refreshing the heartbeat', { startedAt, phase });
      } else {
        // A skipped tick still proves the timer fires
        writeHeartbeat();
        logger.warn('Previous execution still in progress, skipping this run', { startedAt, phase });
      }
      return { skipped: true };
    }

    writeHeartbeat();

    this.executing = true;
    this.executionStartedAt = Date.now();
    this.phase = 'execution';
    logger.info('Scheduled task triggered');
    try {
      const result = await executor.execute(config);
      if (result?.locked) {
        logger.warn('Another process holds the run lock, skipped this run', { error: result.error });
      } else if (!result?.success) {
        logger.error('Scheduled task failed', { error: result?.error });
      } else if (result.summary?.failed > 0) {
        // A completed run can still fail repositories; `run` exits non-zero for
        // it, so the scheduled run reports it at error level too
        logger.error('Scheduled task had failures', { summary: result.summary, failures: describeFailures(result.results) });
      }
      // A shutdown requested during the execution skips the babysit scan
      if (!this.pendingExit && config.babysit?.enabled) {
        this.phase = 'babysit';
        await this.runScheduledBabysit(config);
      }
      return result;
    } catch (error) {
      logger.error('Scheduled task failed', { error: error.message });
      return { success: false, error: error.message };
    } finally {
      this.executing = false;
      this.executionStartedAt = null;
      this.phase = null;
      if (this.pendingExit) {
        const exit = this.pendingExit;
        this.pendingExit = null;
        logger.info('Scheduled execution finished, exiting');
        exit(0);
      }
    }
  }

  // Opt-in babysit scan on the same cadence. Runs after the execution has
  // released the run lock, and its failures never affect the execution result.
  async runScheduledBabysit(config) {
    if (!config.babysit?.enabled) return null;
    try {
      const result = await babysitter.execute(config);
      if (result?.locked) {
        logger.warn('Another process holds the run lock, skipped babysit scan', { error: result.error });
      } else if (!result?.success || result.summary?.failed > 0) {
        logger.error('Scheduled babysit scan had failures', { error: result?.error, summary: result?.summary });
      }
      return result;
    } catch (error) {
      logger.error('Scheduled babysit scan failed', { error: error.message });
      return { success: false, error: error.message };
    }
  }

  start(config) {
    if (!config.schedule?.enabled) {
      logger.info('Scheduler is disabled in configuration');
      return false;
    }

    if (this.running) {
      logger.warn('Scheduler is already running');
      return false;
    }

    const cronExpression = config.schedule.cron;

    // Validate cron expression
    if (!cron.validate(cronExpression)) {
      logger.error('Invalid cron expression', { cron: cronExpression });
      throw new Error(`Invalid cron expression: ${cronExpression}`);
    }

    this.task = cron.schedule(cronExpression, () => this.runScheduledTask(config), {
      timezone: scheduleTimezone(config)
    });

    this.running = true;
    // A fresh heartbeat on start, so a health check right after a restart does
    // not read the hung process's old one and restart again before the first tick
    writeHeartbeat();
    logger.info('Scheduler started', {
      cron: cronExpression,
      timezone: scheduleTimezone(config),
      maxExecutionMinutes: maxExecutionMs() / 60000 || 'off'
    });
    // A typo here silently turns off hung-execution detection; say so once
    const invalidLimit = invalidMaxExecutionMinutes();
    if (invalidLimit !== null) {
      logger.warn('Ignoring SDG_MAX_EXECUTION_MINUTES (expected whole minutes); hung executions will not be detected', { value: invalidLimit });
    }

    return true;
  }

  stop() {
    if (!this.running || !this.task) {
      logger.warn('Scheduler is not running');
      return false;
    }

    this.task.stop();
    this.task = null;
    this.running = false;
    logger.info('Scheduler stopped');
    return true;
  }

  isRunning() {
    return this.running;
  }

  // Ctrl+C or a service stop (SIGTERM from systemd or pm2). A babysit scan in
  // flight has its own handlers that kill its detached engine and test process
  // groups, clean up and exit; exiting here first would orphan them.
  // An execution in flight is allowed to finish: exiting between creating an
  // issue or commit and recording it in the state file would repeat it on the
  // next run. A second signal while waiting exits at once.
  handleShutdown(signal, { exit = (code) => process.exit(code) } = {}) {
    if (this.running) {
      logger.info('Stopping scheduler', { signal });
      this.stop();
    }
    if (babysitter.isRunning()) {
      logger.info('Waiting for the babysit scan to stop', { signal });
      return false;
    }
    if (this.executing && !this.pendingExit) {
      logger.info('Waiting for the scheduled execution to finish', { signal });
      this.pendingExit = exit;
      return false;
    }
    this.pendingExit = null;
    exit(0);
    return true;
  }

  installSignalHandlers(options) {
    const handlers = SHUTDOWN_SIGNALS.map(signal => [signal, () => this.handleShutdown(signal, options)]);
    handlers.forEach(([signal, handler]) => process.on(signal, handler));
    return () => handlers.forEach(([signal, handler]) => process.off(signal, handler));
  }
}

export default new Scheduler();
