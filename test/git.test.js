import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { runGit, gitAuthEnv, scrubEnv, formatDuration } from '../src/utils/git.js';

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

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('runGit works in cwd even when the environment points git at another repository', async (t) => {
  const root = tmpDir(t);
  const outer = path.join(root, 'outer');
  const work = path.join(root, 'work');
  fs.mkdirSync(outer);
  fs.mkdirSync(work);
  assert.equal((await runGit(['init', '-q'], { cwd: outer })).code, 0);

  // What git exports to a hook running in `outer`, plus injected config
  const baseEnv = {
    ...process.env,
    GIT_DIR: path.join(outer, '.git'),
    GIT_WORK_TREE: outer,
    GIT_INDEX_FILE: path.join(outer, '.git', 'index'),
    GIT_CONFIG_PARAMETERS: "'user.name'='injected'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'user.email',
    GIT_CONFIG_VALUE_0: 'injected@example.com'
  };

  assert.equal((await runGit(['init', '-q'], { cwd: work, baseEnv })).code, 0);
  assert.equal((await runGit(['config', 'user.name', 'fixer'], { cwd: work, baseEnv })).code, 0);

  assert.equal(fs.existsSync(path.join(work, '.git')), true);
  // These checks use --local, which reads only the repository's own .git/config,
  // so host git config cannot affect them; scrubEnv leaves no GIT_* variable, so
  // a GIT_DIR inherited by the test runner cannot redirect them either
  const cleanEnv = scrubEnv(process.env);
  const outerName = await runGit(['config', '--local', '--get', 'user.name'], { cwd: outer, baseEnv: cleanEnv });
  assert.equal(outerName.code, 1, 'outer repository config must stay untouched');
  assert.equal((await runGit(['config', '--local', '--get', 'user.name'], { cwd: work, baseEnv: cleanEnv })).stdout.trim(), 'fixer');
  // The injected GIT_CONFIG_PARAMETERS and GIT_CONFIG_* pair are dropped. These
  // reads go through the injected environment without --local, so they see
  // command-scope config too; runGit's own GIT_CONFIG_GLOBAL/GIT_CONFIG_NOSYSTEM
  // keep host config out of them
  const name = await runGit(['config', '--show-origin', '--get', 'user.name'], { cwd: work, baseEnv });
  assert.equal(name.code, 0);
  assert.doesNotMatch(name.stdout, /^command line:/, 'injected GIT_CONFIG_PARAMETERS must not apply');
  assert.match(name.stdout.trim(), /^file:.*\tfixer$/);
  const email = await runGit(['config', '--show-origin', '--get', 'user.email'], { cwd: work, baseEnv });
  assert.equal(email.code, 1, 'injected GIT_CONFIG_COUNT/KEY_0/VALUE_0 must not apply');
  assert.equal(email.stdout, '');
});

test('runGit drops non-repository GIT_* variables from the base environment too', async () => {
  const baseEnv = { ...process.env, GIT_TRACE: '1', GIT_SSH_COMMAND: 'false', GIT_SSL_CAINFO: '/nonexistent' };
  const ambient = await runGit(['version'], { cwd: os.tmpdir(), baseEnv });
  assert.equal(ambient.code, 0);
  assert.equal(ambient.stderr, '', 'inherited GIT_TRACE must not reach git');

  // The same variable passed in env is honored
  const explicit = await runGit(['version'], { cwd: os.tmpdir(), baseEnv, env: { GIT_TRACE: '1' } });
  assert.equal(explicit.code, 0);
  assert.match(explicit.stderr, /trace/);
});

