import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import AdvancedIssueHandler from '../src/github/advanced-issue-handler.js';
import { authFailureMessage } from '../src/github/client.js';

// The other advanced issue handler tests replace handler.client with a stub, so
// nothing else checks that init() authenticates through a real Octokit or that
// the client it builds exposes the issues.create call processRepositories makes.
// Octokit sends its requests through the global fetch, stubbed here per test.
function stubFetch(t, respond) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const headers = new Headers(options.headers);
    const request = {
      method: options.method || 'GET',
      url: String(url),
      authorization: headers.get('authorization'),
      body: options.body ? JSON.parse(options.body) : undefined
    };
    requests.push(request);
    const { status = 200, body = {} } = respond(request);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' }
    });
  };
  t.after(() => { globalThis.fetch = original; });
  return requests;
}

function createHandler(t, token = 'ghp_test') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-issue-init-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.SDG_ISSUE_STATE_FILE = path.join(dir, 'issue-state.json');
  try {
    return new AdvancedIssueHandler(token);
  } finally {
    delete process.env.SDG_ISSUE_STATE_FILE;
  }
}

test('init authenticates with the token and reports the login', async (t) => {
  const requests = stubFetch(t, () => ({ body: { login: 'octo', id: 42 } }));
  const handler = createHandler(t);

  const result = await handler.init();

  assert.deepEqual(result, { success: true, user: 'octo' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, 'https://api.github.com/user');
  assert.equal(requests[0].authorization, 'token ghp_test');
});

test('init reports a rejected token with the API reason instead of throwing', async (t) => {
  const requests = stubFetch(t, () => ({
    status: 401,
    body: { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' }
  }));
  const handler = createHandler(t, 'ghp_revoked');

  const result = await handler.init();

  assert.equal(result.success, false);
  assert.match(result.error, /Bad credentials/);
  // A 401 is not transient: one request, no retries
  assert.equal(requests.length, 1);
  // The executor turns this result into the message `run` prints
  assert.match(authFailureMessage(result), /^GitHub authentication failed: Bad credentials/);
});

test('issues are created through the client init builds', async (t) => {
  const requests = stubFetch(t, (request) => (request.url.endsWith('/user')
    ? { body: { login: 'octo', id: 42 } }
    : { status: 201, body: { number: 7, html_url: 'https://github.com/me/demo/issues/7', title: request.body.title } }));
  const handler = createHandler(t);
  handler.delay = async () => {};
  assert.equal((await handler.init()).success, true);

  const repo = {
    owner: 'me',
    repo: 'demo',
    enabled: true,
    dailyTarget: { min: 1, max: 1 },
    intervalMinutes: null,
    labels: ['automated']
  };
  const template = { title: 'Update for ${repo}', body: 'Body for ${repo}', labels: ['docs'] };
  const config = { general: { timezone: 'UTC' }, randomization: {}, contentTemplates: [template] };
  const results = await handler.processRepositories([repo], template, false, config);

  const created = requests.filter(request => request.method === 'POST');
  assert.equal(created.length, 1);
  assert.equal(created[0].url, 'https://api.github.com/repos/me/demo/issues');
  assert.equal(created[0].authorization, 'token ghp_test');
  assert.equal(created[0].body.title, 'Update for demo');
  assert.equal(created[0].body.body, 'Body for demo');
  assert.deepEqual(created[0].body.labels, ['docs', 'automated']);

  const [result] = results;
  assert.equal(result.success, true);
  assert.equal(result.dryRun, undefined);
  assert.equal(JSON.parse(fs.readFileSync(handler.stateFile, 'utf8')).repositories['me/demo'].issuesCreatedToday, 1);
});
