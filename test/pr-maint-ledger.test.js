import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PrMaintLedger, emptyState, repoState } from '../src/utils/pr-maint-ledger.js';
import { recordEscalation } from '../src/core/pr-maint.js';

function tmpLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-pr-maint-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'nested', 'state.json');
  return { filePath, ledger: new PrMaintLedger({ filePath }) };
}

function writeRaw(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('PrMaintLedger reads its path from SDG_PR_MAINT_STATE_FILE', (t) => {
  process.env.SDG_PR_MAINT_STATE_FILE = '/tmp/custom-pr-maint.json';
  t.after(() => delete process.env.SDG_PR_MAINT_STATE_FILE);
  assert.equal(new PrMaintLedger().filePath, '/tmp/custom-pr-maint.json');
});

test('a missing, unparsable or non-object ledger loads as the empty state', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  assert.deepEqual(ledger.load(), emptyState());
  for (const content of ['{not json', 'null', '[]', '"text"', '42']) {
    writeRaw(filePath, content);
    assert.deepEqual(ledger.load(), emptyState(), content);
  }
});

test('an unreadable ledger is kept as .bak so its breaker and budget can be recovered', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  const broken = '{"breaker": {"until": 99999}, "writes": [1, 2';
  writeRaw(filePath, broken);
  ledger.load();
  ledger.save(emptyState());

  assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), broken);
});

test('a readable ledger leaves no .bak behind', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  ledger.save(emptyState());
  ledger.load();
  assert.equal(fs.existsSync(`${filePath}.bak`), false);
});

test('save then load round-trips and leaves no temp file behind', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  const state = {
    breaker: { trippedAt: 1, until: 2, from: 'act', to: 'shadow', reason: 'rate: cap', pr: 3 },
    writes: [10, 20],
    repos: { 'me/demo': { prs: { 7: { stickyCommentId: 9 } }, escalations: {}, dashboard: { number: 1 } } }
  };
  ledger.save(state);
  assert.deepEqual(ledger.load(), state);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['state.json']);
});

test('fields of the wrong shape fall back to defaults and keep the rest', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  writeRaw(filePath, JSON.stringify({
    breaker: 'tripped',
    writes: { 0: 1 },
    repos: null,
    extra: 'kept'
  }));
  assert.deepEqual(ledger.load(), { ...emptyState(), extra: 'kept' });

  writeRaw(filePath, JSON.stringify({ breaker: { until: 'later' }, writes: [5, null, 'x', 6], repos: [] }));
  assert.deepEqual(ledger.load(), { breaker: null, writes: [5, 6], repos: {} });
});

test('the loaded state works with the executor write-window filter', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  writeRaw(filePath, JSON.stringify({ writes: 'oops', repos: { 'me/demo': null } }));
  const state = ledger.load();
  // The same expression the pr-maint executor uses to count recent writes
  assert.deepEqual((state.writes || []).filter(at => at > 0), []);
  assert.deepEqual(repoState(state, 'me', 'demo'), { prs: {}, escalations: {}, dashboard: {} });
});

test('repoState keys repositories case-insensitively and repairs bad sub-fields', () => {
  const state = emptyState();
  state.repos['me/demo'] = { prs: 'bad', escalations: [], dashboard: null, extra: 1 };
  const entry = repoState(state, 'Me', 'Demo');
  assert.deepEqual(entry, { prs: {}, escalations: {}, dashboard: {}, extra: 1 });
  entry.prs['7'] = { stickyCommentId: 1 };
  assert.equal(repoState(state, 'me', 'demo').prs['7'].stickyCommentId, 1);
});

test('repoState keeps existing well-formed entries untouched', () => {
  const state = emptyState();
  const prs = { 1: { a: 1 } };
  state.repos['me/demo'] = { prs, escalations: {}, dashboard: { number: 4 } };
  const entry = repoState(state, 'me', 'demo');
  assert.equal(entry.prs, prs);
  assert.equal(entry.dashboard.number, 4);
});

test('repoState drops per-PR records that are not objects and keeps the rest', () => {
  const state = emptyState();
  state.repos['me/demo'] = {
    prs: { 1: 'oops', 2: null, 3: [], 4: { stickyCommentId: 9 } },
    escalations: { 1: 42, 2: { reason: 'flapping', active: true } }
  };
  const entry = repoState(state, 'me', 'demo');
  assert.deepEqual(entry.prs, { 4: { stickyCommentId: 9 } });
  assert.deepEqual(entry.escalations, { 2: { reason: 'flapping', active: true } });
  // pr-maint writes onto these records after a write goes through
  assert.doesNotThrow(() => { entry.prs['4'].stickyHash = 'h'; });
});

