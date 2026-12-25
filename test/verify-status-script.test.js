import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/verify-status.sh');

// Installs the script into a throwaway app tree so it resolves paths from there
function makeAppDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-'));
  for (const sub of ['scripts', 'logs', 'config', 'data']) fs.mkdirSync(path.join(dir, sub));
  fs.copyFileSync(script, path.join(dir, 'scripts/verify-status.sh'));
  return dir;
}

function run(appDir, env = {}, { cwd } = {}) {
  const baseEnv = { ...process.env };
  delete baseEnv.CONFIG_PATH;
  delete baseEnv.SDG_ISSUE_STATE_FILE;
  delete baseEnv.SDG_STATE_FILE;
  delete baseEnv.SDG_HEARTBEAT_FILE;
  delete baseEnv.HEARTBEAT_MAX_AGE_MINUTES;
  return execFileSync('bash', [path.join(appDir, 'scripts/verify-status.sh')], {
    encoding: 'utf8',
    cwd,
    // systemctl and pgrep complaints on hosts without systemd are not under test
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...baseEnv, ...env }
  });
}

function touch(file, contents, mtimeSeconds) {
  fs.writeFileSync(file, contents);
  fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
}

test('verify-status reads the app tree it is installed in and skips health-check.log', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  touch(path.join(appDir, 'logs/2026-10-31.log'), 'older daily entry\n', 1000);
  touch(path.join(appDir, 'logs/2026-11-01.log'), 'Scheduled task triggered\n', 2000);
  // Written by every health check, so it is always the newest file in logs/
  touch(path.join(appDir, 'logs/health-check.log'), 'Service is running\n', 3000);
  fs.writeFileSync(path.join(appDir, 'config/config.yaml'), [
    'general:',
    '  # timezone: "Europe/Berlin"',
    '  timezone: "Asia/Manila"',
    'schedule:',
    '  # cron: "0 0 * * *"',
    '  cron: "*/15 * * * *"',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(appDir, 'data/issue-state.json'),
    JSON.stringify({ lastDailyReset: '2026-11-01T00:00:01.000Z', repositories: {} }, null, 2));

  const output = run(appDir);

  assert.match(output, /Latest log: 2026-11-01\.log/);
  assert.match(output, /Scheduled task triggered/);
  assert.doesNotMatch(output, /health-check\.log/);
  assert.match(output, /cron: "\*\/15 \* \* \* \*"/);
  assert.doesNotMatch(output, /cron: "0 0 \* \* \*"/);
  assert.match(output, /timezone: "Asia\/Manila"/);
  assert.match(output, /Last reset: 2026-11-01T00:00:01\.000Z/);
});

test('verify-status honors CONFIG_PATH and SDG_ISSUE_STATE_FILE', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-ext-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  const configFile = path.join(elsewhere, 'custom.yaml');
  const stateFile = path.join(elsewhere, 'state.json');
  fs.writeFileSync(configFile, 'schedule:\n  cron: "5 4 * * *"\n');
  fs.writeFileSync(stateFile, JSON.stringify({ lastDailyReset: '2026-10-30T16:00:00.000Z' }, null, 2));

  const output = run(appDir, { CONFIG_PATH: configFile, SDG_ISSUE_STATE_FILE: stateFile });

  assert.match(output, /cron: "5 4 \* \* \*"/);
  assert.match(output, /Last reset: 2026-10-30T16:00:00\.000Z/);
});

test('verify-status reports never for an issue state that has not reset yet', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  // The initial state advanced issue mode saves before its first daily reset
  fs.writeFileSync(path.join(appDir, 'data/issue-state.json'),
    JSON.stringify({ lastDailyReset: null, repositories: {} }, null, 2));

  const output = run(appDir);

  assert.match(output, /Last reset: never/);
  assert.doesNotMatch(output, /Last reset: null/);
});

test('verify-status names the paths it looked at when files are missing', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  // Only the health-check log exists: there is no app activity to show
  touch(path.join(appDir, 'logs/health-check.log'), 'Service is running\n', 3000);

  const output = run(appDir);

  assert.match(output, new RegExp(`No logs found in ${appDir}/logs`));
  assert.match(output, new RegExp(`Config file not found: ${appDir}/config/config\\.yaml`));
  assert.match(output, new RegExp(`State file not found: ${appDir}/data/state\\.json or ${appDir}/data/issue-state\\.json`));
  assert.match(output, new RegExp(`No scheduler heartbeat at ${appDir}/data/scheduler-heartbeat\\.json`));
});

