import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StateManager } from '../src/utils/state.js';
import AdvancedIssueHandler from '../src/github/advanced-issue-handler.js';
import { syncFileSync, syncDirSync, syncFile, writeFileDurableSync } from '../src/utils/durable-file.js';
import { FixerLedger } from '../src/utils/fixer-ledger.js';
import { BabysitterLedger } from '../src/utils/babysitter-ledger.js';
import { PrMaintLedger, emptyState } from '../src/utils/pr-maint-ledger.js';

const errorWithCode = (code) => Object.assign(new Error(`simulated ${code}`), { code });

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-durable-'));
}

// Records open/fsync/close/rename in order, mapping each fd to its path
function traceSyncCalls(t) {
  const events = [];
  const paths = new Map();
  const { openSync, fsyncSync, renameSync } = fs;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    const fd = openSync(file, ...rest);
    paths.set(fd, file);
    return fd;
  });
  t.mock.method(fs, 'fsyncSync', (fd) => {
    events.push(['fsync', paths.get(fd)]);
    return fsyncSync(fd);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    events.push(['rename', from, to]);
    return renameSync(from, to);
  });
  return events;
}

test('state save flushes the temp file before the rename and the directory after it', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'state.json');
  const sm = new StateManager({ filePath });
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  const events = traceSyncCalls(t);

  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });

  assert.deepEqual(events, [
    ['fsync', tmpFile],
    ['rename', tmpFile, filePath],
    ['fsync', dir]
  ]);
  assert.equal(new StateManager({ filePath }).getRepoState('me', 'demo').totals.commits, 1);
});

test('state save that cannot flush the temp file fails and keeps the previous state', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'state.json');
  const sm = new StateManager({ filePath });
  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });
  const before = fs.readFileSync(filePath, 'utf8');

  t.mock.method(fs, 'fsyncSync', () => { throw errorWithCode('EIO'); });
  assert.throws(
    () => sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' }),
    /Could not save state to .*: simulated EIO/
  );
  fs.fsyncSync.mock.restore();

  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'removes the unflushed temp file');
  assert.equal(sm.getCounts('me', 'demo').daily, 1, 'rolls the unsaved action back');
});

for (const code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']) {
  test(`state save still succeeds on a filesystem that cannot flush files (${code})`, (t) => {
    const filePath = path.join(tmpDir(), 'state.json');
    const sm = new StateManager({ filePath });
    t.mock.method(fs, 'fsyncSync', () => { throw errorWithCode(code); });

    sm.recordAction('me', 'demo', { type: 'issue', timezone: 'UTC' });
    assert.equal(new StateManager({ filePath }).getRepoState('me', 'demo').totals.issues, 1);
  });
}

test('state save still succeeds when the directory cannot be opened or flushed', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'state.json');
  const sm = new StateManager({ filePath });
  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (file === dir) throw errorWithCode('EISDIR');
    return openSync(file, ...rest);
  });

  sm.recordAction('me', 'demo', { type: 'commit', timezone: 'UTC' });
  assert.equal(new StateManager({ filePath }).getRepoState('me', 'demo').totals.commits, 1);
});

test('syncFileSync closes the file even when the flush fails', (t) => {
  const file = path.join(tmpDir(), 'f.json');
  fs.writeFileSync(file, '{}');
  const closed = [];
  const closeSync = fs.closeSync;
  t.mock.method(fs, 'closeSync', (fd) => { closed.push(fd); return closeSync(fd); });
  t.mock.method(fs, 'fsyncSync', () => { throw errorWithCode('EIO'); });

  assert.throws(() => syncFileSync(file), /simulated EIO/);
  assert.equal(closed.length, 1);
});

test('syncFileSync throws for a missing file and syncDirSync never throws', () => {
  const dir = tmpDir();
  assert.throws(() => syncFileSync(path.join(dir, 'missing.json')), { code: 'ENOENT' });
  assert.doesNotThrow(() => syncDirSync(path.join(dir, 'missing-dir')));
  assert.doesNotThrow(() => syncDirSync(dir));
});

test('syncFile tolerates an unsupported flush but rejects an I/O error', async (t) => {
  const file = path.join(tmpDir(), 'f.json');
  fs.writeFileSync(file, '{}');
  let code = 'ENOTSUP';
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args) => {
    const handle = await open(...args);
    handle.sync = async () => { throw errorWithCode(code); };
    return handle;
  });

  await syncFile(file);
  code = 'EIO';
  await assert.rejects(syncFile(file), /simulated EIO/);
});

