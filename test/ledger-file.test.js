import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { readLedgerObject } from '../src/utils/ledger-file.js';

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-ledger-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.json');
}

function captureStderr(t) {
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  return lines;
}

test('a missing ledger reads as null without a report or .bak', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);

  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.deepEqual(errors, []);
  assert.equal(fs.existsSync(`${filePath}.bak`), false);
});

test('a valid ledger object is returned as parsed', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  fs.writeFileSync(filePath, '{"me/demo#7": {"headSha": "abc"}}');

  assert.deepEqual(readLedgerObject(filePath, 'test ledger'), { 'me/demo#7': { headSha: 'abc' } });
  assert.deepEqual(errors, []);
});

test('a ledger saved with a UTF-8 byte order mark is read, not reset', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  fs.writeFileSync(filePath, '\uFEFF{"me/demo#7": {"rounds": 3}}');

  assert.deepEqual(readLedgerObject(filePath, 'test ledger'), { 'me/demo#7': { rounds: 3 } });
  assert.deepEqual(errors, []);
  assert.equal(fs.existsSync(`${filePath}.bak`), false);
});

test('only a leading byte order mark is skipped; a broken body is still backed up', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  fs.writeFileSync(filePath, '\uFEFF{"me/demo#7": ');

  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '\uFEFF{"me/demo#7": ');
  assert.equal(errors.length, 1);
});

test('an unparsable ledger is copied to .bak and the report says so', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  fs.writeFileSync(filePath, '{"me/demo#7": ');

  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{"me/demo#7": ');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Error loading test ledger/);
  assert.match(errors[0], /the original is kept at .*ledger\.json\.bak/);
});

test('the same broken contents are reported once, new contents again', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  fs.writeFileSync(filePath, '[]');

  readLedgerObject(filePath, 'test ledger');
  readLedgerObject(filePath, 'test ledger');
  assert.equal(errors.length, 1);

  fs.writeFileSync(filePath, '"text"');
  readLedgerObject(filePath, 'test ledger');
  assert.equal(errors.length, 2);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '[]', 'the earlier backup is kept');
  assert.match(errors[1], /the original is kept at .*ledger\.json\.bak-\d+$/);
  assert.equal(fs.readFileSync(errors[1].match(/kept at (.*)$/)[1], 'utf8'), '"text"');
});

test('invalid JSON shapes are backed up instead of returned as ledger objects', async (t) => {
  for (const raw of ['null', '[]', '"text"', '42', 'true']) {
    await t.test(raw, (t) => {
      const filePath = tmpFile(t);
      const errors = captureStderr(t);
      fs.writeFileSync(filePath, raw);

      assert.equal(readLedgerObject(filePath, 'test ledger'), null);
      assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), raw);
      assert.equal(fs.readFileSync(filePath, 'utf8'), raw, 'reading does not replace the original');
      assert.equal(errors.length, 1);
      assert.match(errors[0], /not a JSON object/);
    });
  }
});

test('repeated reads copy identical corruption once and changed corruption again', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  const copy = t.mock.method(fs, 'copyFileSync');
  fs.writeFileSync(filePath, '{broken');

  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(copy.mock.callCount(), 1);
  assert.deepEqual(copy.mock.calls[0].arguments, [filePath, `${filePath}.bak`]);

  fs.writeFileSync(filePath, '{different');
  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(copy.mock.callCount(), 2);
  assert.equal(errors.length, 2);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{broken', 'the earlier backup is kept');
  assert.match(copy.mock.calls[1].arguments[1], /ledger\.json\.bak-\d+$/);
  assert.equal(fs.readFileSync(copy.mock.calls[1].arguments[1], 'utf8'), '{different');
});

test('a valid read resets deduplication so identical later corruption is backed up again', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  const copy = t.mock.method(fs, 'copyFileSync');
  fs.writeFileSync(filePath, '{broken');
  assert.equal(readLedgerObject(filePath, 'test ledger'), null);

  fs.writeFileSync(filePath, '{}');
  assert.deepEqual(readLedgerObject(filePath, 'test ledger'), {});
  assert.equal(errors.length, 1, 'recovery does not report an error');
  assert.equal(copy.mock.callCount(), 1, 'valid data is not backed up');
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{broken', 'recovery preserves the earlier backup');

  // A new incident with the same bytes must not be hidden by the old cache.
  // It is reported again; the backup that already holds those bytes is reused.
  fs.writeFileSync(filePath, '{broken');
  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(copy.mock.callCount(), 1);
  assert.equal(errors.length, 2);
  assert.match(errors[1], /the original is kept at .*ledger\.json\.bak$/);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{broken');
});

test('backup deduplication is independent for ledgers with identical corrupt contents', (t) => {
  const first = tmpFile(t);
  const second = tmpFile(t);
  const errors = captureStderr(t);
  const copy = t.mock.method(fs, 'copyFileSync');
  for (const filePath of [first, second]) {
    fs.writeFileSync(filePath, '{broken');
    assert.equal(readLedgerObject(filePath, 'test ledger'), null);
    assert.equal(readLedgerObject(filePath, 'test ledger'), null);
    assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{broken');
  }
  assert.deepEqual(copy.mock.calls.map(call => call.arguments), [
    [first, `${first}.bak`],
    [second, `${second}.bak`]
  ]);
  assert.equal(errors.length, 2);
});

test('a ledger that cannot be copied is not reported as kept at .bak', (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  // A directory at the ledger path fails both the read and the copy
  fs.mkdirSync(filePath);

  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(fs.existsSync(`${filePath}.bak`), false);
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], /is kept at/);
  assert.match(errors[0], /could not be copied to .*ledger\.json\.bak .*the next save replaces it/);
});

test('an unreadable (permission denied) ledger is not reported as kept at .bak', { skip: process.getuid?.() === 0 && 'root reads any file' }, (t) => {
  const filePath = tmpFile(t);
  const errors = captureStderr(t);
  fs.writeFileSync(filePath, '{"me/demo#7": {"headSha": "abc"}}');
  // Removing the temp directory unlinks the file regardless of its mode
  fs.chmodSync(filePath, 0o000);

  assert.equal(readLedgerObject(filePath, 'test ledger'), null);
  assert.equal(fs.existsSync(`${filePath}.bak`), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /EACCES/);
  assert.match(errors[0], /could not be copied/);
});
