import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runGit } from '../src/utils/git.js';
import { resolveConflicts } from '../src/core/conflict-resolver.js';

const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

async function git(cwd, args, date) {
  const env = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {};
  const result = await runGit([...IDENTITY, ...args], { cwd, env });
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function numbered(overrides = {}) {
  return Array.from({ length: 12 }, (_, i) => `${overrides[i + 1] ?? `line ${i + 1}`}\n`).join('');
}

async function commit(cwd, files, date, message = 'change') {
  for (const [file, content] of Object.entries(files)) {
    if (content === null) {
      await git(cwd, ['rm', '-q', file]);
    } else {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), content);
      await git(cwd, ['add', file]);
    }
  }
  await git(cwd, ['commit', '-q', '-m', message], date);
}

// base -> master and feature each change app.txt; returns the repo dir with
// feature checked out and master merged in (stopped on conflicts)
async function conflictedRepo(t, { base, master, feature }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-resolve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await git(dir, ['init', '-q', '-b', 'master']);
  await commit(dir, base, '2025-12-01T00:00:00Z', 'base');
  await git(dir, ['branch', 'feature']);
  for (const [files, date] of master) await commit(dir, files, date);
  await git(dir, ['checkout', '-q', 'feature']);
  for (const [files, date] of feature) await commit(dir, files, date);

  const merge = await runGit([...IDENTITY, '-c', 'merge.conflictStyle=diff3', 'merge', '-q', '--no-ff', '--no-commit', 'master'], { cwd: dir });
  assert.notEqual(merge.code, 0, 'fixture must conflict');
  return dir;
}

test('resolveConflicts keeps the newer side for each hunk independently', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [
      [{ 'app.txt': numbered({ 10: 'master 10' }) }, '2026-01-15T00:00:00Z'],
      [{ 'app.txt': numbered({ 2: 'master 2', 10: 'master 10' }) }, '2026-02-15T00:00:00Z']
    ],
    feature: [
      [{ 'app.txt': numbered({ 2: 'feature 2' }) }, '2026-01-10T00:00:00Z'],
      [{ 'app.txt': numbered({ 2: 'feature 2', 10: 'feature 10' }) }, '2026-03-01T00:00:00Z']
    ]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'app.txt', hunks: ['theirs', 'ours'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8'), numbered({ 2: 'master 2', 10: 'feature 10' }));
  assert.equal((await runGit(['ls-files', '-u'], { cwd: dir })).stdout, '');
});

test('resolveConflicts keeps a missing final newline byte-for-byte', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': 'base' },
    master: [[{ 'app.txt': 'master' }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.txt': 'feature' }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'latin1'), 'master');
});

test('resolveConflicts keeps a final newline when the winning side has one', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': 'base\n' },
    master: [[{ 'app.txt': 'master\n' }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.txt': 'feature\n' }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'latin1'), 'master\n');
});

test('resolveConflicts leaves a tie for manual review', async (t) => {
  const date = '2026-01-01T00:00:00Z';
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [[{ 'app.txt': numbered({ 2: 'master 2' }) }, date]],
    feature: [[{ 'app.txt': numbered({ 2: 'feature 2' }) }, date]]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /same time on both sides/);
});

test('resolveConflicts refuses delete/modify conflicts', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [[{ 'app.txt': numbered({ 2: 'master 2' }) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.txt': null }, '2026-03-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /deleted on one side/);
});

// numbered() without the given 1-based line numbers
function numberedWithout(...lines) {
  return numbered().split('\n').filter((_, i) => !lines.includes(i + 1)).join('\n');
}

test('resolveConflicts keeps a newer edit over an older deletion of the same lines', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [[{ 'app.txt': numberedWithout(5, 6) }, '2026-01-01T00:00:00Z']],
    feature: [[{ 'app.txt': numbered({ 5: 'feature 5', 6: 'feature 6' }) }, '2026-02-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'app.txt', hunks: ['ours'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8'), numbered({ 5: 'feature 5', 6: 'feature 6' }));
  assert.equal((await runGit(['ls-files', '-u'], { cwd: dir })).stdout, '');
});

test('resolveConflicts keeps a newer deletion over an older edit of the same lines', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [[{ 'app.txt': numberedWithout(5, 6) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.txt': numbered({ 5: 'feature 5', 6: 'feature 6' }) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'app.txt', hunks: ['theirs'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8'), numberedWithout(5, 6));
  assert.equal((await runGit(['ls-files', '-u'], { cwd: dir })).stdout, '');
});

// The deleting side has no lines to blame, so its time is its newest commit to
// the file since the merge base: a later edit elsewhere in the file counts
test('resolveConflicts dates a deleted hunk by the deleting side\'s newest commit to the file', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [
      [{ 'app.txt': numberedWithout(5, 6) }, '2026-01-01T00:00:00Z'],
      [{ 'app.txt': numberedWithout(5, 6).replace('line 12\n', 'master 12\n') }, '2026-03-01T00:00:00Z']
    ],
    feature: [[{ 'app.txt': numbered({ 5: 'feature 5', 6: 'feature 6' }) }, '2026-02-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'app.txt', hunks: ['theirs'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8'), numberedWithout(5, 6).replace('line 12\n', 'master 12\n'));
});