test('verify-status reports the counter state of commit and simple issue mode', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  // Written by state.js with two-space indentation; no issue-state.json exists
  fs.writeFileSync(path.join(appDir, 'data/state.json'), JSON.stringify({
    repositories: {
      'me/older': { lastCommitDate: '2026-11-02', totalCommits: 3 },
      'me/newer': { lastCommitDate: '2026-11-05', totalCommits: 1 },
      'me/issues-only': { lastCommitDate: null, totalCommits: 0 }
    },
    meta: { version: 2 }
  }, null, 2));

  const output = run(appDir);

  assert.match(output, new RegExp(`Counter state: ${appDir}/data/state\\.json`));
  assert.match(output, /Last commit: 2026-11-05/);
  assert.doesNotMatch(output, /State file not found/);
  assert.doesNotMatch(output, /Issue state:/);
});

test('verify-status honors SDG_STATE_FILE and reports a state without commits', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-state-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
  const stateFile = path.join(elsewhere, 'counters.json');
  fs.writeFileSync(stateFile, JSON.stringify({ repositories: {}, meta: { version: 2 } }, null, 2));

  const output = run(appDir, { SDG_STATE_FILE: stateFile });

  assert.match(output, new RegExp(`Counter state: ${stateFile}`));
  assert.match(output, /Last commit: none recorded/);
  assert.doesNotMatch(output, /State file not found/);
});

test('verify-status shows the last scheduler tick and the heartbeat age', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  // Written by the scheduler as one line of JSON; 45 minutes old
  const mtime = Math.floor(Date.now() / 1000) - 45 * 60;
  touch(path.join(appDir, 'data/scheduler-heartbeat.json'),
    JSON.stringify({ lastTickAt: '2026-11-04T01:30:00.000Z', pid: 4242 }), mtime);

  const output = run(appDir);

  assert.match(output, /Last tick: 2026-11-04T01:30:00\.000Z \(4[56] minutes ago\)/);
  assert.doesNotMatch(output, /No scheduler heartbeat/);
});

// The heartbeat age only matters against the limit health-check.sh restarts on
function writeHeartbeatAged(appDir, minutes) {
  const mtime = Math.floor(Date.now() / 1000) - minutes * 60;
  touch(path.join(appDir, 'data/scheduler-heartbeat.json'),
    JSON.stringify({ lastTickAt: '2026-11-04T01:30:00.000Z', pid: 4242 }), mtime);
}

test('verify-status says nothing about the hang check when its limit is not found', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, 200);

  const output = run(appDir);

  assert.doesNotMatch(output, /Hang check|HEARTBEAT_MAX_AGE_MINUTES|restarts the service/);
});

test('verify-status shows the hang check limit and a heartbeat still within it', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, 45);

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: ' 090 ' });

  assert.match(output, /Hang check: restart after 90 minutes without a tick/);
  assert.doesNotMatch(output, /older than the limit/);
});

test('verify-status warns that the next health check restarts a service past the hang limit', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, 120);
  // Read from the app .env when the environment does not set it, as health-check.sh does
  fs.writeFileSync(path.join(appDir, '.env'), 'HEARTBEAT_MAX_AGE_MINUTES=90\n');

  const output = run(appDir);

  assert.match(output, /Hang check: restart after 90 minutes without a tick/);
  assert.match(output, /Heartbeat is older than the limit; the next health check restarts the service/);
});

test('verify-status reports a heartbeat not refreshed since the last hang restart', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, 120);
  // health-check.sh restarted the service an hour ago; no tick has followed
  touch(path.join(appDir, 'logs/health-check-hang-restart'), '', Math.floor(Date.now() / 1000) - 60 * 60);

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '90' });

  assert.match(output, /Heartbeat not refreshed since the hang restart at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}; the health check will not restart again/);
  assert.doesNotMatch(output, /the next health check restarts the service/);
});

test('verify-status reports a heartbeat dated in the future and the restart the health check makes for it', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  // The clock was set back three hours after the last tick
  writeHeartbeatAged(appDir, -180);

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '90' });

  assert.match(output, /Last tick: .* \(1(79|80) minutes in the future; the clock was set back after it was written\)/);
  assert.doesNotMatch(output, /minutes ago/);
  assert.match(output, /Heartbeat is further in the future than the limit; the next health check restarts the service/);
});

