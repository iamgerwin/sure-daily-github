import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ignoredEnvSettings } from '../src/config/env-settings.js';
import { invalidStaleMs, staleMs } from '../src/utils/run-lock.js';
import { invalidMaxExecutionMinutes } from '../src/utils/heartbeat.js';
import { readRequestRetries, DEFAULT_REQUEST_RETRIES, MAX_REQUEST_RETRIES } from '../src/github/octokit.js';

test('ignoredEnvSettings reports nothing for unset, blank or valid values', () => {
  assert.deepEqual(ignoredEnvSettings({}), []);
  assert.deepEqual(ignoredEnvSettings({
    LOG_LEVEL: ' Debug ',
    LOG_RETENTION_DAYS: '0',
    SDG_MAX_EXECUTION_MINUTES: '120',
    SDG_RUN_LOCK_STALE_MS: '7200000',
    GITHUB_REQUEST_RETRIES: '0'
  }), []);
  assert.deepEqual(ignoredEnvSettings({
    LOG_LEVEL: '',
    LOG_RETENTION_DAYS: '  ',
    SDG_MAX_EXECUTION_MINUTES: '',
    SDG_RUN_LOCK_STALE_MS: ' ',
    GITHUB_REQUEST_RETRIES: ''
  }), []);
});

test('ignoredEnvSettings names every setting the runtime ignores, with the value as written', () => {
  const messages = ignoredEnvSettings({
    LOG_LEVEL: 'verbose',
    LOG_RETENTION_DAYS: '7d',
    SDG_MAX_EXECUTION_MINUTES: '2h',
    SDG_RUN_LOCK_STALE_MS: '0x10',
    GITHUB_REQUEST_RETRIES: 'three'
  });
  assert.deepEqual(messages, [
    'LOG_LEVEL "verbose" is not error, warn, info or debug: logging at info',
    'LOG_RETENTION_DAYS "7d" is not a whole number of days: every daily log file is kept',
    'SDG_MAX_EXECUTION_MINUTES "2h" is not whole minutes: hung executions will not be detected',
    'SDG_RUN_LOCK_STALE_MS "0x10" is not a positive whole number of milliseconds: using the 2-hour default',
    `Ignoring GITHUB_REQUEST_RETRIES (expected a whole number); using ${DEFAULT_REQUEST_RETRIES} (set to "three")`
  ]);
});

test('ignoredEnvSettings reports a retry count above the cap', () => {
  assert.deepEqual(ignoredEnvSettings({ GITHUB_REQUEST_RETRIES: '500' }), [
    `Capping GITHUB_REQUEST_RETRIES at ${MAX_REQUEST_RETRIES} (set to "500")`
  ]);
});

test('invalidStaleMs agrees with the value staleMs uses', () => {
  for (const value of ['1', ' 60000 ', '7200000']) {
    assert.equal(invalidStaleMs(value), null);
    assert.equal(staleMs(value), Number(value.trim()));
  }
  for (const value of ['0', '-5', '1.5', '1e3', '0x10', '2h', String(2 ** 60)]) {
    assert.equal(invalidStaleMs(value), value);
    assert.equal(staleMs(value), 2 * 60 * 60 * 1000);
  }
  assert.equal(invalidStaleMs(undefined), null);
  assert.equal(invalidStaleMs('  '), null);
});

test('invalidMaxExecutionMinutes accepts an explicit value', () => {
  assert.equal(invalidMaxExecutionMinutes('30'), null);
  assert.equal(invalidMaxExecutionMinutes('30m'), '30m');
  assert.equal(invalidMaxExecutionMinutes(''), null);
});

test('readRequestRetries returns the count used and any warning', () => {
  assert.deepEqual(readRequestRetries(undefined), { retries: DEFAULT_REQUEST_RETRIES, problem: null });
  assert.deepEqual(readRequestRetries(' 4 '), { retries: 4, problem: null });
  assert.equal(readRequestRetries('1e3').retries, DEFAULT_REQUEST_RETRIES);
  assert.match(readRequestRetries('1e3').problem, /^Ignoring GITHUB_REQUEST_RETRIES/);
  assert.equal(readRequestRetries('99').retries, MAX_REQUEST_RETRIES);
  assert.match(readRequestRetries('99').problem, /^Capping GITHUB_REQUEST_RETRIES/);
});

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function validate(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-env-settings-'));
  const configFile = path.join(dir, 'config.yaml');
  fs.writeFileSync(configFile, 'repositories:\n  - owner: "me"\n    repo: "demo"\n');
  const base = { ...process.env };
  for (const name of ['LOG_LEVEL', 'LOG_RETENTION_DAYS', 'SDG_MAX_EXECUTION_MINUTES', 'SDG_RUN_LOCK_STALE_MS', 'GITHUB_REQUEST_RETRIES']) {
    delete base[name];
  }
  try {
    return execFileSync(process.execPath, [cliPath, 'validate', '--config', configFile], {
      // An empty value keeps the install directory's .env from filling these in
      env: {
        ...base,
        GITHUB_TOKEN: 'ghp_test',
        LOG_RETENTION_DAYS: '',
        SDG_MAX_EXECUTION_MINUTES: '',
        SDG_RUN_LOCK_STALE_MS: '',
        GITHUB_REQUEST_RETRIES: '',
        ...env
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('validate warns about environment settings the runtime ignores', () => {
  const output = validate({ LOG_LEVEL: 'deubg', SDG_RUN_LOCK_STALE_MS: '2h' });
  assert.match(output, /^✅ Configuration is valid$/m);
  assert.match(output, /^ {3}⚠️ {2}LOG_LEVEL "deubg" is not error, warn, info or debug: logging at info$/m);
  assert.match(output, /^ {3}⚠️ {2}SDG_RUN_LOCK_STALE_MS "2h" is not a positive whole number of milliseconds/m);
});

test('validate prints no environment warning for valid settings', () => {
  const output = validate({ LOG_LEVEL: 'error', SDG_RUN_LOCK_STALE_MS: '60000', GITHUB_REQUEST_RETRIES: '3' });
  assert.doesNotMatch(output, /LOG_LEVEL|SDG_RUN_LOCK_STALE_MS|GITHUB_REQUEST_RETRIES/);
});