test('resolveConflicts leaves a deletion and an edit made at the same time for review', async (t) => {
  const date = '2026-01-01T00:00:00Z';
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [[{ 'app.txt': numberedWithout(5, 6) }, date]],
    feature: [[{ 'app.txt': numbered({ 5: 'feature 5', 6: 'feature 6' }) }, date]]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /app\.txt: conflict hunk 1 changed at the same time on both sides/);
  assert.notEqual((await runGit(['ls-files', '-u'], { cwd: dir })).stdout, '');
});

test('resolveConflicts refuses binary conflicts', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'blob.bin': 'a\0base\n' },
    master: [[{ 'blob.bin': 'a\0master\n' }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'blob.bin': 'a\0feature\n' }, '2026-03-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /binary conflict/);
});

test('resolveConflicts refuses submodule conflicts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-resolve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await git(dir, ['init', '-q', '-b', 'master']);
  await commit(dir, { 'README.md': 'readme\n' }, '2025-12-01T00:00:00Z', 'base');
  const gitlink = async (sha, date) => {
    await git(dir, ['update-index', '--add', '--cacheinfo', `160000,${sha},sub`]);
    await git(dir, ['commit', '-q', '-m', 'sub'], date);
  };
  await gitlink('1111111111111111111111111111111111111111', '2025-12-02T00:00:00Z');
  await git(dir, ['branch', 'feature']);
  await gitlink('2222222222222222222222222222222222222222', '2026-01-01T00:00:00Z');
  await git(dir, ['checkout', '-q', 'feature']);
  await gitlink('3333333333333333333333333333333333333333', '2026-02-01T00:00:00Z');
  const merge = await runGit([...IDENTITY, 'merge', '-q', '--no-ff', '--no-commit', 'master'], { cwd: dir });
  assert.notEqual(merge.code, 0);

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /submodule conflict/);
});

const testFile = (...names) => [
  "import test from 'node:test';\n",
  ...names.map(name => `test('${name}', () => {});\n`)
].join('');

