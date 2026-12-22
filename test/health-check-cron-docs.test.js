import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Crontab lines (five schedule fields, then the command) that run the health check
function healthCheckCronLines(file) {
  return fs.readFileSync(path.join(root, file), 'utf8')
    .split('\n')
    .filter(line => /^(\S+\s+){5}.*scripts\/health-check\.sh/.test(line.trim()));
}

// One run already restarts a stopped service before checking the heartbeat,
// so a second entry only doubles every log line and races a second restart
for (const file of ['README.md', 'docs/SCHEDULER_SETUP.md']) {
  test(`${file} installs at most one health check cron entry`, () => {
    const lines = healthCheckCronLines(file);
    assert.ok(lines.length >= 1, `${file} should show the health check crontab entry`);
    assert.equal(lines.length, 1, `${file} lists overlapping entries:\n${lines.join('\n')}`);
  });
}

test('the documented production crontab entry also enables the hang check', () => {
  const [line] = healthCheckCronLines('docs/SCHEDULER_SETUP.md');
  const schedule = line.trim().split(/\s+/)[0];
  const limit = Number(line.match(/HEARTBEAT_MAX_AGE_MINUTES=(\d+)/)?.[1]);
  assert.ok(limit > 0, 'the entry should set HEARTBEAT_MAX_AGE_MINUTES');
  // The limit must exceed the cron interval, or every healthy scheduler restarts
  const interval = Number(schedule.match(/^\*\/(\d+)$/)?.[1]);
  assert.ok(limit > interval, `HEARTBEAT_MAX_AGE_MINUTES=${limit} should exceed the ${interval}-minute interval`);
});
