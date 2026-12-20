import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { runProcess } from '../src/utils/process.js';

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
