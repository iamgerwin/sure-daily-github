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

test('runGit names a timeout instead of rejecting with a bare "Command failed"', async () => {
  // hash-object --stdin waits on the stdin execFile leaves open
  const started = Date.now();
  await assert.rejects(
    runGit(['-c', 'core.pager=cat', 'hash-object', '--stdin'], { cwd: os.tmpdir(), timeoutMs: 200 }),
    (error) => {
      assert.equal(error.message, 'git hash-object timed out after 200 ms');
      assert.equal(error.timedOut, true);
      assert.equal(error.signal, 'SIGTERM');
      assert.match(error.cause.message, /Command failed/);
      return true;
    }
  );
  assert.ok(Date.now() - started < 5000);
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
      assert.equal(error.timedOut, undefined);
      return true;
    }
  );
});
