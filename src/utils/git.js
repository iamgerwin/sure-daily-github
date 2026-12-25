import { execFile } from 'child_process';
import os from 'os';

export const DEFAULT_GIT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_GIT_MAX_BUFFER = 64 * 1024 * 1024;

// The only variables code from the repository being tested may see; anything
// else (tokens, cloud credentials, injected git config) is dropped
const SAFE_ENV = /^(PATH|HOME|TMPDIR|TZ|LANG|LC_\w+|CI)$/;

// Drops every GIT_* variable. Run from a git hook or alias, the process inherits
// GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE or GIT_CONFIG_PARAMETERS, which would
// point `git init`, `config` and `checkout` at the caller's repository instead
// of the temporary clone in cwd, or inject config the clone never set.
function withoutGitVars(env) {
  return Object.fromEntries(Object.entries(env || {}).filter(([key]) => !key.startsWith('GIT_')));
}

export function formatDuration(ms) {
  if (ms % 60000 === 0) return `${ms / 60000} minute${ms === 60000 ? '' : 's'}`;
  if (ms % 1000 === 0) return `${ms / 1000} s`;
  return `${ms} ms`;
}

// execFile reports a timeout and an outside kill (the OOM killer, a manual
// kill) only as "Command failed: git <args>", which reads like an ordinary git
// error. Name what stopped it, so a stalled fetch or push is recognizable in
// the fix-conflicts and babysit results. The original error is the cause.
// The subcommand after git's own options (`-c key=value`, `-C dir`, `--no-pager`)
function subcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '-C') i++;
    else if (!String(args[i]).startsWith('-')) return args[i];
  }
  return null;
}

function formatBytes(bytes) {
  const mib = 1024 * 1024;
  return bytes % mib === 0 ? `${bytes / mib} MB` : `${bytes} bytes`;
}

function describeFailure(error, args, timeoutMs, stderr, maxBuffer) {
  const name = subcommand(args);
  const command = name ? `git ${name}` : 'git';
  let message = null;
  // execFile kills git once its output passes maxBuffer and rejects with a
  // bare "stdout maxBuffer length exceeded" that names no command, so a fix
  // attempt reading a huge file would fail with no hint which step it was
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    const stream = /^stderr/.test(error.message) ? 'stderr' : 'stdout';
    message = `${command} wrote more than ${formatBytes(maxBuffer)} to ${stream} and was stopped`;
  } else if (error.killed && timeoutMs > 0) {
    message = `${command} timed out after ${formatDuration(timeoutMs)}`;
  } else if (error.signal) {
    message = `${command} was killed by ${error.signal}`;
  }
  if (message === null) return error;
  return Object.assign(new Error(message, { cause: error }), {
    timedOut: Boolean(error.killed && timeoutMs > 0),
    signal: error.signal ?? null,
    stderr
  });
}

// Runs git without a shell. Non-zero exits resolve ({ code, stdout, stderr }) so
// callers can branch on merge/push outcomes; spawn failures, timeouts, signal
// kills and output past maxBuffer reject (all but the first with a message
// naming the git subcommand and the cause).
// The user's global and system git config, and any ambient GIT_* variables, are
// ignored so hooks, rerere, signing, a custom merge driver or an inherited
// GIT_DIR cannot change what the fixer does. Only `env` may set GIT_* variables.
export function runGit(args, { cwd, env = {}, baseEnv = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, maxBuffer = DEFAULT_GIT_MAX_BUFFER, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      encoding,
      timeout: timeoutMs,
      maxBuffer,
      env: {
        ...withoutGitVars(baseEnv),
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        ...env
      }
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        reject(describeFailure(error, args, timeoutMs, stderr, maxBuffer));
        return;
      }
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

// Passes the token as an HTTP header through git's env-based config so it never
// lands in a remote URL, .git/config, the process list, or logs
export function gitAuthEnv(token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`
  };
}

export function scrubEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => SAFE_ENV.test(key)));
}
