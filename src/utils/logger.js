import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
};

// Unknown values (e.g. "verbose") would otherwise compare against undefined and
// silence every log line, errors included
export function resolveLogLevel(value) {
  const level = String(value ?? '').trim().toLowerCase();
  return Object.hasOwn(LOG_LEVELS, level) ? level : 'info';
}

// The raw LOG_LEVEL when it is set but names no level, so the logger can warn
// that a typo ("deubg") is running at info; else null
export function invalidLogLevel(value) {
  const level = String(value ?? '').trim().toLowerCase();
  return level === '' || Object.hasOwn(LOG_LEVELS, level) ? null : value;
}

// Color escapes only help a terminal: under systemd, pm2, cron or a pipe they
// land in the captured output as literal "[36m" noise. A non-empty NO_COLOR
// (https://no-color.org) turns them off on a terminal too.
export function shouldUseColor(stream = process.stdout, env = process.env) {
  return Boolean(stream?.isTTY) && !env.NO_COLOR;
}

// Daily log files kept by LOG_RETENTION_DAYS (today included). Unset, zero or
// anything but a whole number keeps every file, as before; the latter is
// reported by invalidRetentionDays.
export function resolveRetentionDays(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const days = Number(text);
  return days >= 1 ? days : null;
}

// The raw LOG_RETENTION_DAYS when it is set but not whole days ("7d", "-3",
// "1.5"), so the logger can warn that old daily files are no longer pruned;
// else null. Zero is a documented way to keep every file, so it is valid.
export function invalidRetentionDays(value) {
  const text = String(value ?? '').trim();
  return text === '' || /^\d+$/.test(text) ? null : value;
}

// Only the logger's own YYYY-MM-DD.log files; systemd.log, cron.log and other
// files sharing the directory are never touched
const DAILY_LOG_FILE = /^(\d{4}-\d{2}-\d{2})\.log$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Logging is called from inside catch blocks, so it must never throw: an
// unwritable log directory (read-only mount, permissions, full disk) or
// unserializable meta falls back to console-only output instead of crashing
export class Logger {
  // `color` forces colored console output on or off; unset detects it per write
  constructor({ logDir = path.join(__dirname, '../../logs'), color } = {}) {
    this.logDir = logDir;
    this.color = color;
    this.fileErrorReported = false;
    this.fileErrorSince = null;
    this.lastPrunedDay = null;
    this.reportedInvalidLevel = null;
    this.reportedInvalidRetention = null;
    this.ensureLogDir();
  }

  // Deletes daily log files more than `days` days old. File names (and today)
  // are UTC dates, matching the names write() gives them. Never throws.
  pruneOldLogs(days, now = new Date()) {
    const cutoffDate = new Date(now.getTime() - (days - 1) * DAY_MS);
    // A retention so long (e.g. 999999999 days) that the cutoff falls outside
    // the Date range covers every possible file: keep them all instead of
    // letting toISOString() throw out of every log write
    if (Number.isNaN(cutoffDate.getTime())) return [];
    const cutoff = cutoffDate.toISOString().split('T')[0];
    let entries;
    try {
      entries = fs.readdirSync(this.logDir);
    } catch (_) {
      return [];
    }
    const removed = [];
    for (const name of entries) {
      const match = DAILY_LOG_FILE.exec(name);
      if (!match || match[1] >= cutoff) continue;
      try {
        fs.rmSync(path.join(this.logDir, name), { force: true });
        removed.push(name);
      } catch (_) {}
    }
    return removed;
  }

  // Once per day of writing, so a long-running scheduler keeps pruning without
  // scanning the directory on every line. Read like LOG_LEVEL, after dotenv.
  // A value that is not whole days is reported once per distinct value (marked
  // before writing, since the warning's own write() comes back here)
  pruneIfDue(now = new Date()) {
    const raw = process.env.LOG_RETENTION_DAYS;
    const invalid = invalidRetentionDays(raw);
    if (invalid !== null && invalid !== this.reportedInvalidRetention) {
      this.reportedInvalidRetention = invalid;
      this.write('warn', 'Ignoring LOG_RETENTION_DAYS (expected a whole number of days); keeping every daily log file', { value: invalid });
    }
    const days = resolveRetentionDays(raw);
    const today = now.toISOString().split('T')[0];
    if (days === null || this.lastPrunedDay === today) return;
    this.lastPrunedDay = today;
    this.pruneOldLogs(days, now);
  }

