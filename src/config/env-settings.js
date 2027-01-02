import { invalidLogLevel, invalidRetentionDays } from '../utils/logger.js';
import { invalidMaxExecutionMinutes } from '../utils/heartbeat.js';
import { invalidStaleMs } from '../utils/run-lock.js';
import { readRequestRetries } from '../github/octokit.js';

// Environment settings that are set but ignored (or capped) where they are
// read. Each of those reads warns only in the log of a later run, so a typo in
// .env would go unnoticed by `validate`, the command run after editing it.
// Returns one message per setting, with the value as written.
export function ignoredEnvSettings(env = process.env) {
  const messages = [];
  const quote = (value) => JSON.stringify(String(value));

  const level = invalidLogLevel(env.LOG_LEVEL);
  if (level !== null) {
    messages.push(`LOG_LEVEL ${quote(level)} is not error, warn, info or debug: logging at info`);
  }
  const retention = invalidRetentionDays(env.LOG_RETENTION_DAYS);
  if (retention !== null) {
    messages.push(`LOG_RETENTION_DAYS ${quote(retention)} is not a whole number of days: every daily log file is kept`);
  }
  const maxExecution = invalidMaxExecutionMinutes(env.SDG_MAX_EXECUTION_MINUTES);
  if (maxExecution !== null) {
    messages.push(`SDG_MAX_EXECUTION_MINUTES ${quote(maxExecution)} is not whole minutes: hung executions will not be detected`);
  }
  const stale = invalidStaleMs(env.SDG_RUN_LOCK_STALE_MS);
  if (stale !== null) {
    messages.push(`SDG_RUN_LOCK_STALE_MS ${quote(stale)} is not a positive whole number of milliseconds: using the 2-hour default`);
  }
  const { problem: retries } = readRequestRetries(env.GITHUB_REQUEST_RETRIES);
  if (retries !== null) {
    messages.push(`${retries} (set to ${quote(env.GITHUB_REQUEST_RETRIES)})`);
  }
  return messages;
}