test('advanced issue state save flushes the temp file before the rename and the directory after it', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sdg-durable-issue-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const handler = new AdvancedIssueHandler();
  handler.stateFile = path.join(dir, 'issue-state.json');
  const tmpFile = `${handler.stateFile}.${process.pid}.tmp`;

  const events = [];
  const { open, rename } = fsp;
  t.mock.method(fsp, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { events.push(['sync', file]); return sync(); };
    return handle;
  });
  t.mock.method(fsp, 'rename', async (from, to) => {
    events.push(['rename', from, to]);
    return rename(from, to);
  });

  const saved = { lastDailyReset: '2026-12-24', repositories: { 'me/demo': { issuesCreatedToday: 2 } } };
  await handler.saveState(saved);

  assert.deepEqual(events, [
    ['sync', tmpFile],
    ['rename', tmpFile, handler.stateFile],
    ['sync', dir]
  ]);
  assert.deepEqual(JSON.parse(await fsp.readFile(handler.stateFile, 'utf8')), saved);
});

test('advanced issue state save that cannot flush the temp file fails and keeps the previous file', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sdg-durable-issue-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const handler = new AdvancedIssueHandler();
  handler.stateFile = path.join(dir, 'issue-state.json');
  const first = { lastDailyReset: '2026-12-24', repositories: {} };
  await handler.saveState(first);
  const before = await fsp.readFile(handler.stateFile, 'utf8');

  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args) => {
    const handle = await open(...args);
    handle.sync = async () => { throw errorWithCode('EIO'); };
    return handle;
  });
  await assert.rejects(handler.saveState({ ...first, lastDailyReset: '2026-12-25' }), /simulated EIO/);
  fsp.open.mock.restore();

  assert.equal(await fsp.readFile(handler.stateFile, 'utf8'), before);
  assert.deepEqual(await fsp.readdir(dir), ['issue-state.json']);
});

test('writeFileDurableSync flushes the temp file before the rename and the directory after it', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'ledger.json');
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  const events = traceSyncCalls(t);

  writeFileDurableSync(filePath, '{"a":1}');

  assert.deepEqual(events, [
    ['fsync', tmpFile],
    ['rename', tmpFile, filePath],
    ['fsync', dir]
  ]);
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{"a":1}');
});

test('writeFileDurableSync that cannot flush the temp file throws and keeps the previous file', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'ledger.json');
  writeFileDurableSync(filePath, 'old');

  t.mock.method(fs, 'fsyncSync', () => { throw errorWithCode('EIO'); });
  assert.throws(() => writeFileDurableSync(filePath, 'new'), /simulated EIO/);
  fs.fsyncSync.mock.restore();

  assert.equal(fs.readFileSync(filePath, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['ledger.json'], 'removes the unflushed temp file');
});

test('writeFileDurableSync removes the temp file when the rename fails', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'ledger.json');
  t.mock.method(fs, 'renameSync', () => { throw errorWithCode('EXDEV'); });

  assert.throws(() => writeFileDurableSync(filePath, 'new'), /simulated EXDEV/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('writeFileDurableSync still writes on a filesystem that cannot flush files or the directory', (t) => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'ledger.json');
  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (file === dir) throw errorWithCode('EISDIR');
    return openSync(file, ...rest);
  });
  t.mock.method(fs, 'fsyncSync', () => { throw errorWithCode('ENOTSUP'); });

  writeFileDurableSync(filePath, 'kept');
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'kept');
});

const LEDGER_SAVES = [
  ['conflict-fixer', (filePath) => new FixerLedger({ filePath }).save({ 'me/demo#1': { headSha: 'abc', status: 'fixed' } })],
  ['babysitter', (filePath) => new BabysitterLedger({ filePath }).save()],
  ['pr-maint', (filePath) => new PrMaintLedger({ filePath }).save(emptyState())]
];

for (const [label, save] of LEDGER_SAVES) {
  test(`${label} ledger save flushes the temp file before the rename and the directory after it`, (t) => {
    const dir = path.join(tmpDir(), 'data');
    const filePath = path.join(dir, 'ledger.json');
    const tmpFile = `${filePath}.${process.pid}.tmp`;
    const events = traceSyncCalls(t);

    save(filePath);

    assert.deepEqual(events, [
      ['fsync', tmpFile],
      ['rename', tmpFile, filePath],
      ['fsync', dir]
    ]);
    assert.equal(typeof JSON.parse(fs.readFileSync(filePath, 'utf8')), 'object');
  });

  test(`${label} ledger save that cannot flush fails and leaves no temp file`, (t) => {
    const dir = tmpDir();
    const filePath = path.join(dir, 'ledger.json');
    t.mock.method(fs, 'fsyncSync', () => { throw errorWithCode('EIO'); });

    assert.throws(() => save(filePath), /simulated EIO/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}