test('verify-status does not warn about a heartbeat less than the limit in the future', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, -30);

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '90' });

  assert.match(output, /minutes in the future/);
  assert.doesNotMatch(output, /restarts the service|not refreshed since the hang restart/);
});

test('verify-status reports a future-dated heartbeat left unchanged by the last hang restart', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, -180);
  // health-check.sh records the heartbeat's mtime in the marker when it restarts
  const mtime = fs.statSync(path.join(appDir, 'data/scheduler-heartbeat.json')).mtimeMs;
  touch(path.join(appDir, 'logs/health-check-hang-restart'), `${Math.floor(mtime / 1000)}\n`, Math.floor(Date.now() / 1000) - 60 * 60);

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '90' });

  assert.match(output, /Heartbeat not refreshed since the hang restart at .*; the health check will not restart again/);
  assert.doesNotMatch(output, /the next health check restarts the service/);
});

test('verify-status flags a HEARTBEAT_MAX_AGE_MINUTES the health check ignores', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, 120);

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '90m' });

  assert.match(output, /HEARTBEAT_MAX_AGE_MINUTES is not whole minutes; the health check ignores it/);
  assert.doesNotMatch(output, /Hang check: restart|restarts the service/);
});

test('verify-status treats a zero or blank hang limit as off and caps a huge one', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  writeHeartbeatAged(appDir, 120);

  for (const value of ['0', '000', '   ']) {
    assert.doesNotMatch(run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: value }), /Hang check|HEARTBEAT_MAX_AGE_MINUTES/);
  }
  // Past 64-bit arithmetic: capped like health-check.sh instead of wrapping to 1
  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '18446744073709551617' });
  assert.match(output, /Hang check: restart after 999999999 minutes without a tick/);
  assert.doesNotMatch(output, /older than the limit/);
});

test('verify-status shows the hang limit even when no heartbeat exists yet', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  const output = run(appDir, { HEARTBEAT_MAX_AGE_MINUTES: '90' });

  assert.match(output, /No scheduler heartbeat at/);
  assert.match(output, /Hang check: restart after 90 minutes without a tick/);
  assert.doesNotMatch(output, /older than the limit/);
});

test('verify-status honors SDG_HEARTBEAT_FILE', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-hb-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  const heartbeatFile = path.join(elsewhere, 'heartbeat.json');
  fs.writeFileSync(heartbeatFile, JSON.stringify({ lastTickAt: '2026-11-04T02:00:00.000Z', pid: 1 }));

  const output = run(appDir, { SDG_HEARTBEAT_FILE: heartbeatFile });

  assert.match(output, /Last tick: 2026-11-04T02:00:00\.000Z \(0 minutes ago\)/);
});

test('verify-status resolves a relative SDG_HEARTBEAT_FILE against the app tree', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-cwd-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(appDir, 'run'));
  fs.writeFileSync(path.join(appDir, 'run/heartbeat.json'), JSON.stringify({ lastTickAt: '2026-11-04T02:00:00.000Z', pid: 1 }));

  const output = run(appDir, { SDG_HEARTBEAT_FILE: 'run/heartbeat.json' }, { cwd: elsewhere });

  assert.match(output, /Last tick: 2026-11-04T02:00:00\.000Z/);
  assert.doesNotMatch(output, /No scheduler heartbeat/);
});

test('verify-status reads SDG_HEARTBEAT_FILE from the app .env when the environment does not set it', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(appDir, 'run'));
  fs.writeFileSync(path.join(appDir, 'run/tick.json'), JSON.stringify({ lastTickAt: '2026-11-04T02:00:00.000Z', pid: 1 }));
  fs.writeFileSync(path.join(appDir, '.env'), "GITHUB_TOKEN=ghp_x\nexport SDG_HEARTBEAT_FILE='run/tick.json'\n");

  const output = run(appDir);

  assert.match(output, /Last tick: 2026-11-04T02:00:00\.000Z/);
  assert.doesNotMatch(output, /No scheduler heartbeat/);
});

test('verify-status prefers SDG_HEARTBEAT_FILE from the environment over .env', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(appDir, 'data/scheduler-heartbeat.json'), JSON.stringify({ lastTickAt: '2026-11-04T02:00:00.000Z', pid: 1 }));
  fs.writeFileSync(path.join(appDir, '.env'), 'SDG_HEARTBEAT_FILE=run/missing.json\n');

  const output = run(appDir, { SDG_HEARTBEAT_FILE: 'data/scheduler-heartbeat.json' });

  assert.match(output, /Last tick: 2026-11-04T02:00:00\.000Z/);
});

