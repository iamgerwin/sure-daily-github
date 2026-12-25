import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeResults } from '../src/core/executor.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const guide = fs.readFileSync(path.join(root, 'docs/SCHEDULER_SETUP.md'), 'utf8');

function section(heading) {
  const body = guide.split(`### ${heading}`)[1]?.split('\n## ')[0];
  assert.ok(body, `SCHEDULER_SETUP.md should have a ${heading} section`);
  return body;
}

// The meta object of the first example line logged with `message`
function exampleMeta(message) {
  const line = section('Log Entry Examples').split('\n').find(l => l.includes(`] ${message} {`));
  assert.ok(line, `the log examples should show a "${message}" line`);
  return JSON.parse(line.slice(line.indexOf('{')));
}

// `start` only schedules the cron; the old text promised an immediate run,
// so operators expected an issue right after a restart
test('the scheduler guide does not promise an execution on start', () => {
  const behavior = section('Daily Behavior');
  assert.doesNotMatch(behavior, /runs immediately/i);
  assert.match(behavior, /first cron tick/);
});

// Repositories without their own dailyTarget fall back to general.dailyTarget
// (default 1); the old text said they were skipped
test('the scheduler guide does not say a repository without a dailyTarget is skipped', () => {
  assert.doesNotMatch(section('Daily Behavior'), /Skipped \(no daily target set\)/);
  assert.match(section('Daily Behavior'), /general\.dailyTarget/);
});

test('the scheduler guide log examples carry the fields the code logs', () => {
  const scheduler = fs.readFileSync(path.join(root, 'src/core/scheduler.js'), 'utf8');
  const started = scheduler.match(/logger\.info\('Scheduler started', \{([\s\S]*?)\}\);/)?.[1];
  assert.ok(started, 'scheduler.js should log "Scheduler started"');
  const loggedKeys = [...started.matchAll(/^\s*(\w+):/gm)].map(m => m[1]);
  assert.deepEqual(Object.keys(exampleMeta('Scheduler started')), loggedKeys);

  assert.deepEqual(Object.keys(exampleMeta('Execution completed')), Object.keys(summarizeResults([])));
});

// The scheduler keeps a tick in flight through the babysit scan, so a limit
// sized for the commit/issue execution alone restarts a healthy scan
test('the scheduler guide says SDG_MAX_EXECUTION_MINUTES covers the babysit scan', () => {
  const hung = section('Hung scheduler detection');
  assert.match(hung, /babysit scan that follows the execution counts as in flight/);
  assert.match(hung, /`phase` field \(`execution` or `babysit`\)/);
  const scheduler = fs.readFileSync(path.join(root, 'src/core/scheduler.js'), 'utf8');
  assert.match(scheduler, /this\.phase = 'babysit'/);
});
