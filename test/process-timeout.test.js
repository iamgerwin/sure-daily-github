import test from 'node:test';
import assert from 'node:assert/strict';
import { runProcess, killActiveEngines } from '../src/utils/process.js';

async function assertRecovery() {
  const result = await runProcess(process.execPath, ['-e', 'console.log("recovered")'], { timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.error, null);
  assert.equal(result.stdout, 'recovered\n');
  assert.equal(result.stderr, '');
}

test('runProcess preserves a timeout even when SIGTERM cleanup exits successfully', { skip: process.platform === 'win32', timeout: 20000 }, async (t) => {
  t.after(() => killActiveEngines({ graceMs: 100 }));
  const script = `
    process.on('SIGTERM', () => {
      process.stderr.write('cleanup complete\\n', () => process.exit(0));
    });
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  const result = await runProcess(process.execPath, ['-e', script], { timeoutMs: 3000 });

  assert.equal(result.stdout, 'ready\n', 'handler was installed before the timeout');
  assert.equal(result.stderr, 'cleanup complete\n');
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, true, 'a successful cleanup must not turn a timed-out run into a pass');
  assert.equal(result.error, null);
  await assertRecovery();
});

test('runProcess escalates a timeout to SIGKILL when SIGTERM is ignored', { skip: process.platform === 'win32', timeout: 20000 }, async (t) => {
  t.after(() => killActiveEngines({ graceMs: 100 }));
  const script = `
    process.on('SIGTERM', () => process.stderr.write('ignored SIGTERM\\n'));
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  const result = await runProcess(process.execPath, ['-e', script], { timeoutMs: 3000 });

  assert.equal(result.stdout, 'ready\n', 'handler was installed before the timeout');
  assert.equal(result.stderr, 'ignored SIGTERM\n', 'SIGTERM was attempted before escalation');
  assert.equal(result.code, null);
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.timedOut, true);
  assert.equal(result.error, null);
  await assertRecovery();
});
