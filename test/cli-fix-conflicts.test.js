import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function fixConflicts(args, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-fix-conflicts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The option is checked before the config is read, so a missing config file
  // only shows up when the option itself was accepted
  return spawnSync(process.execPath, [cliPath, 'fix-conflicts', '--config', path.join(dir, 'missing.yaml'), ...args], {
    cwd: dir,
    env: { ...process.env, GITHUB_TOKEN: 'ghp_test', LOG_LEVEL: 'error' },
    encoding: 'utf8'
  });
}

test('fix-conflicts rejects a hex or exponent --scan-timeout before reading the config', (t) => {
  for (const value of ['0x10', '1e3']) {
    const result = fixConflicts(['--scan-timeout', value], t);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`--scan-timeout must be a positive number of seconds: ${value}`));
  }
});

test('fix-conflicts accepts a decimal --scan-timeout and goes on to load the config', (t) => {
  const result = fixConflicts(['--scan-timeout', '2.5'], t);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /--scan-timeout/);
  assert.match(result.stderr, /missing\.yaml|not found|ENOENT/i);
});

// Without GITHUB_TOKEN and with a missing config, only an option check that
// runs first can produce the --pr error
function fixConflictsWithoutToken(args, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-fix-conflicts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, LOG_LEVEL: 'error' };
  delete env.GITHUB_TOKEN;
  return spawnSync(process.execPath, [cliPath, 'fix-conflicts', '--config', path.join(dir, 'missing.yaml'), ...args], {
    cwd: dir,
    env,
    encoding: 'utf8'
  });
}

test('fix-conflicts rejects a malformed --pr before reading the config or token', (t) => {
  for (const value of ['abc', '0', '1e2', '0x10', '7.0', '-3', '9007199254740993']) {
    const result = fixConflictsWithoutToken(['--pr', value, '--repo', 'me/a'], t);
    assert.equal(result.status, 1, `--pr ${value} should be rejected`);
    assert.match(result.stderr, /--pr must be a positive pull request number/);
    assert.doesNotMatch(result.stderr, /missing\.yaml|GITHUB_TOKEN/);
  }
});

test('fix-conflicts rejects --pr without exactly one --repo before reading the config', (t) => {
  for (const repos of [[], ['--repo', 'me/a', '--repo', 'me/b']]) {
    const result = fixConflictsWithoutToken(['--pr', '3', ...repos], t);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--pr requires exactly one --repo/);
    assert.doesNotMatch(result.stderr, /missing\.yaml/);
  }
});

test('fix-conflicts accepts a valid --pr with one repository named in any case and goes on to load the config', (t) => {
  const result = fixConflicts(['--pr', '42', '--repo', 'me/a', '--repo', 'Me/A'], t);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /--pr/);
  assert.match(result.stderr, /missing\.yaml|not found|ENOENT/i);
});
