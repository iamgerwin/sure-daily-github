import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Logger } from '../src/utils/logger.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = ['2026-10-01.log', '2026-10-02.log', '2026-10-30.log', 'systemd.log'];
  for (const name of names) fs.writeFileSync(path.join(dir, name), `${name}\n`);
  return { dir, names, logger: new Logger({ logDir: dir, color: false }) };
}

test('retention tolerates a directory read failure and recovers on a later scan', (t) => {
  const { dir, names, logger } = fixture(t);
  const readdir = fs.readdirSync;
  const readMock = t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === dir) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
    return readdir(target, ...args);
  });
  const now = new Date('2026-10-30T12:00:00Z');

  assert.deepEqual(logger.pruneOldLogs(2, now), []);
  assert.deepEqual(readdir(dir).sort(), names);
  readMock.mock.restore();

  assert.deepEqual(logger.pruneOldLogs(2, now).sort(), names.slice(0, 2));
  assert.deepEqual(readdir(dir).sort(), names.slice(2));
});

test('retention skips a failed deletion, continues pruning, and retries the remaining file', (t) => {
  const { dir, names, logger } = fixture(t);
  const rm = fs.rmSync;
  const blocked = path.join(dir, names[0]);
  const attempts = [];
  const deleteMock = t.mock.method(fs, 'rmSync', (target, options) => {
    attempts.push(target);
    if (target === blocked) throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    return rm(target, options);
  });
  const now = new Date('2026-10-30T12:00:00Z');

  assert.deepEqual(logger.pruneOldLogs(2, now), [names[1]]);
  assert.deepEqual(attempts.sort(), names.slice(0, 2).map(name => path.join(dir, name)));
  assert.deepEqual(fs.readdirSync(dir).sort(), [names[0], ...names.slice(2)]);
  assert.equal(fs.readFileSync(blocked, 'utf8'), `${names[0]}\n`);
  deleteMock.mock.restore();

  assert.deepEqual(logger.pruneOldLogs(2, now), [names[0]]);
  assert.deepEqual(fs.readdirSync(dir).sort(), names.slice(2));
});

test('failed retention does not block logging and is retried on the next UTC day', (t) => {
  const { dir, logger } = fixture(t);
  const oldDate = new Date();
  oldDate.setUTCDate(oldDate.getUTCDate() - 10);
  const oldFile = path.join(dir, `${oldDate.toISOString().split('T')[0]}.log`);
  fs.writeFileSync(oldFile, 'expired\n');
  const originalRetention = process.env.LOG_RETENTION_DAYS;
  const originalLevel = process.env.LOG_LEVEL;
  t.after(() => {
    if (originalRetention === undefined) delete process.env.LOG_RETENTION_DAYS;
    else process.env.LOG_RETENTION_DAYS = originalRetention;
    if (originalLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLevel;
  });
  process.env.LOG_RETENTION_DAYS = '2';
  process.env.LOG_LEVEL = 'info';
  const readdir = fs.readdirSync;
  let scans = 0;
  let failing = true;
  t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === dir) {
      scans++;
      if (failing) throw Object.assign(new Error('disk error'), { code: 'EIO' });
    }
    return readdir(target, ...args);
  });
  const output = [];
  t.mock.method(console, 'log', line => output.push(line));
  const errors = [];
  t.mock.method(console, 'error', line => errors.push(line));

  logger.info('retention failed but append works');
  const day = logger.lastPrunedDay;
  assert.equal(scans, 1);
  assert.match(fs.readFileSync(path.join(dir, `${day}.log`), 'utf8'), /retention failed but append works/);
  assert.equal(output.length, 1);
  assert.deepEqual(errors, []);

  failing = false;
  logger.pruneIfDue(new Date(`${day}T23:59:59Z`));
  assert.equal(scans, 1, 'a failed scan still respects the once-per-day limit');
  assert.ok(fs.existsSync(oldFile));
  const tomorrow = new Date(`${day}T00:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  logger.pruneIfDue(tomorrow);
  assert.equal(scans, 2, 'the next UTC day retries pruning');
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.readFileSync(path.join(dir, 'systemd.log'), 'utf8'), 'systemd.log\n');
  assert.match(fs.readFileSync(path.join(dir, `${day}.log`), 'utf8'), /retention failed but append works/);
});