test('repoState repairs escalation history and clears so the next escalation can be recorded', () => {
  const now = Date.UTC(2026, 9, 17, 12);
  const state = emptyState();
  state.repos['me/demo'] = {
    escalations: {
      5: { reason: 'stuck', active: false, history: 'x', clears: { 0: 1 } },
      6: { reason: 'stuck', active: false, history: [now - 1000, null, 'y'], clears: [now - 500, 'z'] }
    }
  };
  const entry = repoState(state, 'me', 'demo');
  assert.deepEqual(entry.escalations['5'].history, []);
  assert.deepEqual(entry.escalations['5'].clears, []);
  assert.deepEqual(entry.escalations['6'].history, [now - 1000]);
  assert.deepEqual(entry.escalations['6'].clears, [now - 500]);

  const recorded = recordEscalation(entry.escalations, 5, { reason: 'stuck', headSha: 'a'.repeat(40), now });
  assert.equal(recorded.active, true);
  assert.deepEqual(recorded.history, [now]);
  assert.equal(recordEscalation(entry.escalations, 6, { reason: 'stuck', headSha: 'a'.repeat(40), now }).history.length, 2);
});

test('repoState leaves escalations without history or clears as they are', () => {
  const state = emptyState();
  state.repos['me/demo'] = { escalations: { 7: { reason: 'stuck', active: true } } };
  assert.deepEqual(repoState(state, 'me', 'demo').escalations['7'], { reason: 'stuck', active: true });
});

test('a failed save removes its temp file and rethrows', (t) => {
  const { filePath, ledger } = tmpLedger(t);
  // A directory at the ledger path makes the rename fail after the temp file is written
  fs.mkdirSync(filePath, { recursive: true });
  assert.throws(() => ledger.save(emptyState()));
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['state.json']);
});

for (const stage of ['mkdir', 'write', 'rename']) {
  test(`a ${stage} failure preserves the saved maintenance budget and permits recovery`, (t) => {
    const { filePath, ledger } = tmpLedger(t);
    const original = {
      breaker: { until: 2000, reason: 'write budget' },
      writes: [100, 200],
      repos: {
        'me/demo': {
          prs: { 7: { stickyCommentId: 9, stickyHash: 'old' } },
          escalations: { 7: { active: true, history: [100] } },
          dashboard: { number: 10 }
        }
      }
    };
    ledger.save(original);
    const savedBytes = fs.readFileSync(filePath, 'utf8');
    const pending = structuredClone(original);
    pending.writes.push(300);
    pending.repos['me/demo'].prs['7'].stickyHash = 'new';
    const tmpFile = `${filePath}.${process.pid}.tmp`;
    const failure = Object.assign(new Error(`injected ${stage} failure`), {
      code: stage === 'write' ? 'ENOSPC' : 'EACCES'
    });
    const method = { mkdir: 'mkdirSync', write: 'writeFileSync', rename: 'renameSync' }[stage];
    const realMethod = fs[method];
    const realWrite = fs.writeFileSync;
    let attempts = 0;
    const mock = t.mock.method(fs, method, (...args) => {
      const target = stage === 'mkdir' ? path.dirname(filePath) : tmpFile;
      if (args[0] !== target) return realMethod(...args);
      attempts++;
      // Simulate a disk filling after part of the temporary file was written.
      if (stage === 'write') realWrite(tmpFile, '{"breaker":');
      throw failure;
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => ledger.save(pending), error => error === failure);
      assert.equal(fs.readFileSync(filePath, 'utf8'), savedBytes);
      assert.deepEqual(new PrMaintLedger({ filePath }).load(), original);
      assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['state.json']);
    }
    assert.equal(attempts, 2, 'both save attempts reached the injected failure');
    assert.equal(pending.writes.length, 3, 'failed saves do not mutate the caller state');
    assert.equal(pending.repos['me/demo'].prs['7'].stickyHash, 'new');

    mock.mock.restore();
    ledger.save(pending);
    assert.deepEqual(new PrMaintLedger({ filePath }).load(), pending);
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['state.json']);
  });
}
