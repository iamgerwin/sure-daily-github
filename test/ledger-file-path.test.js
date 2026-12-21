import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ledgerFilePath } from '../src/utils/ledger-file.js';
import { PrMaintLedger, prMaintLedgerFilePath } from '../src/utils/pr-maint-ledger.js';
import { FixerLedger, fixerLedgerFilePath } from '../src/utils/fixer-ledger.js';
import { BabysitterLedger, babysitterLedgerFilePath } from '../src/utils/babysitter-ledger.js';
import { ActionExecutor, decisionsFilePath } from '../src/core/executor.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withEnv(t, name, value) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function inDirectory(t, dir) {
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
}

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cases = [
  { name: 'SDG_PR_MAINT_STATE_FILE', resolve: prMaintLedgerFilePath, file: 'pr-maint-state.json', make: () => new PrMaintLedger() },
  { name: 'SDG_CONFLICT_FIXER_STATE_FILE', resolve: fixerLedgerFilePath, file: 'conflict-fixer-state.json', make: () => new FixerLedger() },
  { name: 'SDG_BABYSITTER_STATE_FILE', resolve: babysitterLedgerFilePath, file: 'babysitter-state.json', make: () => new BabysitterLedger() },
  { name: 'SDG_PR_MAINT_DECISIONS_FILE', resolve: decisionsFilePath, file: 'pr-maint-decisions.jsonl', make: () => ({ filePath: new ActionExecutor({ mode: 'shadow', state: {} }).decisionsFile }) }
];

for (const { name, resolve, file, make } of cases) {
  const fallback = path.join(PROJECT_ROOT, 'data', file);

  test(`the default ${name} location sits under the project root`, (t) => {
    withEnv(t, name, undefined);
    inDirectory(t, tmpDir(t, 'sdg-cwd-'));
    assert.equal(resolve(), fallback);
  });

  test(`a blank or whitespace-only ${name} keeps the default`, (t) => {
    for (const value of ['', '  ', '\t\n']) {
      withEnv(t, name, value);
      assert.equal(resolve(), fallback, JSON.stringify(value));
    }
  });

  test(`an absolute ${name} is used as is, ignoring surrounding whitespace`, (t) => {
    const custom = path.join(os.tmpdir(), 'sdg-custom-ledger.json');
    withEnv(t, name, `  ${custom}\n`);
    assert.equal(resolve(), custom);
  });

  test(`a relative ${name} resolves against the project root, not the working directory`, (t) => {
    const dir = tmpDir(t, 'sdg-ledger-rel-');
    const ledgerFile = path.join(dir, file);
    withEnv(t, name, path.relative(PROJECT_ROOT, ledgerFile));
    const elsewhere = tmpDir(t, 'sdg-cwd-');
    inDirectory(t, elsewhere);
    assert.equal(resolve(), ledgerFile);
    assert.equal(make().filePath, ledgerFile);
  });
}

test('an explicit ledger filePath still wins over the environment', (t) => {
  withEnv(t, 'SDG_PR_MAINT_STATE_FILE', 'data/ignored.json');
  const custom = path.join(os.tmpdir(), 'sdg-explicit-ledger.json');
  assert.equal(new PrMaintLedger({ filePath: custom }).filePath, custom);
  assert.equal(new FixerLedger({ filePath: custom }).filePath, custom);
});

test('a ledger written through a relative override is the one read from another directory', (t) => {
  const dir = tmpDir(t, 'sdg-ledger-shared-');
  const ledgerFile = path.join(dir, 'pr-maint-state.json');
  withEnv(t, 'SDG_PR_MAINT_STATE_FILE', path.relative(PROJECT_ROOT, ledgerFile));

  inDirectory(t, PROJECT_ROOT);
  const first = new PrMaintLedger();
  first.save({ breaker: null, writes: [1000], repos: {} });

  const elsewhere = tmpDir(t, 'sdg-ledger-cwd-');
  process.chdir(elsewhere);
  assert.deepEqual(new PrMaintLedger().load().writes, [1000]);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('ledgerFilePath resolves its default against the project root', (t) => {
  withEnv(t, 'SDG_TEST_LEDGER_FILE', undefined);
  assert.equal(ledgerFilePath('SDG_TEST_LEDGER_FILE', 'data/x.json'), path.join(PROJECT_ROOT, 'data', 'x.json'));
});

test('pr-maint decisions logged through a relative override land in one file from any directory', (t) => {
  const dir = tmpDir(t, 'sdg-decisions-shared-');
  const decisionsFile = path.join(dir, 'pr-maint-decisions.jsonl');
  withEnv(t, 'SDG_PR_MAINT_DECISIONS_FILE', path.relative(PROJECT_ROOT, decisionsFile));

  inDirectory(t, PROJECT_ROOT);
  new ActionExecutor({ mode: 'shadow', state: {}, repo: 'o/r' }).record({ verdict: 'deny', run: 1 });

  const elsewhere = tmpDir(t, 'sdg-decisions-cwd-');
  process.chdir(elsewhere);
  new ActionExecutor({ mode: 'shadow', state: {}, repo: 'o/r' }).record({ verdict: 'deny', run: 2 });

  const runs = fs.readFileSync(decisionsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).run);
  assert.deepEqual(runs, [1, 2]);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});
