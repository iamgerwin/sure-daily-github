import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateManager } from '../src/utils/state.js';

for (const type of ['issue', 'commit']) {
  for (const failure of ['write', 'rename']) {
    test(`${type} counters recover after a ${failure} failure across day and week rollover`, (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-rollover-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const filePath = path.join(dir, 'state.json');
      const manager = new StateManager({ filePath });
      const sunday = new Date('2026-10-18T10:00:00Z');
      const monday = new Date('2026-10-19T10:00:00Z');
      manager.recordCommit('me', 'demo', 'UTC', sunday);
      manager.recordAction('me', 'demo', { type: 'issue', now: sunday });
      const savedBefore = fs.readFileSync(filePath, 'utf8');
      const repoState = manager.getRepoState('me', 'demo');

      // Window resets happen before recording the new action. A failed save
      // must undo only the action, not restore Sunday's expired counters.
      const expected = new StateManager({ filePath });
      expected.ensureWindows('me', 'demo', 'UTC', monday);
      const expectedRepo = structuredClone(expected.getRepoState('me', 'demo'));
      assert.equal(expectedRepo.counters.daily.key, '2026-10-19');
      assert.equal(expectedRepo.counters.weekly.key, '2026-W43');
      assert.deepEqual(expected.getCounts('me', 'demo', 'UTC', monday), {
        hourly: 0, daily: 0, weekly: 0
      });

      const tmpFile = `${filePath}.${process.pid}.tmp`;
      const method = failure === 'write' ? 'writeFileSync' : 'renameSync';
      const realMethod = fs[method];
      const injected = t.mock.method(fs, method, (...args) => {
        if (args[0] !== tmpFile) return realMethod(...args);
        if (failure === 'write') realMethod(tmpFile, '{"partial":');
        throw new Error(`injected ${failure} failure`);
      });
      assert.throws(
        () => manager.recordAction('me', 'demo', { type, now: monday }),
        new RegExp(`Could not save state to .*: injected ${failure} failure`)
      );
      injected.mock.restore();

      assert.equal(manager.getRepoState('me', 'demo'), repoState, 'preserves existing object references');
      assert.deepEqual(repoState, expectedRepo, 'restores every counter, total and legacy field');
      assert.equal(fs.readFileSync(filePath, 'utf8'), savedBefore, 'preserves the previous saved state');
      assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'removes partial or complete temporary files');

      // A later repository saves the whole state: it must not persist a ghost
      // action from the failed attempt on this repository.
      manager.recordAction('me', 'other', { type: 'issue', now: monday });
      const reloaded = new StateManager({ filePath });
      assert.deepEqual(reloaded.getRepoState('me', 'demo'), expectedRepo);
      assert.deepEqual(reloaded.getCounts('me', 'other', 'UTC', monday), {
        hourly: 1, daily: 1, weekly: 1
      });

      reloaded.recordAction('me', 'demo', { type, now: monday });
      const retried = new StateManager({ filePath });
      const result = retried.getRepoState('me', 'demo');
      assert.deepEqual(retried.getCounts('me', 'demo', 'UTC', monday), {
        hourly: 1, daily: 1, weekly: 1
      });
      assert.deepEqual(result.totals, {
        issues: type === 'issue' ? 2 : 1,
        commits: type === 'commit' ? 2 : 1
      });
      assert.equal(result.commitsToday, type === 'commit' ? 1 : 0);
      assert.equal(result.totalCommits, type === 'commit' ? 2 : 1);
      assert.equal(result.lastCommitDate, type === 'commit' ? '2026-10-19' : '2026-10-18');
    });
  }
}
