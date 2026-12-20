import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../src/config/loader.js';
import logger from '../src/utils/logger.js';

const validYaml = 'repositories:\n  - owner: me\n    repo: demo\n';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-config-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.yaml');
  const loader = new config.constructor();
  const errors = [];
  t.mock.method(logger, 'info', () => {});
  t.mock.method(logger, 'error', (message, meta) => errors.push({ message, meta }));
  const token = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  t.after(() => {
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  });
  return { file, loader, errors };
}

for (const [name, prepare, expected] of [
  ['missing file', () => {}, /Configuration file not found:/],
  ['unreadable file', file => fs.mkdirSync(file), /EISDIR/],
  ['malformed YAML', file => fs.writeFileSync(file, 'repositories: [\n'), /unexpected end/],
  ['empty YAML', file => fs.writeFileSync(file, ''), /must contain a YAML mapping/],
  ['invalid configuration', file => fs.writeFileSync(file, 'repositories: []\n'), /At least one repository/]
]) {
  test(`load reports ${name} errors and recovers after the file is repaired`, (t) => {
    const { file, loader, errors } = fixture(t);
    prepare(file);
    let failure;
    assert.throws(() => loader.load(file, { requireToken: false }), error => {
      failure = error;
      assert.match(error.message, expected);
      return true;
    });
    assert.throws(() => loader.get(), /Configuration not loaded/);
    assert.deepEqual(errors, [{
      message: 'Failed to load configuration',
      meta: { error: failure.message }
    }]);

    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) fs.rmdirSync(file);
    fs.writeFileSync(file, validYaml);
    const loaded = loader.load(file, { requireToken: false });
    assert.strictEqual(loader.get(), loaded);
    assert.equal(loaded.repositories[0].owner, 'me');
    assert.equal(loaded.repositories[0].repo, 'demo');
    assert.equal(loaded.general.mode, 'commit');
    assert.equal(errors.length, 1);
  });
}

test('failed reloads keep the last validated configuration until a successful replacement', (t) => {
  const { file, loader, errors } = fixture(t);
  fs.writeFileSync(file, validYaml);
  const original = loader.load(file, { requireToken: false });

  for (const broken of ['repositories: [\n', 'repositories: []\n']) {
    fs.writeFileSync(file, broken);
    assert.throws(() => loader.load(file, { requireToken: false }));
    assert.strictEqual(loader.get(), original);
    assert.equal(original.repositories[0].repo, 'demo');
  }
  assert.equal(errors.length, 2);

  fs.writeFileSync(file, validYaml.replace('demo', 'replacement'));
  const replacement = loader.load(file, { requireToken: false });
  assert.notStrictEqual(replacement, original);
  assert.strictEqual(loader.get(), replacement);
  assert.equal(replacement.repositories[0].repo, 'replacement');
  assert.equal(original.repositories[0].repo, 'demo');
});

test('load requires a token by default and recovers when one becomes available', (t) => {
  const { file, loader, errors } = fixture(t);
  fs.writeFileSync(file, validYaml);
  assert.throws(() => loader.load(file), /GITHUB_TOKEN environment variable is required/);
  assert.throws(() => loader.get(), /Configuration not loaded/);

  process.env.GITHUB_TOKEN = 'ghp_test';
  const loaded = loader.load(file);
  assert.strictEqual(loader.get(), loaded);
  assert.equal(errors.length, 1);
});

test('token-optional loads still reject malformed tokens without replacing cached configuration', (t) => {
  const { file, loader, errors } = fixture(t);
  fs.writeFileSync(file, validYaml);
  const original = loader.load(file, { requireToken: false });

  process.env.GITHUB_TOKEN = 'invalid-token';
  assert.throws(() => loader.load(file, { requireToken: false }), /GITHUB_TOKEN appears to be invalid format/);
  assert.strictEqual(loader.get(), original);

  delete process.env.GITHUB_TOKEN;
  const recovered = loader.load(file, { requireToken: false });
  assert.strictEqual(loader.get(), recovered);
  assert.notStrictEqual(recovered, original);
  assert.equal(errors.length, 1);
});
