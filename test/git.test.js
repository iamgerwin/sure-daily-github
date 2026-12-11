import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { runGit, gitAuthEnv, scrubEnv } from '../src/utils/git.js';

test('gitAuthEnv passes the token as a GitHub-scoped header, not in plain text', () => {
  const env = gitAuthEnv('ghp_secret');
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
  assert.equal(JSON.stringify(env).includes('ghp_secret'), false);
  const encoded = env.GIT_CONFIG_VALUE_0.replace('AUTHORIZATION: basic ', '');
  assert.equal(Buffer.from(encoded, 'base64').toString(), 'x-access-token:ghp_secret');
});

test('scrubEnv keeps only allowlisted variables', () => {
  const env = scrubEnv({
    PATH: '/bin',
    HOME: '/home/me',
    LANG: 'C.UTF-8',
    LC_ALL: 'C',
    GITHUB_TOKEN: 'ghp_secret',
    GH_TOKEN: 'ghp_secret',
    NPM_TOKEN: 'npm_secret',
    AWS_SECRET_ACCESS_KEY: 'aws_secret',
    ...gitAuthEnv('ghp_secret')
  });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/me', LANG: 'C.UTF-8', LC_ALL: 'C' });
});

test('runGit resolves non-zero exits instead of throwing', async () => {
  const ok = await runGit(['--version'], { cwd: os.tmpdir() });
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /^git version/);

  const failed = await runGit(['rev-parse', '--verify', 'no-such-ref'], { cwd: os.tmpdir() });
  assert.notEqual(failed.code, 0);
});

// A home directory whose ~/.gitconfig and XDG config set user.name and an
// alias, standing in for the operator's own git configuration
function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-git-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = '[user]\n\tname = Ambient User\n[alias]\n\thello = version\n';
  fs.writeFileSync(path.join(home, '.gitconfig'), config);
  fs.mkdirSync(path.join(home, 'git'));
  fs.writeFileSync(path.join(home, 'git', 'config'), config);
  return home;
}

test('runGit ignores the user global git config, even when the environment points at it', async (t) => {
  const home = fakeHome(t);
  const baseEnv = {
    ...scrubEnv(process.env),
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '0'
  };

  const name = await runGit(['config', '--get', 'user.name'], { cwd: home, baseEnv });
  assert.equal(name.code, 1);
  assert.equal(name.stdout, '');

  const alias = await runGit(['hello'], { cwd: home, baseEnv });
  assert.notEqual(alias.code, 0);
  assert.doesNotMatch(alias.stdout, /git version/);
});

test('runGit applies explicit env settings over the isolated defaults', async (t) => {
  const home = fakeHome(t);
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Fixer' };

  const result = await runGit(['config', '--get', 'user.name'], { cwd: home, env, baseEnv: { ...scrubEnv(process.env), HOME: home } });
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), 'Fixer');
});

test('runGit rejects a command that outlives its timeout instead of resolving an exit code', async () => {
  // hash-object --stdin waits for stdin, which runGit never closes
  const started = Date.now();
  await assert.rejects(
    runGit(['hash-object', '--stdin'], { cwd: os.tmpdir(), timeoutMs: 200 }),
    (error) => error.killed === true && error.code === null && error.signal === 'SIGTERM'
  );
  assert.ok(Date.now() - started < 5000);
});

test('runGit rejects when git cannot be started in the working directory', async () => {
  const missing = path.join(os.tmpdir(), `sdg-git-missing-${process.pid}-${Date.now()}`);
  await assert.rejects(runGit(['--version'], { cwd: missing }), { code: 'ENOENT' });
});

test('scrubEnv matches allowlisted names exactly, not as prefixes or suffixes', () => {
  const env = scrubEnv({
    TZ: 'Asia/Manila',
    TMPDIR: '/tmp',
    CI: 'true',
    LC_CTYPE: 'C.UTF-8',
    PATH_EXTRA: '/opt/bin',
    MY_HOME: '/srv',
    CI_JOB_TOKEN: 'ci_secret',
    LC_: 'x',
    GIT_DIR: '/elsewhere/.git'
  });
  assert.deepEqual(env, { TZ: 'Asia/Manila', TMPDIR: '/tmp', CI: 'true', LC_CTYPE: 'C.UTF-8' });
});