test('verify-status drops whitespace around a relative SDG_HEARTBEAT_FILE, as the scheduler does', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(appDir, 'run'));
  fs.writeFileSync(path.join(appDir, 'run/heartbeat.json'), JSON.stringify({ lastTickAt: '2026-11-04T02:00:00.000Z', pid: 1 }));

  const output = run(appDir, { SDG_HEARTBEAT_FILE: ' run/heartbeat.json ' });

  assert.match(output, /Last tick: 2026-11-04T02:00:00\.000Z/);
  assert.doesNotMatch(output, /No scheduler heartbeat/);
});

test('verify-status keeps the default heartbeat for a blank SDG_HEARTBEAT_FILE, as the scheduler does', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(appDir, 'data/scheduler-heartbeat.json'), JSON.stringify({ lastTickAt: '2026-11-04T02:00:00.000Z', pid: 1 }));

  const output = run(appDir, { SDG_HEARTBEAT_FILE: '   ' });

  assert.match(output, /Last tick: 2026-11-04T02:00:00\.000Z/);
  assert.doesNotMatch(output, /No scheduler heartbeat/);
});

test('verify-status anchors relative state file overrides to the app root, not the working directory', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-cwd-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(appDir, 'data/custom'));
  fs.writeFileSync(path.join(appDir, 'data/custom/counters.json'), JSON.stringify({
    repositories: { 'me/repo': { lastCommitDate: '2026-11-07', totalCommits: 1 } }
  }, null, 2));
  fs.writeFileSync(path.join(appDir, 'data/custom/issues.json'),
    JSON.stringify({ lastDailyReset: '2026-11-07T00:00:00.000Z' }, null, 2));

  // Run from an unrelated directory, as an operator or cron job would
  const output = run(appDir, {
    SDG_STATE_FILE: 'data/custom/counters.json',
    SDG_ISSUE_STATE_FILE: './data/custom/issues.json'
  }, { cwd: elsewhere });

  assert.match(output, new RegExp(`Counter state: ${appDir}/data/custom/counters\\.json`));
  assert.match(output, /Last commit: 2026-11-07/);
  assert.match(output, new RegExp(`Issue state: ${appDir}/data/custom/issues\\.json`));
  assert.match(output, /Last reset: 2026-11-07T00:00:00\.000Z/);
  assert.doesNotMatch(output, /State file not found/);
});

test('verify-status ignores whitespace around state file overrides and keeps the default for a blank one', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-ws-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
  const stateFile = path.join(elsewhere, 'counters.json');
  fs.writeFileSync(stateFile, JSON.stringify({ repositories: {} }, null, 2));
  fs.writeFileSync(path.join(appDir, 'data/issue-state.json'),
    JSON.stringify({ lastDailyReset: '2026-11-08T00:00:00.000Z' }, null, 2));

  const output = run(appDir, { SDG_STATE_FILE: `  ${stateFile}\t`, SDG_ISSUE_STATE_FILE: '   ' });

  assert.match(output, new RegExp(`Counter state: ${stateFile}$`, 'm'));
  assert.match(output, new RegExp(`Issue state: ${appDir}/data/issue-state\\.json$`, 'm'));
  assert.match(output, /Last reset: 2026-11-08T00:00:00\.000Z/);
});

// The service loads CONFIG_PATH, SDG_ISSUE_STATE_FILE and SDG_HEARTBEAT_FILE
// from .env through dotenv; verify-status is run by hand without it, so it must
// read the same file or it reports moved files as missing
test('verify-status reads moved paths from the app .env as the service does', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-env-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(elsewhere, 'custom.yaml'), 'schedule:\n  cron: "7 3 * * *"\n');
  fs.writeFileSync(path.join(elsewhere, 'state.json'),
    JSON.stringify({ lastDailyReset: '2026-11-02T16:00:00.000Z' }, null, 2));
  fs.writeFileSync(path.join(elsewhere, 'hb.json'), JSON.stringify({ lastTickAt: '2026-11-04T03:00:00.000Z', pid: 1 }));
  fs.writeFileSync(path.join(appDir, '.env'), [
    'GITHUB_TOKEN=ghp_x',
    '# CONFIG_PATH=/nowhere.yaml',
    `CONFIG_PATH="${elsewhere}/custom.yaml"`,
    `export SDG_ISSUE_STATE_FILE='${elsewhere}/state.json'`,
    `SDG_HEARTBEAT_FILE = ${elsewhere}/hb.json   # off the data volume\r`,
    ''
  ].join('\n'));

  const output = run(appDir);

  assert.match(output, /cron: "7 3 \* \* \*"/);
  assert.match(output, /Last reset: 2026-11-02T16:00:00\.000Z/);
  assert.match(output, /Last tick: 2026-11-04T03:00:00\.000Z/);
});

