import { spawn } from 'child_process';

// Keep the tail: test runners and engines print the useful part (failures) last
const MAX_OUTPUT_CHARS = 256 * 1024;
const KILL_GRACE_MS = 5000;
const POLL_MS = 50;
// Node fires a timer after 1ms when its delay exceeds a signed 32-bit int
// (~24.8 days), so a very long configured timeout would kill the command at once
export const MAX_TIMER_MS = 2 ** 31 - 1;

export function clampTimerMs(ms) {
  return Math.min(ms, MAX_TIMER_MS);
}

// Process groups (by leader pid) still running, so an interrupted run can kill
// them: they are detached and would otherwise outlive this process. A group
// stays registered after its leader exits while other members (a background
// grandchild) are still alive; dead groups are pruned on every spawn and kill,
// so the set never holds more than the groups that are actually alive.
const activeGroups = new Set();

// Keeps the last `max` UTF-16 code units of text. A cut that lands inside a
// surrogate pair (an emoji or other astral character) would leave a lone low
// surrogate at the start, which renders as U+FFFD once posted to GitHub, so
// that half is dropped too.
export function keepTail(text, max) {
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const first = tail.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}

function appendTail(buffer, chunk) {
  return keepTail(buffer + chunk, MAX_OUTPUT_CHARS);
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (_) {
    // Already exited
  }
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function pruneGroups() {
  for (const pid of activeGroups) if (!groupAlive(pid)) activeGroups.delete(pid);
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// SIGTERM every active group, then SIGKILL whatever is still alive after the
// grace period. Resolves once every group is gone (or was SIGKILLed).
export async function killActiveEngines({ graceMs = KILL_GRACE_MS } = {}) {
  const groups = [...activeGroups];
  if (groups.length === 0) return;
  groups.forEach(pid => signalGroup(pid, 'SIGTERM'));
  const deadline = Date.now() + graceMs;
  while (groups.some(groupAlive) && Date.now() < deadline) await sleep(POLL_MS);
  groups.filter(groupAlive).forEach(pid => signalGroup(pid, 'SIGKILL'));
  const reapDeadline = Date.now() + 1000;
  while (groups.some(groupAlive) && Date.now() < reapDeadline) await sleep(POLL_MS);
  pruneGroups();
}

// Spawns a command without a shell and resolves (never rejects) with
// { code, signal, stdout, stderr, timedOut, error }. On timeout the whole
// process group is killed so `npm test` grandchildren cannot linger, and when
// the command exits, whatever it left running in its group is killed. `input`
// is written to stdin (prompts go there, not into argv).
export function runProcess(cmd, args = [], { cwd, env = process.env, timeoutMs = 0, input = null } = {}) {
  return new Promise((resolve) => {
    const detached = process.platform !== 'win32';
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    // The SIGKILL escalation a timeout schedules after its SIGTERM
    let graceTimer = null;
    let child;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // The leader is gone, but same-group members may live on. Once the whole
      // group is gone, cancel a pending SIGKILL escalation: its group id is
      // free for reuse, and firing at it later could kill an unrelated group
      // that has since been given the same id
      if (child?.pid && !groupAlive(child.pid)) {
        activeGroups.delete(child.pid);
        if (graceTimer) clearTimeout(graceTimer);
      }
      resolve({ stdout, stderr, timedOut, signal: null, error: null, ...result });
    };

    try {
      child = spawn(cmd, args, { cwd, env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached });
    } catch (error) {
      finish({ code: null, error });
      return;
    }
    if (detached && child.pid) {
      pruneGroups();
      activeGroups.add(child.pid);
    }

    const kill = (signal) => {
      try {
        if (detached) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (_) {}
    };

    // Decode on the stream so a multibyte character split across two reads is
    // not turned into U+FFFD (decoding each chunk on its own would)
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = appendTail(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });
    // Once the command itself exits, anything it left running in its group
    // (a backgrounded server or watcher) is an orphan: kill it, as the test
    // gate does, so it cannot hold stdout open and stall 'close' until the
    // timeout (reporting a finished engine run as timed out, or hanging for
    // good without one), or change the work tree after the engine is done
    child.on('exit', () => {
      if (detached) signalGroup(child.pid, 'SIGKILL');
    });
    child.on('error', (error) => finish({ code: null, error }));
    child.on('close', (code, signal) => finish({ code, signal }));
    if (input !== null) {
      // A child that exits without reading stdin must not crash us with EPIPE
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill('SIGTERM');
        graceTimer = setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS);
        graceTimer.unref();
      }, clampTimerMs(timeoutMs));
    }
  });
}
