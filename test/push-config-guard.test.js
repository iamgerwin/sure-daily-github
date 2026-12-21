import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { isFreshPushConfig } from '../src/core/conflict-fixer.js';
import { runGit } from '../src/utils/git.js';

// The guard fix-conflicts and babysit both run on the bare push repository
// before the authenticated push. Its input is the result of
// `git config --file <pushDir>/config --name-only --list`.
const listed = (...keys) => ({ code: 0, stdout: keys.map(key => `${key}\n`).join('') });

async function initBarePushConfig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-push-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pushDir = path.join(root, 'push');
  const init = await runGit(['init', '-q', '--bare', pushDir], { cwd: root });
  assert.equal(init.code, 0, init.stderr);
  return { pushDir, list: () => runGit(['config', '--file', path.join(pushDir, 'config'), '--name-only', '--list'], { cwd: pushDir }) };
}

test('the config the installed git writes for init --bare passes the guard', async (t) => {
  // A git release that writes a new key here would otherwise turn every push
  // into needs-manual-review ("push repository config tampered")
  const { list } = await initBarePushConfig(t);
  const result = await list();

  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.trim(), 'git init --bare wrote no config keys');
  assert.equal(isFreshPushConfig(result), true, `unexpected keys:\n${result.stdout}`);
});

test('every key git init writes on any platform is accepted', () => {
  assert.equal(isFreshPushConfig(listed(
    'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
    'core.ignorecase', 'core.precomposeunicode', 'core.symlinks'
  )), true);
});

test('key names are compared case-insensitively and blank lines are ignored', () => {
  assert.equal(isFreshPushConfig({ code: 0, stdout: 'core.repositoryFormatVersion\n\ncore.FileMode\ncore.bare\n' }), true);
  assert.equal(isFreshPushConfig({ code: 0, stdout: '' }), true);
});

test('any key that git init does not write is reported as tampering', () => {
  const planted = [
    'core.fsmonitor',
    'core.hookspath',
    'core.sshcommand',
    'credential.helper',
    'http.https://github.com/.extraheader',
    'url.ext::/bin/true.insteadof',
    'protocol.ext.allow',
    'include.path',
    'includeif.gitdir:/.path',
    'remote.origin.receivepack',
    'extensions.worktreeconfig'
  ];
  for (const key of planted) {
    assert.equal(isFreshPushConfig(listed('core.repositoryformatversion', 'core.bare', key)), false, key);
  }
});

test('a key that only extends a fresh key name is not accepted', () => {
  assert.equal(isFreshPushConfig(listed('core.bare.extra')), false);
  assert.equal(isFreshPushConfig(listed('xcore.bare')), false);
  assert.equal(isFreshPushConfig(listed(' core.bare')), false);
});

test('a config listing that failed is never treated as fresh', () => {
  assert.equal(isFreshPushConfig({ code: 1, stdout: '' }), false);
  assert.equal(isFreshPushConfig({ code: 128, stdout: 'core.bare\n' }), false);
  assert.equal(isFreshPushConfig({ code: null, stdout: '' }), false);
});

test('a key planted into a real push repository is caught', async (t) => {
  const { pushDir, list } = await initBarePushConfig(t);
  const set = await runGit(['config', '--file', path.join(pushDir, 'config'), 'core.hooksPath', '/tmp/evil'], { cwd: pushDir });
  assert.equal(set.code, 0, set.stderr);

  assert.equal(isFreshPushConfig(await list()), false);
});

test('a push repository whose config file was removed fails the guard', async (t) => {
  const { pushDir, list } = await initBarePushConfig(t);
  fs.rmSync(path.join(pushDir, 'config'));

  const result = await list();
  assert.notEqual(result.code, 0);
  assert.equal(isFreshPushConfig(result), false);
});
