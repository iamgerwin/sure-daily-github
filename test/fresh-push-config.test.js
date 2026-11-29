import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../src/utils/git.js';
import { isFreshPushConfig } from '../src/core/conflict-fixer.js';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-fresh-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const listConfig = (dir) => runGit(['config', '--file', path.join(dir, 'config'), '--name-only', '--list'], { cwd: dir });

test('isFreshPushConfig accepts the keys git init --bare writes', () => {
  assert.equal(isFreshPushConfig({ code: 0, stdout: 'core.repositoryformatversion\ncore.filemode\ncore.bare\n' }), true);
  // Keys are compared case-insensitively
  assert.equal(isFreshPushConfig({ code: 0, stdout: 'core.ignoreCase\ncore.precomposeUnicode\ncore.symlinks\n' }), true);
});

test('isFreshPushConfig accepts the extensions.refstorage a reftable-default git writes', () => {
  assert.equal(isFreshPushConfig({
    code: 0,
    stdout: 'extensions.refstorage\ncore.repositoryformatversion\ncore.filemode\ncore.bare\n'
  }), true);
});

test('isFreshPushConfig rejects planted keys and failed listings', () => {
  for (const key of ['core.fsmonitor', 'core.hookspath', 'credential.helper', 'url.ext::/bin/true.insteadof',
    'protocol.ext.allow', 'core.sshcommand', 'extensions.worktreeconfig', 'http.extraheader']) {
    assert.equal(isFreshPushConfig({ code: 0, stdout: `core.bare\n${key}\n` }), false, key);
  }
  assert.equal(isFreshPushConfig({ code: 1, stdout: '' }), false);
  assert.equal(isFreshPushConfig({ code: 128, stdout: 'core.bare\n' }), false);
});

test('a real git init --bare passes, with either ref backend, until a key is planted', async (t) => {
  const root = tmpDir(t);
  const plain = path.join(root, 'plain');
  assert.equal((await runGit(['init', '-q', '--bare', plain], { cwd: root })).code, 0);
  assert.equal(isFreshPushConfig(await listConfig(plain)), true);

  // --ref-format needs git 2.45 or newer
  const reftable = path.join(root, 'reftable');
  const init = await runGit(['init', '-q', '--bare', '--ref-format=reftable', reftable], { cwd: root });
  if (init.code === 0) {
    assert.match((await listConfig(reftable)).stdout, /extensions\.refstorage/);
    assert.equal(isFreshPushConfig(await listConfig(reftable)), true);
  } else {
    t.diagnostic('git does not support --ref-format=reftable; reftable init not checked');
  }

  await runGit(['config', '--file', path.join(plain, 'config'), 'core.fsmonitor', '/bin/true'], {});
  assert.equal(isFreshPushConfig(await listConfig(plain)), false);
});