test('runGit still applies repository variables the caller passes explicitly', async (t) => {
  const root = tmpDir(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  assert.equal((await runGit(['init', '-q'], { cwd: repo })).code, 0);

  const result = await runGit(['rev-parse', '--absolute-git-dir'], {
    cwd: root,
    env: { GIT_DIR: path.join(repo, '.git') }
  });
  assert.equal(result.code, 0);
  assert.equal(fs.realpathSync(result.stdout.trim()), fs.realpathSync(path.join(repo, '.git')));
});

test('runGit ignores ambient GIT_* variables that would redirect it to another repository', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-git-env-'));
  try {
    const outer = path.join(root, 'outer');
    const inner = path.join(root, 'inner');
    fs.mkdirSync(outer);
    fs.mkdirSync(inner);
    assert.equal((await runGit(['init', '-q'], { cwd: outer })).code, 0);

    // As inherited when the tool is launched from a git hook or `git -c` alias
    const baseEnv = {
      ...process.env,
      GIT_DIR: path.join(outer, '.git'),
      GIT_WORK_TREE: outer,
      GIT_CONFIG_PARAMETERS: "'user.name'='Injected'"
    };
    assert.equal((await runGit(['init', '-q'], { cwd: inner, baseEnv })).code, 0);
    assert.equal((await runGit(['config', 'user.name', 'Fixer'], { cwd: inner, baseEnv })).code, 0);

    const gitDir = await runGit(['rev-parse', '--absolute-git-dir'], { cwd: inner, baseEnv });
    assert.equal(fs.realpathSync(gitDir.stdout.trim()), fs.realpathSync(path.join(inner, '.git')));
    const name = await runGit(['config', 'user.name'], { cwd: inner, baseEnv });
    assert.equal(name.stdout.trim(), 'Fixer');
    // The caller's repository was never touched
    const outerName = await runGit(['config', '--local', 'user.name'], { cwd: outer });
    assert.notEqual(outerName.code, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runGit still applies GIT_* variables passed explicitly in env', async () => {
  const result = await runGit(['var', 'GIT_AUTHOR_IDENT'], {
    cwd: os.tmpdir(),
    baseEnv: { ...process.env, GIT_AUTHOR_NAME: 'Ambient', GIT_AUTHOR_EMAIL: 'ambient@example.com' },
    env: { GIT_AUTHOR_NAME: 'Explicit', GIT_AUTHOR_EMAIL: 'explicit@example.com' }
  });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^Explicit <explicit@example\.com>/);
});

test('runGit applies the gitAuthEnv header over inherited GIT_CONFIG_* settings', async () => {
  const key = 'http.https://github.com/.extraheader';
  const baseEnv = {
    ...process.env,
    GIT_CONFIG_PARAMETERS: `'${key}'='AUTHORIZATION: basic ambient-params'`,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ambient-0',
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: 'AUTHORIZATION: basic ambient-1'
  };
  const auth = gitAuthEnv('ghp_secret');
  const result = await runGit(['config', '--get-all', key], { cwd: os.tmpdir(), baseEnv, env: auth });
  assert.equal(result.code, 0);
  assert.deepEqual(result.stdout.trim().split('\n'), [auth.GIT_CONFIG_VALUE_0]);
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

test('runGit names a timeout instead of rejecting with a bare "Command failed"', async () => {
  // hash-object --stdin waits on the stdin execFile leaves open
  const started = Date.now();
  await assert.rejects(
    runGit(['-c', 'core.pager=cat', 'hash-object', '--stdin'], { cwd: os.tmpdir(), timeoutMs: 200 }),
    (error) => {
      assert.equal(error.message, 'git hash-object timed out after 200 ms');
      assert.equal(error.timedOut, true);
      assert.equal(error.signal, 'SIGTERM');
      assert.equal(error.cause.killed, true);
      assert.match(error.cause.message, /Command failed/);
      return true;
    }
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

test('formatDuration states timeouts in whole minutes or seconds when they are', () => {
  assert.equal(formatDuration(60000), '1 minute');
  assert.equal(formatDuration(600000), '10 minutes');
  assert.equal(formatDuration(1000), '1 s');
  assert.equal(formatDuration(90000), '90 s');
  assert.equal(formatDuration(1500), '1500 ms');
});

test('runGit names a timed-out stand-in git by its subcommand', async () => {
  // A git that never exits, so the timeout is what stops it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-git-timeout-'));
  try {
    fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    await assert.rejects(
      runGit(['fetch', 'origin'], {
        cwd: dir,
        timeoutMs: 1000,
        baseEnv: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` }
      }),
      { message: 'git fetch timed out after 1 s', timedOut: true }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runGit names the signal when git is killed from outside', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-git-signal-'));
  try {
    fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "partial" >&2\nkill -KILL $$\n', { mode: 0o755 });
    await assert.rejects(
      runGit(['push', 'origin', 'HEAD'], {
        cwd: dir,
        baseEnv: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` }
      }),
      (error) => {
        assert.equal(error.message, 'git push was killed by SIGKILL');
        assert.equal(error.timedOut, false);
        assert.equal(error.signal, 'SIGKILL');
        assert.equal(error.stderr, 'partial\n');
        return true;
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runGit keeps the original error for a git that cannot be started', async () => {
  await assert.rejects(
    runGit(['status'], { cwd: path.join(os.tmpdir(), `sdg-missing-${process.pid}-${Date.now()}`) }),
    (error) => {
      assert.equal(error.code, 'ENOENT');
      // Not wrapped: Node 26 sets timedOut false on its own error, older releases leave it unset
      assert.notEqual(error.timedOut, true);
      assert.equal(error.cause, undefined);
      return true;
    }
  );
});
