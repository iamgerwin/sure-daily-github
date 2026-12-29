import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { backupFileSync } from '../src/utils/backup-file.js';

function tmpFile(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-backup-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'state.json');
  if (content !== undefined) fs.writeFileSync(filePath, content);
  return filePath;
}

const backupsOf = (filePath) => fs.readdirSync(path.dirname(filePath))
  .filter(name => name.startsWith(`${path.basename(filePath)}.bak`))
  .sort();

test('the first backup goes to <file>.bak', (t) => {
  const filePath = tmpFile(t, '{broken');
  assert.equal(backupFileSync(filePath), `${filePath}.bak`);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{broken');
});

test('a different later file keeps the earlier .bak and gets a stamped copy', (t) => {
  const filePath = tmpFile(t, '{first');
  backupFileSync(filePath);
  fs.writeFileSync(filePath, '{second');

  const backup = backupFileSync(filePath, { now: () => 1700000000000 });

  assert.equal(backup, `${filePath}.bak-1700000000000`);
  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), '{first');
  assert.equal(fs.readFileSync(backup, 'utf8'), '{second');
});

test('unchanged bytes reuse the backup that already holds them', (t) => {
  const filePath = tmpFile(t, '{first');
  backupFileSync(filePath);
  fs.writeFileSync(filePath, '{second');
  const stamped = backupFileSync(filePath, { now: () => 1 });

  assert.equal(backupFileSync(filePath, { now: () => 2 }), stamped);
  fs.writeFileSync(filePath, '{first');
  assert.equal(backupFileSync(filePath, { now: () => 3 }), `${filePath}.bak`);
  assert.deepEqual(backupsOf(filePath), ['state.json.bak', 'state.json.bak-1']);
});

test('sibling files that only share the prefix are not treated as backups', (t) => {
  const filePath = tmpFile(t, '{broken');
  fs.writeFileSync(`${filePath}.bak-old`, '{broken');
  fs.writeFileSync(`${filePath}.bakery`, '{broken');

  assert.equal(backupFileSync(filePath), `${filePath}.bak`);
});

test('a directory at .bak makes the copy fail instead of picking another name', (t) => {
  const filePath = tmpFile(t, '{broken');
  fs.mkdirSync(`${filePath}.bak`);

  assert.throws(() => backupFileSync(filePath));
  assert.deepEqual(backupsOf(filePath), ['state.json.bak']);
});

test('a file that cannot be read throws and writes no backup', (t) => {
  const filePath = tmpFile(t);
  fs.mkdirSync(filePath);

  assert.throws(() => backupFileSync(filePath));
  assert.deepEqual(backupsOf(filePath), []);
});