test('verify-status prefers the environment over the app .env', (t) => {
  const appDir = makeAppDir();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-envwin-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  const configFile = path.join(elsewhere, 'env.yaml');
  fs.writeFileSync(configFile, 'schedule:\n  cron: "9 9 * * *"\n');
  fs.writeFileSync(path.join(appDir, '.env'), 'CONFIG_PATH=/nowhere/config.yaml\n');

  const output = run(appDir, { CONFIG_PATH: configFile });

  assert.match(output, /cron: "9 9 \* \* \*"/);
  assert.doesNotMatch(output, /nowhere/);
});

// .env.example ships CONFIG_PATH=./config/config.yaml; run from any other
// directory, a cwd-relative lookup reported the config as missing
test('verify-status resolves relative paths against the app directory, not the caller cwd', (t) => {
  const appDir = makeAppDir();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-verify-cwd-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(appDir, 'custom'));
  fs.writeFileSync(path.join(appDir, 'config/config.yaml'), 'schedule:\n  cron: "1 2 * * *"\n');
  fs.writeFileSync(path.join(appDir, 'custom/state.json'),
    JSON.stringify({ lastDailyReset: '2026-11-03T16:00:00.000Z' }, null, 2));
  fs.writeFileSync(path.join(appDir, 'custom/hb.json'), JSON.stringify({ lastTickAt: '2026-11-04T04:00:00.000Z', pid: 1 }));
  fs.writeFileSync(path.join(appDir, '.env'), 'CONFIG_PATH=./config/config.yaml\nSDG_HEARTBEAT_FILE=custom/hb.json\n');

  const output = run(appDir, { SDG_ISSUE_STATE_FILE: 'custom/state.json' }, { cwd });

  assert.match(output, /cron: "1 2 \* \* \*"/);
  assert.match(output, /Last reset: 2026-11-03T16:00:00\.000Z/);
  assert.match(output, /Last tick: 2026-11-04T04:00:00\.000Z/);
});

// The scheduler runs the cron in schedule.timezone || general.timezone || UTC;
// general comes first in the file, so the first timezone: is the wrong one
test('verify-status reports the timezone the cron fires in, not the first one in the file', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDir, 'config/config.yaml'), [
    'general:',
    '  timezone: "UTC"',
    'schedule:',
    '  enabled: true',
    '  # timezone: "Europe/Berlin"',
    '  cron: "0 9 * * *"',
    '  timezone: "Asia/Manila"',
    ''
  ].join('\n'));

  const output = run(appDir);

  assert.match(output, /Cron Schedule: +cron: "0 9 \* \* \*"/);
  assert.match(output, /Timezone: +timezone: "Asia\/Manila"/);
  assert.doesNotMatch(output, /timezone: "UTC"/);
  assert.doesNotMatch(output, /Europe\/Berlin/);
});

test('verify-status ignores cron and timezone keys outside their sections', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDir, 'config/config.yaml'), [
    'babysit:',
    '  cron: "1 1 * * *"',
    '  timezone: "America/New_York"',
    'general:',
    '  timezone: "Asia/Tokyo"',
    'schedule:',
    '  cron: "*/30 * * * *"',
    ''
  ].join('\n'));

  const output = run(appDir);

  assert.match(output, /Cron Schedule: +cron: "\*\/30 \* \* \* \*"/);
  // No schedule.timezone: the scheduler falls back to general.timezone
  assert.match(output, /Timezone: +timezone: "Asia\/Tokyo"/);
  assert.doesNotMatch(output, /1 1 \* \* \*|America\/New_York/);
});

test('verify-status says when cron and timezone are not set', (t) => {
  const appDir = makeAppDir();
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDir, 'config/config.yaml'), 'repositories: []\n');

  const output = run(appDir);

  assert.match(output, /Cron Schedule: +not set/);
  assert.match(output, /Timezone: +not set \(UTC\)/);
});
