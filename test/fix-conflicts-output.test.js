import test from 'node:test';
import assert from 'node:assert/strict';
import { describeFixerResult } from '../src/core/conflict-fixer.js';

test('a failed push prints its multi-line git stderr on the result row', () => {
  const lines = describeFixerResult({
    owner: 'me',
    repo: 'app',
    pr: 7,
    status: 'error',
    error: '#7: git push failed: remote: error: GH006: Protected branch update failed',
    reason: 'git push failed: remote: error: GH006: Protected branch update failed\r\nremote: \nTo https://github.com/me/app.git\n ! [remote rejected] abc -> feature\n'
  });

  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    `${'me/app#7'.padEnd(36)} ${'error'.padEnd(20)} git push failed: remote: error: GH006: Protected branch update failed remote: To https://github.com/me/app.git ! [remote rejected] abc -> feature`
  );
});

test('test output stays multi-line and indented under the result row', () => {
  const lines = describeFixerResult({
    owner: 'me',
    repo: 'app',
    pr: 3,
    status: 'needs-manual-review',
    reason: 'tests failed (npm test, exit 1)',
    output: 'not ok 1 - adds\n  expected 2\nfail 1'
  });

  assert.deepEqual(lines, [
    `${'me/app#3'.padEnd(36)} ${'needs-manual-review'.padEnd(20)} tests failed (npm test, exit 1)`,
    '    not ok 1 - adds',
    '      expected 2',
    '    fail 1'
  ]);
});

test('a repository-level result without a pull request, reason or error prints an empty detail', () => {
  assert.deepEqual(describeFixerResult({ owner: 'me', repo: 'app', status: 'scan-timeout' }), [
    `${'me/app'.padEnd(36)} ${'scan-timeout'.padEnd(20)} `
  ]);
  assert.deepEqual(describeFixerResult({ owner: 'me', repo: 'app', status: 'skipped', error: 'listing failed:\nHTTP 502' }), [
    `${'me/app'.padEnd(36)} ${'skipped'.padEnd(20)} listing failed: HTTP 502`
  ]);
});
