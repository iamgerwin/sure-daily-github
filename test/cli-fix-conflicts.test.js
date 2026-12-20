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
