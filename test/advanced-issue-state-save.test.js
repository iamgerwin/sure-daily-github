import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdvancedIssueHandler from '../src/github/advanced-issue-handler.js';

const savedState = {
  lastDailyReset: '2026-12-05T00:00:00.000Z',
  repositories: {
    'me/demo': {
      issuesCreatedToday: 2,
      todayTarget: 4,
      targetRange: { min: 3, max: 5 },
      lastIssueTime: '2026-12-05T08:00:00.000Z',
      nextIssueTime: Date.parse('2026-12-05T09:00:00.000Z')
    }
  }
};

const nextState = {
  ...savedState,
  repositories: {
    'me/demo': {
      ...savedState.repositories['me/demo'],
      issuesCreatedToday: 3,
      lastIssueTime: '2026-12-05T09:00:00.000Z',
      nextIssueTime: Date.parse('2026-12-05T10:00:00.000Z')
    }
  }
};

async function createHandler(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdg-issue-save-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const handler = new AdvancedIssueHandler();
  handler.stateFile = path.join(dir, 'data', 'issue-state.json');
  return handler;
}

for (const stage of ['writeFile', 'rename']) {
  test(`saveState preserves progress and recovers after a failed ${stage}`, async (t) => {
    const handler = await createHandler(t);
    await handler.saveState(savedState);
    const originalBytes = await fs.readFile(handler.stateFile, 'utf8');
    const tmpFile = `${handler.stateFile}.${process.pid}.tmp`;
    const failure = Object.assign(new Error(`simulated ${stage} failure`), {
      code: stage === 'writeFile' ? 'ENOSPC' : 'EIO'
    });
    const original = fs[stage];
    let attempts = 0;
    const mock = t.mock.method(fs, stage, async (...args) => {
      if (args[0] !== tmpFile) return original(...args);
      attempts++;
      if (stage === 'writeFile') {
        // A disk-full write may leave truncated JSON before rejecting.
        await original(tmpFile, '{"repositories":');
      } else {
        // The entire replacement was written, but could not be published.
        assert.deepEqual(JSON.parse(await fs.readFile(tmpFile, 'utf8')), nextState);
      }
      throw failure;
    });

    await assert.rejects(handler.saveState(nextState), error => error === failure);
    assert.equal(attempts, 1);
    assert.equal(await fs.readFile(handler.stateFile, 'utf8'), originalBytes);
    assert.deepEqual(await handler.loadState(), savedState);
    assert.deepEqual(await fs.readdir(path.dirname(handler.stateFile)), ['issue-state.json']);

    mock.mock.restore();
    await handler.saveState(nextState);
    assert.deepEqual(await handler.loadState(), nextState);
    assert.deepEqual(await fs.readdir(path.dirname(handler.stateFile)), ['issue-state.json']);
  });
}

test('saveState removes an unpublished first save and can retry from a fresh handler', async (t) => {
  const handler = await createHandler(t);
  const tmpFile = `${handler.stateFile}.${process.pid}.tmp`;
  const failure = Object.assign(new Error('simulated first rename failure'), { code: 'EIO' });
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (...args) => {
    if (args[0] !== tmpFile) return rename(...args);
    assert.deepEqual(JSON.parse(await fs.readFile(tmpFile, 'utf8')), savedState);
    throw failure;
  });

  await assert.rejects(handler.saveState(savedState), error => error === failure);
  await assert.rejects(fs.access(handler.stateFile), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.dirname(handler.stateFile)), []);
  assert.deepEqual(await handler.loadState(), { lastDailyReset: null, repositories: {} });

  mock.mock.restore();
  const restarted = new AdvancedIssueHandler();
  restarted.stateFile = handler.stateFile;
  await restarted.saveState(savedState);
  assert.deepEqual(await restarted.loadState(), savedState);
  assert.deepEqual(await fs.readdir(path.dirname(handler.stateFile)), ['issue-state.json']);
});
