import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const unit = () => fs.readFileSync(path.join(root, 'deployment/sure-daily-github.service'), 'utf8');
const schedulerDoc = () => fs.readFileSync(path.join(root, 'docs/SCHEDULER.md'), 'utf8');

// One GitHub request may take a 30s attempt, a wait of up to 60s, and two more
// attempts by default: about 3.5 minutes before the execution can finish
const MIN_STOP_TIMEOUT_SECONDS = 4 * 60;

function stopTimeoutSeconds(text) {
  const match = text.match(/^TimeoutStopSec=(\d+)\s*$/m);
  assert.ok(match, 'the service unit should set TimeoutStopSec in whole seconds');
  return Number(match[1]);
}

// On SIGTERM the scheduler waits for an in-flight execution so a commit or
// issue it just created is recorded; systemd SIGKILLs once TimeoutStopSec
// expires, and the unit once shipped 10 seconds, cutting that wait short
test('the shipped service unit gives an in-flight execution time to finish on stop', () => {
  assert.ok(stopTimeoutSeconds(unit()) >= MIN_STOP_TIMEOUT_SECONDS);
});

test('docs/SCHEDULER.md states the stop timeout the shipped unit sets', () => {
  const seconds = stopTimeoutSeconds(unit());
  assert.match(schedulerDoc(), new RegExp(`\`TimeoutStopSec\`[^\\n]*sets it to ${seconds} seconds`));
});