test('resolveConflicts keeps tests added on both sides of a test file, ours before theirs', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.test.js': testFile('base'), 'app.txt': numbered() },
    // master's test is newer, which used to drop the feature's test entirely
    master: [[{ 'app.test.js': testFile('base', 'master'), 'app.txt': numbered({ 2: 'master 2' }) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': testFile('base', 'feature'), 'app.txt': numbered({ 2: 'feature 2' }) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'app.test.js', hunks: ['union'] }, { file: 'app.txt', hunks: ['theirs'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'app.test.js'), 'utf8'), testFile('base', 'feature', 'master'));
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8'), numbered({ 2: 'master 2' }));
});

// Jest's default layout: a source file outside __tests__ would keep only the
// newer side (master's), dropping the test the feature branch added
test('resolveConflicts keeps tests added on both sides of a nested __tests__ file', async (t) => {
  const file = 'src/components/__tests__/button.js';
  const dir = await conflictedRepo(t, {
    base: { [file]: testFile('base') },
    master: [[{ [file]: testFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ [file]: testFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file, hunks: ['union'] }]);
  assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), testFile('base', 'feature', 'master'));
});

test('resolveConflicts escalates a test hunk where a side modified existing lines', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.test.js': testFile('base') },
    master: [[{ 'app.test.js': testFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': testFile('base renamed') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'app.test.js');
  assert.match(result.reason, /app\.test\.js: test hunk 1 modifies existing lines \(ours\), not only adds/);
});

test('resolveConflicts rejects a test-file resolution with fewer tests than a parent', async (t) => {
  const filler = Array.from({ length: 6 }, (_, i) => `// spacer ${i + 1}\n`).join('');
  const file = (top, bottom) => [
    "import test from 'node:test';\n",
    ...top.map(name => `test('${name}', () => {});\n`),
    filler,
    "test('three', () => {});\n",
    ...bottom.map(name => `test('${name}', () => {});\n`)
  ].join('');
  const dir = await conflictedRepo(t, {
    base: { 'app.test.js': file(['one', 'two'], []) },
    // master cleanly deletes two tests at the top; both sides add one at the end
    master: [[{ 'app.test.js': file([], ['master']) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': file(['one', 'two'], ['feature']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'app.test.js');
  assert.match(result.reason, /keeps 3 tests, fewer than the 4 on one side/);
});

// Runs a test file with node --test and returns its TAP totals
function runTestFile(dir, file) {
  // Without NODE_TEST_CONTEXT the child reports as a standalone run, not to us
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const out = execFileSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: dir, env, encoding: 'utf8' });
  const total = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(out)[1]);
  return { tests: total('tests'), pass: total('pass'), fail: total('fail') };
}

test('resolveConflicts keeps a test both sides appended only once', async (t) => {
  const block = (name) => `\ntest('${name}', () => {\n  assert.ok(true);\n});\n`;
  const file = (...names) => "import test from 'node:test';\nimport assert from 'node:assert';\n" + names.map(block).join('');
  const dir = await conflictedRepo(t, {
    base: { 'package.json': '{"type":"module"}\n', 'app.test.js': file('base') },
    master: [[{ 'app.test.js': file('base', 'shared', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': file('base', 'shared', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  const resolved = fs.readFileSync(path.join(dir, 'app.test.js'), 'utf8');
  assert.equal(resolved, file('base', 'shared', 'feature', 'master'));
  assert.equal(resolved.split("test('shared'").length - 1, 1);
  assert.deepEqual(runTestFile(dir, 'app.test.js'), { tests: 4, pass: 4, fail: 0 });
});

const awaitedFile = (...names) => [
  "import test from 'node:test';\n",
  ...names.map(name => `await test('${name}', () => {});\n`)
].join('');

test('resolveConflicts counts awaited tests and keeps them all in a union', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'package.json': '{"type":"module"}\n', 'app.test.js': awaitedFile('base') },
    master: [[{ 'app.test.js': awaitedFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': awaitedFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.equal(fs.readFileSync(path.join(dir, 'app.test.js'), 'utf8'), awaitedFile('base', 'feature', 'master'));
  assert.deepEqual(runTestFile(dir, 'app.test.js'), { tests: 3, pass: 3, fail: 0 });
});

test('resolveConflicts rejects a union that loses awaited tests', async (t) => {
  const filler = Array.from({ length: 6 }, (_, i) => `// spacer ${i + 1}\n`).join('');
  const file = (top, bottom) => [
    "import test from 'node:test';\n",
    ...top.map(name => `await test('${name}', () => {});\n`),
    filler,
    "await test('three', () => {});\n",
    ...bottom.map(name => `await test('${name}', () => {});\n`)
  ].join('');
  const dir = await conflictedRepo(t, {
    base: { 'app.test.js': file(['one', 'two'], []) },
    master: [[{ 'app.test.js': file([], ['master']) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': file(['one', 'two'], ['feature']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'app.test.js');
  assert.match(result.reason, /keeps 3 tests, fewer than the 4 on one side/);
});

test('resolveConflicts escalates a test file whose tests it cannot count', async (t) => {
  const file = (...names) => names.map(name => `export const ${name} = test('${name}', () => {});\n`).join('');
  const dir = await conflictedRepo(t, {
    base: { 'app.test.js': file('base') },
    master: [[{ 'app.test.js': file('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': file('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'app.test.js');
  assert.match(result.reason, /could not count tests reliably/);
});

test('resolveConflicts leaves source conflicts for review unless sourceHunks is push', async (t) => {
  for (const sourceHunks of ['escalate', 'claude']) {
    const dir = await conflictedRepo(t, {
      base: { 'app.test.js': testFile('base'), 'app.txt': numbered() },
      master: [[{ 'app.test.js': testFile('base', 'master'), 'app.txt': numbered({ 2: 'master 2' }) }, '2026-02-01T00:00:00Z']],
      feature: [[{ 'app.test.js': testFile('base', 'feature'), 'app.txt': numbered({ 2: 'feature 2' }) }, '2026-01-01T00:00:00Z']]
    });

    const result = await resolveConflicts({ cwd: dir, sourceHunks });

    assert.equal(result.resolved, false);
    assert.equal(result.file, 'app.txt');
    assert.equal(result.reason, `app.txt: source conflict left for review (sourceHunks: ${sourceHunks})`);
  }

  // A conflict confined to test files is still resolved
  const dir = await conflictedRepo(t, {
    base: { 'app.test.js': testFile('base') },
    master: [[{ 'app.test.js': testFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.js': testFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });
  const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });
  assert.equal(result.resolved, true, result.reason);
});

test('resolveConflicts refuses a resolution that still contains markers', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.txt': numbered() },
    master: [[{ 'app.txt': numbered({ 2: '=======' }) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.txt': numbered({ 2: 'feature 2' }) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /conflict markers left/);
});

// TypeScript and ESM test files are test files too: newer-wins on them dropped
// the older side's tests, as it once did for .test.js
test('resolveConflicts keeps tests added on both sides of .test.ts and .spec.mjs files', async (t) => {
  for (const file of ['app.test.ts', 'app.spec.mjs', 'view.test.tsx']) {
    const dir = await conflictedRepo(t, {
      base: { [file]: testFile('base') },
      master: [[{ [file]: testFile('base', 'master') }, '2026-02-01T00:00:00Z']],
      feature: [[{ [file]: testFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
    });

    const result = await resolveConflicts({ cwd: dir });

    assert.equal(result.resolved, true, result.reason);
    assert.deepEqual(result.files, [{ file, hunks: ['union'] }]);
    assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), testFile('base', 'feature', 'master'));
  }
});

// A root tests/ directory is a test directory like test/: newer-wins there
// dropped the tests the older side added
test('resolveConflicts keeps tests added on both sides of a file under tests/', async (t) => {
  const file = 'tests/app.js';
  const dir = await conflictedRepo(t, {
    base: { [file]: testFile('base') },
    master: [[{ [file]: testFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ [file]: testFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file, hunks: ['union'] }]);
  assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), testFile('base', 'feature', 'master'));
});

test('resolveConflicts runs the test-count guard on a file under tests/', async (t) => {
  const file = 'tests/app.js';
  const filler = Array.from({ length: 6 }, (_, i) => `// spacer ${i + 1}\n`).join('');
  const content = (top, bottom) => [
    "import test from 'node:test';\n",
    ...top.map(name => `test('${name}', () => {});\n`),
    filler,
    "test('three', () => {});\n",
    ...bottom.map(name => `test('${name}', () => {});\n`)
  ].join('');
  // master cleanly deletes two tests at the top; both sides add one at the end
  const dir = await conflictedRepo(t, {
    base: { [file]: content(['one', 'two'], []) },
    master: [[{ [file]: content([], ['master']) }, '2026-02-01T00:00:00Z']],
    feature: [[{ [file]: content(['one', 'two'], ['feature']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, file);
  assert.match(result.reason, /keeps 3 tests, fewer than the 4 on one side/);
});

test('resolveConflicts merges a .test.ts conflict as a test file even when source hunks escalate', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app.test.ts': testFile('base') },
    master: [[{ 'app.test.ts': testFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.ts': testFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });

  assert.equal(result.resolved, true, result.reason);
  assert.equal(fs.readFileSync(path.join(dir, 'app.test.ts'), 'utf8'), testFile('base', 'feature', 'master'));
});

test('resolveConflicts runs the test-count guard on a .test.ts file', async (t) => {
  const filler = Array.from({ length: 6 }, (_, i) => `// spacer ${i + 1}\n`).join('');
  const file = (top, bottom) => [
    "import { test } from 'vitest';\n",
    ...top.map(name => `test('${name}', () => {});\n`),
    filler,
    "test('three', () => {});\n",
    ...bottom.map(name => `test('${name}', () => {});\n`)
  ].join('');
  const dir = await conflictedRepo(t, {
    base: { 'app.test.ts': file(['one', 'two'], []) },
    // master cleanly deletes two tests at the top; both sides add one at the end
    master: [[{ 'app.test.ts': file([], ['master']) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app.test.ts': file(['one', 'two'], ['feature']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'app.test.ts');
  assert.match(result.reason, /keeps 3 tests, fewer than the 4 on one side/);
});

const denoTestFile = (...names) => [
  "import { assertEquals } from 'jsr:@std/assert';\n",
  ...names.map(name => `Deno.test('${name}', () => assertEquals(1, 1));\n`)
].join('');

test('resolveConflicts keeps Deno tests added on both sides of a _test.ts file', async (t) => {
  const file = 'src/handler_test.ts';
  const dir = await conflictedRepo(t, {
    base: { [file]: denoTestFile('base') },
    // master's test is newer; newer-wins used to drop the feature's test
    master: [[{ [file]: denoTestFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ [file]: denoTestFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file, hunks: ['union'] }]);
  assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), denoTestFile('base', 'feature', 'master'));
});

const goTestFile = (...names) => [
  'package app\n',
  '\n',
  'import "testing"\n',
  ...names.flatMap(name => ['\n', `func Test${name}(t *testing.T) {\n`, `\tif ${name.toLowerCase()}() != 1 {\n`, '\t\tt.Fatal("unexpected")\n', '\t}\n', '}\n'])
].join('');

test('resolveConflicts keeps Go test functions added on both sides of a _test.go file', async (t) => {
  const dir = await conflictedRepo(t, {
    base: { 'app_test.go': goTestFile('Base') },
    // master's test is newer; newer-wins used to drop the feature's TestFeature
    master: [[{ 'app_test.go': goTestFile('Base', 'Master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'app_test.go': goTestFile('Base', 'Feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'app_test.go', hunks: ['union'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'app_test.go'), 'utf8'), goTestFile('Base', 'Feature', 'Master'));
});

test('resolveConflicts rejects a _test.go resolution with fewer Go tests than a parent', async (t) => {
  const filler = Array.from({ length: 6 }, (_, i) => `// spacer ${i + 1}\n`).join('');
  const file = (top, bottom) => [
    'package app\n',
    ...top.map(name => `func Test${name}(t *testing.T) {}\n`),
    filler,
    'func TestThree(t *testing.T) {}\n',
    ...bottom.map(name => `func Test${name}(t *testing.T) {}\n`)
  ].join('');
  const dir = await conflictedRepo(t, {
    base: { 'pkg/app_test.go': file(['One', 'Two'], []) },
    // master cleanly deletes two tests at the top; both sides add one at the end
    master: [[{ 'pkg/app_test.go': file([], ['Master']) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'pkg/app_test.go': file(['One', 'Two'], ['Feature']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'pkg/app_test.go');
  assert.match(result.reason, /keeps 3 tests, fewer than the 4 on one side/);
});

function pyTestFile(...names) {
  const parts = ['import pytest\n'];
  for (const name of names) parts.push(`\n\ndef test_${name}():\n    assert True\n`);
  return parts.join('');
}

// pytest files were source files: newer-wins kept only one side's functions
test('resolveConflicts keeps Python test functions added on both sides', async (t) => {
  for (const file of ['test_app.py', 'pkg_test.py']) {
    const dir = await conflictedRepo(t, {
      base: { [file]: pyTestFile('base') },
      master: [[{ [file]: pyTestFile('base', 'master') }, '2026-02-01T00:00:00Z']],
      feature: [[{ [file]: pyTestFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
    });

    const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });

    assert.equal(result.resolved, true, result.reason);
    assert.deepEqual(result.files, [{ file, hunks: ['union'] }]);
    assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), pyTestFile('base', 'feature', 'master'));
  }
});

test('resolveConflicts runs the test-count guard on a Python test file', async (t) => {
  const filler = Array.from({ length: 6 }, (_, i) => `# spacer ${i + 1}\n`).join('');
  const file = (top, bottom) => [
    'import pytest\n',
    ...top.map(name => `def test_${name}(): pass\n`),
    filler,
    'def test_three(): pass\n',
    ...bottom.map(name => `def test_${name}(): pass\n`)
  ].join('');
  // master deletes test_three cleanly; both sides add a test at the top
  const dir = await conflictedRepo(t, {
    base: { 'test_app.py': file([], ['four']) },
    master: [[{ 'test_app.py': file(['master'], []).replace('def test_three(): pass\n', '') }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'test_app.py': file(['feature'], ['four']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'test_app.py');
  assert.match(result.reason, /resolution keeps \d+ tests, fewer than/);
});

const phpTestFile = (...names) => [
  '<?php\n',
  '\n',
  'final class InvoiceTest extends TestCase\n',
  '{\n',
  ...names.flatMap(name => ['    /** @test */\n', `    public function it_${name}(): void\n`, '    {\n', '        $this->assertTrue(true);\n', '    }\n', '\n']),
  '}\n'
].join('');

// A *Test.php outside a root tests/ was a source file: newer-wins kept only
// one side's methods, and a shared `/** @test */` line was kept once
test('resolveConflicts keeps PHPUnit test methods added on both sides of a nested *Test.php file', async (t) => {
  const file = 'packages/billing/tests/InvoiceTest.php';
  const dir = await conflictedRepo(t, {
    base: { [file]: phpTestFile('base') },
    master: [[{ [file]: phpTestFile('base', 'master') }, '2026-02-01T00:00:00Z']],
    feature: [[{ [file]: phpTestFile('base', 'feature') }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir, sourceHunks: 'escalate' });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file, hunks: ['union'] }]);
  const merged = fs.readFileSync(path.join(dir, file), 'utf8');
  assert.equal(merged, phpTestFile('base', 'feature', 'master'));
  assert.equal((merged.match(/@test\b/g) || []).length, 3);
});

// PHPUnit methods never matched the JavaScript counter, so every version
// counted 0 and the guard passed whatever the resolution dropped
test('resolveConflicts runs the test-count guard on a PHPUnit file under tests/', async (t) => {
  const filler = Array.from({ length: 6 }, (_, i) => `    // spacer ${i + 1}\n`).join('');
  const file = (top, bottom) => [
    '<?php\n',
    'final class InvoiceTest extends TestCase\n',
    '{\n',
    ...top.map(name => `    public function test_${name}(): void {}\n`),
    filler,
    '    public function test_three(): void {}\n',
    ...bottom.map(name => `    public function test_${name}(): void {}\n`),
    '}\n'
  ].join('');
  const dir = await conflictedRepo(t, {
    base: { 'tests/Unit/InvoiceTest.php': file(['one', 'two'], []) },
    // master cleanly deletes two tests at the top; both sides add one at the end
    master: [[{ 'tests/Unit/InvoiceTest.php': file([], ['master']) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'tests/Unit/InvoiceTest.php': file(['one', 'two'], ['feature']) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.equal(result.file, 'tests/Unit/InvoiceTest.php');
  assert.match(result.reason, /keeps 3 tests, fewer than the 4 on one side/);
});

test('resolveConflicts resolves a file that already had a marker-like line outside the hunks', async (t) => {
  // A Markdown heading underlined with exactly seven "=" reads like a separator
  const readme = (overrides) => `License\n=======\n\n${numbered(overrides)}`;
  const dir = await conflictedRepo(t, {
    base: { 'README.md': readme() },
    master: [[{ 'README.md': readme({ 10: 'master 10' }) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'README.md': readme({ 10: 'feature 10' }) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, true, result.reason);
  assert.deepEqual(result.files, [{ file: 'README.md', hunks: ['theirs'] }]);
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), readme({ 10: 'master 10' }));
});

test('resolveConflicts refuses a winning side that adds a marker-like line to a file that had one', async (t) => {
  const readme = (overrides) => `License\n=======\n\n${numbered(overrides)}`;
  const dir = await conflictedRepo(t, {
    base: { 'README.md': readme() },
    master: [[{ 'README.md': readme({ 10: '=======' }) }, '2026-02-01T00:00:00Z']],
    feature: [[{ 'README.md': readme({ 10: 'feature 10' }) }, '2026-01-01T00:00:00Z']]
  });

  const result = await resolveConflicts({ cwd: dir });

  assert.equal(result.resolved, false);
  assert.match(result.reason, /conflict markers left/);
});
