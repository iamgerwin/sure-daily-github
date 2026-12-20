import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { appendTail, runProcess } from '../src/utils/process.js';

const LONE_LOW_SURROGATE = /^[\uDC00-\uDFFF]/;

test('appendTail returns the whole output while it fits', () => {
  assert.equal(appendTail('abc', 'def', 6), 'abcdef');
  assert.equal(appendTail('', '😀', 2), '😀');
});

test('appendTail keeps only the last maxChars characters', () => {
  assert.equal(appendTail('abcdef', 'gh', 4), 'efgh');
});

test('appendTail drops the low half of a surrogate pair the cut splits', () => {
  // 'a😀b' is 4 UTF-16 units; the last 2 start inside the emoji
  const tail = appendTail('a😀', 'b', 2);
  assert.equal(tail, 'b');
  assert.doesNotMatch(tail, LONE_LOW_SURROGATE);
});

test('appendTail keeps a surrogate pair the cut does not split', () => {
  assert.equal(appendTail('xa😀', 'b', 3), '😀b');
  assert.equal(appendTail('ab😀', 'c', 3), '😀c');
});

test('runProcess keeps a truncated output tail free of a split surrogate pair', async () => {
  // 256 KiB tail limit (an even number of UTF-16 units): output that ends in
  // one ASCII character after a long run of emoji puts the cut inside an emoji
  const script = 'process.stdout.write("😀".repeat(140000) + "x")';
  const result = await runProcess(process.execPath, ['-e', script]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.length, 256 * 1024 - 1);
  assert.doesNotMatch(result.stdout, LONE_LOW_SURROGATE);
  assert.equal(result.stdout, `${'😀'.repeat((result.stdout.length - 1) / 2)}x`);
});

async function assertLaunchFailureAndRecovery(result, errorCode) {
  assert.equal(result.code, null);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.ok(result.error instanceof Error);
  assert.equal(result.error.code, errorCode);

  // A launch failure must not leak its error or timer into the next command.
  const recovered = await runProcess(process.execPath, [
    '-e', 'process.stdout.write("recovered"); process.stderr.write("diagnostic")'
  ], { timeoutMs: 10000 });
  assert.deepEqual(recovered, {
    code: 0,
    signal: null,
    timedOut: false,
    stdout: 'recovered',
    stderr: 'diagnostic',
    error: null
  });
}

test('runProcess resolves synchronous spawn validation errors and recovers', { timeout: 15000 }, async () => {
  // Unlike a missing executable, these errors are thrown by spawn itself,
  // before a ChildProcess exists or its event handlers can be installed.
  for (const [command, args] of [
    ['', []],
    [process.execPath, ['-e', 'invalid\0argument']]
  ]) {
    const result = await runProcess(command, args, { timeoutMs: 10000 });
    await assertLaunchFailureAndRecovery(result, 'ERR_INVALID_ARG_VALUE');
  }
});

test('runProcess reports a missing cwd with piped input and recovers', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-process-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = await runProcess(process.execPath, ['-e', 'console.log("must not run")'], {
    cwd: path.join(dir, 'missing'),
    input: 'ignored prompt',
    timeoutMs: 10000
  });
  await assertLaunchFailureAndRecovery(result, 'ENOENT');
});

test('runProcess reports a file used as cwd and recovers', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-process-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'not-a-directory');
  fs.writeFileSync(file, 'fixture');
  const result = await runProcess(process.execPath, ['-e', 'console.log("must not run")'], {
    cwd: file,
    timeoutMs: 10000
  });
  await assertLaunchFailureAndRecovery(result, 'ENOTDIR');
});