  ensureLogDir() {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      return true;
    } catch (error) {
      this.reportFileError(error);
      return false;
    }
  }

  // Warn once per outage so a broken log directory does not flood the console.
  // A later successful write ends the outage (see write), so a second outage
  // in a long-running scheduler (the disk fills again) is reported again.
  reportFileError(error) {
    if (this.fileErrorReported) return;
    this.fileErrorReported = true;
    this.fileErrorSince = new Date();
    console.error(`Log file output unavailable (${this.logDir}), logging to console only: ${error.message}`);
  }

  // The line written ahead of the first line after an outage, so the log file
  // itself shows since when lines are missing; null while there is no outage
  fileRecoveryNotice(now) {
    if (!this.fileErrorReported) return null;
    return this.format('warn', 'Log file output restored; lines logged while it was unavailable went to the console only',
      { since: this.fileErrorSince.toISOString() }, now);
  }

  // Appends text to the daily file. Returns true when it was written.
  appendToFile(logFile, text) {
    try {
      fs.appendFileSync(logFile, text);
      return true;
    } catch (error) {
      // A long-running scheduler can outlive a deleted logs directory: recreate it once
      if (error.code !== 'ENOENT' || !this.ensureLogDir()) {
        this.reportFileError(error);
        return false;
      }
      try {
        fs.appendFileSync(logFile, text);
        return true;
      } catch (retryError) {
        this.reportFileError(retryError);
        return false;
      }
    }
  }

  // Where log lines are written, for the `start` banner: the absolute log
  // directory (anchored to the install, not the working directory), or a note
  // that file output was unavailable and lines go to the console only
  describeDestination() {
    return this.fileErrorReported
      ? `console only (${this.logDir} is not writable)`
      : this.logDir;
  }

  // Read on every call: this module is imported before loader.js runs
  // dotenv.config(), so LOG_LEVEL from .env is not set at construction time
  // A LOG_LEVEL that names no level is reported once per distinct value
  // (marked before writing, since write() reads the level again)
  get level() {
    const raw = process.env.LOG_LEVEL;
    const invalid = invalidLogLevel(raw);
    if (invalid !== null && invalid !== this.reportedInvalidLevel) {
      this.reportedInvalidLevel = invalid;
      this.write('warn', 'Ignoring LOG_LEVEL (expected error, warn, info or debug); logging at info', { value: invalid });
    }
    return resolveLogLevel(raw);
  }

  shouldLog(level) {
    return LOG_LEVELS[level] <= LOG_LEVELS[this.level];
  }

  format(level, message, meta = {}, now = new Date()) {
    const timestamp = now.toISOString();
    let metaStr = '';
    if (meta && Object.keys(meta).length > 0) {
      try {
        metaStr = ` ${JSON.stringify(meta)}`;
      } catch (error) {
        metaStr = ` [unserializable meta: ${error.message}]`;
      }
    }
    return `[${timestamp}] [${level.toUpperCase()}] ${message}${metaStr}`;
  }

  // One clock reading stamps the line and names its daily file, so a line
  // written across midnight UTC is not stamped with one day and appended to
  // the next day's file
  write(level, message, meta = {}) {
    if (!this.shouldLog(level)) return;

    const now = new Date();
    const formatted = this.format(level, message, meta, now);

    // Console output with colors
    const colors = {
      error: '\x1b[31m',
      warn: '\x1b[33m',
      info: '\x1b[36m',
      debug: '\x1b[90m'
    };
    const reset = '\x1b[0m';
    // Errors and warnings go to stderr, as console.error and console.warn do, so
    // `2>errors.log`, pm2's error_file and other stderr captures receive them
    const toStderr = level === 'error' || level === 'warn';
    // Detected on every call, like the level, so NO_COLOR from .env applies;
    // checked on the stream the line is written to
    const color = this.color ?? shouldUseColor(toStderr ? process.stderr : process.stdout);
    const line = color ? `${colors[level]}${formatted}${reset}` : formatted;
    if (toStderr) console.error(line);
    else console.log(line);

    // File output
    this.pruneIfDue(now);
    const logFile = path.join(this.logDir, `${now.toISOString().split('T')[0]}.log`);
    // After an outage the notice goes in the same append as the line, so it
    // is only written (and the outage only ended) once the file takes lines
    const notice = this.fileRecoveryNotice(now);
    const written = this.appendToFile(logFile, `${notice === null ? '' : `${notice}\n`}${formatted}\n`);
    if (written && notice !== null) {
      this.fileErrorReported = false;
      this.fileErrorSince = null;
      const stderrColor = this.color ?? shouldUseColor(process.stderr);
      console.error(stderrColor ? `${colors.warn}${notice}${reset}` : notice);
    }
  }

  error(message, meta) {
    this.write('error', message, meta);
  }

  warn(message, meta) {
    this.write('warn', message, meta);
  }

  info(message, meta) {
    this.write('info', message, meta);
  }

  debug(message, meta) {
    this.write('debug', message, meta);
  }
}

export default new Logger();
