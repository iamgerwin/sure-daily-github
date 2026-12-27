import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// `run` is what cron and manual invocations call, and its summary and exit code
// are what they act on. The command runs as a real process; Octokit sends every
// request through the global fetch, which a preloaded module replaces with
// canned responses (matched by method and path, first match wins) and logs each
// request to a file, so no test reaches the network.
const STUB_SOURCE = `
import fs from 'node:fs';
const { routes, logFile } = JSON.parse(process.env.SDG_TEST_FETCH_STUB);
globalThis.fetch = async (url, options = {}) => {
  const method = options.method || 'GET';
  // Octokit encodes the slashes of a contents path as %2F
  const pathname = decodeURIComponent(new URL(String(url)).pathname);
  fs.appendFileSync(logFile, JSON.stringify({ method, path: pathname }) + '\\n');
  const route = routes.find(r => r.method === method && new RegExp(r.path).test(pathname));
  const { status = 200, body = {} } = route || { status: 500, body: { message: 'no stub for ' + method + ' ' + pathname } };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
};
`;

const AUTH_OK = { method: 'GET', path: '^/user$', body: { login: 'octo', id: 42 } };
const NO_FILE = { method: 'GET', path: '^/repos/me/demo/contents/', status: 404, body: { message: 'Not Found' } };

function runCli(t, { routes, args = [], dryRunInConfig = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configFile = path.join(dir, 'config.yaml');
  fs.writeFileSync(configFile, [
    'general:',
    '  mode: "commit"',
    `  dryRun: ${dryRunInConfig}`,
    'repositories:',
    '  - owner: "me"',
    '    repo: "demo"',
    '    enabled: true',
    '    dailyTarget: 1',
    ''
  ].join('\n'));

  const stubFile = path.join(dir, 'stub-fetch.mjs');
  fs.writeFileSync(stubFile, STUB_SOURCE);
  const logFile = path.join(dir, 'requests.log');
  const stateFile = path.join(dir, 'state.json');

  const child = spawnSync(process.execPath, [
    '--import', pathToFileURL(stubFile).href,
    cliPath, 'run', '--config', configFile, ...args
  ], {
    env: {
      ...process.env,
      GITHUB_TOKEN: 'ghp_test',
      LOG_LEVEL: 'error',
      NO_COLOR: '1',
      SDG_STATE_FILE: stateFile,
      SDG_RUN_LOCK_FILE: path.join(dir, 'run.lock'),
      SDG_TEST_FETCH_STUB: JSON.stringify({ routes, logFile })
    },
    encoding: 'utf8',
    timeout: 30000
  });

  const requests = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : [];
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  return { code: child.status, stdout: child.stdout, stderr: child.stderr, requests, state };
}

test('run --dry-run previews the commit, writes nothing and exits 0', (t) => {
  const { code, stdout, stderr, requests, state } = runCli(t, { routes: [AUTH_OK], args: ['--dry-run'] });

  assert.equal(code, 0, stderr);
  assert.match(stdout, /✅ Execution completed/);
  assert.match(stdout, /^Total: {6}1$/m);
  assert.match(stdout, /^Successful: 0$/m);
  assert.match(stdout, /^Previewed: {2}1 \(dry run, nothing created\)$/m);
  assert.match(stdout, /^Skipped: {4}0$/m);
  assert.match(stdout, /^Failed: {5}0$/m);
  // Only the authentication check reaches GitHub; nothing is read or written
  assert.deepEqual(requests, [{ method: 'GET', path: '/user' }]);
  assert.equal(state?.repositories?.['me/demo']?.counters?.daily?.count ?? 0, 0);
});

test('run treats dryRun set in the config file like --dry-run', (t) => {
  const { code, stdout, stderr, requests } = runCli(t, { routes: [AUTH_OK], dryRunInConfig: true });

  assert.equal(code, 0, stderr);
  assert.match(stdout, /^Previewed: {2}1 \(dry run, nothing created\)$/m);
  assert.deepEqual(requests, [{ method: 'GET', path: '/user' }]);
});

test('run creates the commit, counts it in the state file and exits 0', (t) => {
  const { code, stdout, stderr, requests, state } = runCli(t, {
    routes: [
      AUTH_OK,
      NO_FILE,
      { method: 'PUT', path: '^/repos/me/demo/contents/daily-updates/', status: 201, body: { content: {}, commit: { sha: 'abc123' } } }
    ]
  });

  assert.equal(code, 0, stderr);
  assert.match(stdout, /^Successful: 1$/m);
  assert.match(stdout, /^Failed: {5}0$/m);
  // The previewed line belongs to dry runs only
  assert.doesNotMatch(stdout, /Previewed:/);
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1);
  assert.equal(state.repositories['me/demo'].counters.daily.count, 1);
  assert.equal(state.repositories['me/demo'].totals.commits, 1);
});

test('run lists a failed repository with its reason and exits 1', (t) => {
  const { code, stdout, stderr, state } = runCli(t, {
    routes: [
      AUTH_OK,
      NO_FILE,
      { method: 'PUT', path: '^/repos/me/demo/contents/', status: 422, body: { message: 'Invalid request: branch protected' } }
    ]
  });

  assert.equal(code, 1, stdout);
  assert.match(stdout, /✅ Execution completed/);
  assert.match(stdout, /^Failed: {5}1$/m);
  assert.match(stderr, /❌ Failed repositories:\n {3}me\/demo: .*branch protected/);
  // A failed commit is not counted, so the next run tries again
  assert.equal(state?.repositories?.['me/demo']?.counters?.daily?.count ?? 0, 0);
});

test('run reports a rejected token as an execution failure and exits 1', (t) => {
  const { code, stdout, stderr, requests } = runCli(t, {
    routes: [{ method: 'GET', path: '^/user$', status: 401, body: { message: 'Bad credentials' } }]
  });

  assert.equal(code, 1, stdout);
  assert.match(stderr, /❌ Execution failed: GitHub authentication failed: .*Bad credentials/);
  assert.doesNotMatch(stdout, /Execution completed/);
  // Authentication fails before any repository is touched
  assert.deepEqual(requests, [{ method: 'GET', path: '/user' }]);
});

test('run rejects a missing GitHub token while loading the config and exits 1', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.yaml');
  fs.writeFileSync(configFile, 'repositories:\n  - owner: "me"\n    repo: "demo"\n');
  // An empty variable counts as unset, and dotenv never overrides a variable
  // that is already set, so a project .env cannot supply a token here
  const env = { ...process.env, GITHUB_TOKEN: '', LOG_LEVEL: 'error', SDG_RUN_LOCK_FILE: path.join(dir, 'run.lock'), SDG_STATE_FILE: path.join(dir, 'state.json') };

  const child = spawnSync(process.execPath, [cliPath, 'run', '--config', configFile], { env, encoding: 'utf8', timeout: 30000 });

  assert.equal(child.status, 1, child.stdout);
  assert.match(child.stderr, /❌ Error: Configuration validation failed:\nGITHUB_TOKEN environment variable is required/);
  assert.doesNotMatch(child.stdout, /Execution completed/);
});
