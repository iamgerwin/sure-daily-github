import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createOctokit, USER_AGENT, getRetryDelayMs, SECONDARY_RATE_LIMIT_DELAY_MS, MAX_RETRY_DELAY_MS, MAX_REQUEST_RETRIES, getRequestRetries, getRequestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, isIdempotentRequest, parseRetryAfterMs, serverNow, graphqlRateLimitError, attemptSignal } from '../src/github/octokit.js';
import { MAX_TIMER_MS } from '../src/utils/process.js';
import logger from '../src/utils/logger.js';
import GitHubClient from '../src/github/client.js';
import AdvancedIssueHandler from '../src/github/advanced-issue-handler.js';

// Serves the queued responses in order, recording each request method
async function startServer(responses, retry = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.method);
    const { status, headers = {}, message = 'error', body } = responses[Math.min(requests.length - 1, responses.length - 1)];
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body ?? (status < 400 ? { login: 'me' } : { message })));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    requests,
    octokit: createOctokit({ baseUrl: `http://127.0.0.1:${port}`, retry: { baseDelayMs: 5, ...retry } }),
    close: () => { server.closeAllConnections(); server.close(); }
  };
}

test('GET requests are retried after a transient 5xx', async () => {
  const srv = await startServer([{ status: 502 }, { status: 200 }]);
  try {
    const { data } = await srv.octokit.request('GET /user');
    assert.equal(data.login, 'me');
    assert.equal(srv.requests.length, 2);
  } finally {
    srv.close();
  }
});

test('POST requests are not retried after a 5xx to avoid duplicate writes', async () => {
  const srv = await startServer([{ status: 500 }, { status: 201 }]);
  try {
    await assert.rejects(srv.octokit.request('POST /repos/{owner}/{repo}/issues', { owner: 'me', repo: 'r', title: 't' }));
    assert.equal(srv.requests.length, 1);
  } finally {
    srv.close();
  }
});

for (const method of ['PUT', 'PATCH', 'DELETE']) {
  test(`${method} requests are not retried after a 5xx to avoid duplicate writes`, async () => {
    const srv = await startServer([{ status: 500 }, { status: 200 }]);
    try {
      await assert.rejects(srv.octokit.request(`${method} /repos/me/r/contents/daily.md`),
        error => error.status === 500);
      assert.deepEqual(srv.requests, [method]);
    } finally {
      srv.close();
    }
  });

  test(`${method} requests can still retry a rejected rate-limited write`, async () => {
    const srv = await startServer([{ status: 429, headers: { 'retry-after': '0' } }, { status: 200 }]);
    try {
      await srv.octokit.request(`${method} /repos/me/r/contents/daily.md`);
      assert.deepEqual(srv.requests, [method, method]);
    } finally {
      srv.close();
    }
  });
}

for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
  test(`${method} requests are not retried after a network failure`, async () => {
    let calls = 0;
    const octokit = createOctokit({
      retry: { baseDelayMs: 1 },
      request: { fetch: async () => {
        calls++;
        throw new Error('socket disconnected after sending request');
      } }
    });

    await assert.rejects(octokit.request(`${method} /repos/me/r/issues/1`),
      /socket disconnected after sending request/);
    assert.equal(calls, 1);
  });
}

for (const method of ['GET', 'HEAD']) {
  test(`${method} requests recover from a network failure`, async () => {
    let calls = 0;
    const octokit = createOctokit({
      retry: { baseDelayMs: 1 },
      request: { fetch: async () => {
        calls++;
        if (calls === 1) throw new Error('socket disconnected');
        return new Response(null, { status: 200 });
      } }
    });

    const response = await octokit.request(`${method} /user`);
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
  });
}

test('POST requests are retried when rate limited with retry-after', async () => {
  const srv = await startServer([{ status: 403, headers: { 'retry-after': '0' } }, { status: 201 }]);
  try {
    await srv.octokit.request('POST /repos/{owner}/{repo}/issues', { owner: 'me', repo: 'r', title: 't' });
    assert.deepEqual(srv.requests, ['POST', 'POST']);
  } finally {
    srv.close();
  }
});

test('GraphQL queries are retried after a transient 5xx', async () => {
  const srv = await startServer([{ status: 502 }, { status: 200 }]);
  try {
    await srv.octokit.graphql('query ($owner: String!) { repository(owner: $owner, name: "r") { id } }', { owner: 'me' });
    assert.deepEqual(srv.requests, ['POST', 'POST']);
  } finally {
    srv.close();
  }
});

test('GraphQL mutations are not retried after a 5xx to avoid duplicate writes', async () => {
  const srv = await startServer([{ status: 502 }, { status: 200 }]);
  try {
    await assert.rejects(srv.octokit.graphql('mutation ($id: ID!) { pinIssue(input: { issueId: $id }) { clientMutationId } }', { id: 'x' }));
    assert.equal(srv.requests.length, 1);
  } finally {
    srv.close();
  }
});

const GRAPHQL_QUERY = 'query ($owner: String!) { repository(owner: $owner, name: "r") { id } }';
// GitHub sends the spent quota's headers with RATE_LIMITED; a reset already
// reached lets the retry go at once instead of after the headerless minute
const RATE_LIMITED = {
  status: 200,
  headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' },
  body: { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }
};
const GRAPHQL_OK = { status: 200, body: { data: { repository: { id: 'R_1' } } } };

test('GraphQL queries are retried after a RATE_LIMITED response', async () => {
  const srv = await startServer([RATE_LIMITED, GRAPHQL_OK]);
  try {
    const data = await srv.octokit.graphql(GRAPHQL_QUERY, { owner: 'me' });
    assert.deepEqual(data, { repository: { id: 'R_1' } });
    assert.deepEqual(srv.requests, ['POST', 'POST']);
  } finally {
    srv.close();
  }
});

test('GraphQL mutations are retried after a RATE_LIMITED response since none ran', async () => {
  const srv = await startServer([RATE_LIMITED, { status: 200, body: { data: { pinIssue: null } } }]);
  try {
    await srv.octokit.graphql('mutation ($id: ID!) { pinIssue(input: { issueId: $id }) { clientMutationId } }', { id: 'x' });
    assert.equal(srv.requests.length, 2);
  } finally {
    srv.close();
  }
});

test('GraphQL RATE_LIMITED responses reject with the GraphQL error once retries run out', async () => {
  const srv = await startServer([RATE_LIMITED]);
  try {
    await assert.rejects(srv.octokit.graphql(GRAPHQL_QUERY, { owner: 'me' }), /API rate limit exceeded/);
    assert.equal(srv.requests.length, 3); // 1 attempt + 2 default retries
  } finally {
    srv.close();
  }
});

test('GraphQL RATE_LIMITED responses are not retried for a distant rate limit reset', async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const srv = await startServer([
    { ...RATE_LIMITED, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } },
    GRAPHQL_OK
  ]);
  try {
    await assert.rejects(srv.octokit.graphql(GRAPHQL_QUERY, { owner: 'me' }), /API rate limit exceeded/);
    assert.equal(srv.requests.length, 1);
  } finally {
    srv.close();
  }
});

test('other GraphQL errors are not retried', async () => {
  const srv = await startServer([
    { status: 200, body: { data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] } },
    GRAPHQL_OK
  ]);
  try {
    await assert.rejects(srv.octokit.graphql(GRAPHQL_QUERY, { owner: 'me' }), /Could not resolve/);
    assert.equal(srv.requests.length, 1);
  } finally {
    srv.close();
  }
});

test('graphqlRateLimitError only flags RATE_LIMITED GraphQL responses', () => {
  assert.equal(graphqlRateLimitError({ status: 200, data: { login: 'me' } }), null);
  assert.equal(graphqlRateLimitError({ status: 200, data: { errors: [{ type: 'NOT_FOUND' }] } }), null);
  assert.equal(graphqlRateLimitError(undefined), null);
  const error = graphqlRateLimitError({ status: 200, headers: {}, data: { errors: [{ type: 'RATE_LIMITED', message: 'slow down' }] } });
  assert.equal(error.message, 'slow down');
  // Without rate limit headers it waits the minute GitHub asks for, not the backoff
  assert.equal(getRetryDelayMs(error, { method: 'POST', url: '/graphql', query: 'mutation { a }' }, 0, 10), SECONDARY_RATE_LIMIT_DELAY_MS);
});

test('isIdempotentRequest only treats reads as idempotent', () => {
  assert.equal(isIdempotentRequest('GET'), true);
  assert.equal(isIdempotentRequest({ method: 'head', url: '/x' }), true);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/graphql', query: '{ viewer { login } }' }), true);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/graphql', query: 'query Q { viewer { login } }' }), true);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/graphql', query: '  mutation { a }' }), false);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/graphql', query: 'subscription { a }' }), false);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/graphql', query: 'query A { a } mutation B { b }' }), false);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/graphql' }), false);
  assert.equal(isIdempotentRequest({ method: 'POST', url: '/repos/o/r/issues', query: '{ a }' }), false);
  assert.equal(isIdempotentRequest(undefined), false);
});

test('retries stop after the configured limit', async () => {
  const srv = await startServer([{ status: 503 }]);
  try {
    await assert.rejects(srv.octokit.request('GET /user'), err => err.status === 503);
    assert.equal(srv.requests.length, 3); // 1 attempt + 2 default retries
  } finally {
    srv.close();
  }
});

test('client errors such as 404 are not retried', async () => {
  const srv = await startServer([{ status: 404 }]);
  try {
    await assert.rejects(srv.octokit.request('GET /user'), err => err.status === 404);
    assert.equal(srv.requests.length, 1);
  } finally {
    srv.close();
  }
});

test('an active caller signal still allows transient retries', async () => {
  const srv = await startServer([{ status: 502 }, { status: 200 }]);
  const controller = new AbortController();
  try {
    const { data } = await srv.octokit.request('GET /user', {
      request: { signal: controller.signal }
    });
    assert.equal(data.login, 'me');
    assert.equal(srv.requests.length, 2);
    assert.equal(controller.signal.aborted, false);
  } finally {
    srv.close();
  }
});

test('an already canceled request never reaches the transport', async () => {
  const controller = new AbortController();
  const reason = new Error('scan canceled');
  controller.abort(reason);
  let calls = 0;
  const octokit = createOctokit({ request: { fetch: async () => { calls++; } } });

  await assert.rejects(octokit.request('GET /user', {
    request: { signal: controller.signal }
  }), error => error === reason);
  assert.equal(calls, 0);
});

test('a caller abort wrapped as a network error is not retried', async () => {
  const controller = new AbortController();
  const reason = new Error('scan canceled');
  let calls = 0;
  const octokit = createOctokit({
    retry: { baseDelayMs: 1 },
    request: { fetch: async () => {
      calls++;
      controller.abort(reason);
      throw new Error('network failure');
    } }
  });

  await assert.rejects(octokit.request('GET /user', {
    request: { signal: controller.signal }
  }), error => error === reason);
  assert.equal(calls, 1);
});

test('canceling during retry backoff clears the wait and prevents another attempt', async () => {
  const controller = new AbortController();
  const reason = new Error('scan canceled');
  let calls = 0;
  let timer;
  const octokit = createOctokit({
    retry: { baseDelayMs: 200 },
    request: { fetch: async () => {
      calls++;
      timer = setTimeout(() => controller.abort(reason), 20);
      return new Response(JSON.stringify({ message: 'unavailable' }), {
        status: 503, headers: { 'content-type': 'application/json' }
      });
    } }
  });

  try {
    await assert.rejects(octokit.request('GET /user', {
      request: { signal: controller.signal }
    }), error => error.code === 'ABORT_ERR' && error.cause === reason);
    assert.equal(calls, 1);
  } finally {
    clearTimeout(timer);
  }
});

test('each retry of a timed-out GET gets a fresh deadline', async () => {
  let calls = 0;
  // First request stalls past the timeout; the second answers immediately
  const server = http.createServer((req, res) => {
    if (++calls === 1) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ login: 'me' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  process.env.GITHUB_REQUEST_TIMEOUT_MS = '200';
  try {
    const octokit = createOctokit({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      retry: { baseDelayMs: 5 }
    });
    const { data } = await octokit.request('GET /user');
    assert.equal(data.login, 'me');
    assert.equal(calls, 2);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
    server.closeAllConnections();
    server.close();
  }
});

// The first request stalls; later ones answer immediately
async function startStallingServer() {
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (++calls === 1) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ login: 'me' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    calls: () => calls,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections(); server.close(); }
  };
}

test('a caller signal keeps the per-attempt deadline, so a stalled GET is retried', { skip: typeof AbortSignal.any !== 'function' }, async () => {
  const srv = await startStallingServer();
  const controller = new AbortController();
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '200';
  try {
    const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { baseDelayMs: 5 } });
    const started = Date.now();
    const { data } = await octokit.request('GET /user', { request: { signal: controller.signal } });
    assert.equal(data.login, 'me');
    assert.equal(srv.calls(), 2);
    assert.ok(Date.now() - started < 5000, 'the stalled attempt should time out quickly');
    assert.equal(controller.signal.aborted, false);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
    srv.close();
  }
});

test('a request made after an earlier request\'s deadline still gets its own', async () => {
  const signals = [];
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '50';
  try {
    const octokit = createOctokit({
      request: { fetch: async (url, options) => {
        signals.push(options.signal);
        return new Response(JSON.stringify({ login: 'me' }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      } }
    });
    await octokit.request('GET /user');
    // Past the first request's deadline: reusing its signal would abort at once
    await new Promise(resolve => setTimeout(resolve, 120));
    const { data } = await octokit.request('GET /user');
    assert.equal(data.login, 'me');
    assert.equal(signals.length, 2);
    assert.notEqual(signals[0], signals[1]);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
  }
});

test('a client without request options keeps later requests alive past the first deadline', async () => {
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '50';
  const srv = await startServer([{ status: 200 }]);
  try {
    await srv.octokit.request('GET /user');
    await new Promise(resolve => setTimeout(resolve, 120));
    const { data } = await srv.octokit.request('GET /user');
    assert.equal(data.login, 'me');
    assert.equal(srv.requests.length, 2);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
    srv.close();
  }
});

test('a caller abort during a stalled request still wins over the deadline and is not retried', async () => {
  const srv = await startStallingServer();
  const controller = new AbortController();
  const reason = new Error('scan canceled');
  const timer = setTimeout(() => controller.abort(reason), 50);
  try {
    const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { baseDelayMs: 5 } });
    await assert.rejects(octokit.request('GET /user', { request: { signal: controller.signal } }), error => error === reason);
    assert.equal(srv.calls(), 1);
  } finally {
    clearTimeout(timer);
    srv.close();
  }
});

test('a stalled POST with an active caller signal times out without a retry', { skip: typeof AbortSignal.any !== 'function' }, async () => {
  const srv = await startStallingServer();
  const controller = new AbortController();
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '200';
  try {
    const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { baseDelayMs: 5 } });
    const started = Date.now();
    await assert.rejects(octokit.request('POST /repos/{owner}/{repo}/issues', {
      owner: 'me', repo: 'r', title: 't', request: { signal: controller.signal }
    }));
    // The write may have been applied, so the timed-out attempt is not repeated
    assert.equal(srv.calls(), 1);
    assert.ok(Date.now() - started < 5000, 'the stalled attempt should time out quickly');
    assert.equal(controller.signal.aborted, false);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
    srv.close();
  }
});

// AbortSignal.timeout's timer does not keep the event loop alive, so waiting on
// it alone lets the test runner exit before the deadline fires
function aborted(signal) {
  return new Promise(resolve => {
    const keepAlive = setInterval(() => {}, 1000);
    signal.addEventListener('abort', () => { clearInterval(keepAlive); resolve(); }, { once: true });
  });
}

test('attemptSignal combines the caller signal with the deadline', { skip: typeof AbortSignal.any !== 'function' }, async () => {
  assert.equal(attemptSignal(undefined, 1000).aborted, false);

  const controller = new AbortController();
  const signal = attemptSignal(controller.signal, 20);
  assert.notEqual(signal, controller.signal);
  await aborted(signal);
  assert.equal(signal.reason.name, 'TimeoutError');
  assert.equal(controller.signal.aborted, false);

  const caller = new AbortController();
  const reason = new Error('stop');
  const combined = attemptSignal(caller.signal, 60000);
  caller.abort(reason);
  assert.equal(combined.aborted, true);
  assert.equal(combined.reason, reason);
});

test('a caller signal is not left on the client defaults for later requests', async () => {
  const signals = [];
  const octokit = createOctokit({
    request: { fetch: async (url, options) => {
      signals.push(options.signal);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    } }
  });
  const controller = new AbortController();
  await octokit.request('GET /user', { request: { signal: controller.signal } });
  controller.abort(new Error('scan canceled'));
  await octokit.request('GET /user');
  // The first request's signal follows the caller's abort; the next one does not
  assert.equal(signals[0].aborted, true);
  assert.notEqual(signals[1], controller.signal);
  assert.equal(signals[1].aborted, false);
});

test('getRetryDelayMs refuses to wait for a distant rate limit reset', () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const error = { status: 403, response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } } };
  assert.equal(getRetryDelayMs(error, 'GET', 0), null);
});

test('getRetryDelayMs treats a plain 403 as a permanent failure', () => {
  assert.equal(getRetryDelayMs({ status: 403, response: { headers: {} } }, 'GET', 0), null);
});

const SECONDARY_MESSAGE = 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.';

test('getRetryDelayMs waits a minute after a secondary rate limit 403 without headers', async () => {
  // Capture the error octokit really raises, so the message format is covered
  const srv = await startServer([{ status: 403, message: SECONDARY_MESSAGE }], { retries: 0 });
  try {
    const error = await srv.octokit.request('POST /repos/{owner}/{repo}/issues', { owner: 'me', repo: 'r', title: 't' })
      .then(() => assert.fail('expected a 403'), err => err);
    assert.equal(error.status, 403);
    assert.equal(getRetryDelayMs(error, 'POST', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
    assert.ok(SECONDARY_RATE_LIMIT_DELAY_MS <= MAX_RETRY_DELAY_MS);
  } finally {
    srv.close();
  }
});

test('getRetryDelayMs waits a minute after a secondary rate limit 429 without headers', () => {
  const error = { status: 429, message: SECONDARY_MESSAGE, response: { headers: {} } };
  assert.equal(getRetryDelayMs(error, 'GET', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
  assert.equal(getRetryDelayMs({ ...error, message: 'You have triggered an abuse detection mechanism.' }, 'GET', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
});

test('getRetryDelayMs waits a minute after a 429 without headers or a secondary rate limit message', () => {
  // A 1-2s backoff would be refused again and spend every retry
  const error = { status: 429, message: 'Too Many Requests', response: { headers: {} } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
  assert.equal(getRetryDelayMs(error, 'GET', 1), SECONDARY_RATE_LIMIT_DELAY_MS);
});

test('getRetryDelayMs waits a minute for a spent primary limit without a reset header', () => {
  const error = { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } };
  assert.equal(getRetryDelayMs(error, 'GET', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
});

test('getRetryDelayMs keeps a short retry-after or reached reset below the headerless minute', () => {
  assert.equal(getRetryDelayMs({ status: 429, response: { headers: { 'retry-after': '2' } } }, 'POST', 0), 2000);
  const reset = String(Math.floor(Date.now() / 1000) - 1);
  assert.equal(getRetryDelayMs({ status: 403, response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } } }, 'GET', 0), 0);
});

test('getRetryDelayMs prefers retry-after over the secondary rate limit default', () => {
  const error = { status: 403, message: SECONDARY_MESSAGE, response: { headers: { 'retry-after': '3' } } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), 3000);
});

test('parseRetryAfterMs reads delay-seconds and HTTP-dates', () => {
  const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
  assert.equal(parseRetryAfterMs('3', now), 3000);
  assert.equal(parseRetryAfterMs(' 0 ', now), 0);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:30 GMT', now), 30000);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:50 GMT', now), -10000);
  for (const value of ['', 'soon', '1.5', '-5']) {
    assert.ok(Number.isNaN(parseRetryAfterMs(value, now)), `expected NaN for ${JSON.stringify(value)}`);
  }
});

test('getRetryDelayMs waits until a retry-after HTTP-date', () => {
  const retryAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 20000).toUTCString();
  const error = { status: 429, response: { headers: { 'retry-after': retryAt } } };
  const delay = getRetryDelayMs(error, 'POST', 0);
  assert.ok(delay > 15000 && delay <= 21000, `expected about 20s, got ${delay}`);
});

test('getRetryDelayMs gives up on a retry-after HTTP-date beyond the maximum delay', () => {
  const retryAt = new Date(Date.now() + MAX_RETRY_DELAY_MS + 60000).toUTCString();
  const error = { status: 429, response: { headers: { 'retry-after': retryAt } } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), null);
});

test('getRetryDelayMs retries at once when a retry-after HTTP-date has passed', () => {
  const error = { status: 429, response: { headers: { 'retry-after': new Date(Date.now() - 5000).toUTCString() } } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), 0);
});

test('getRetryDelayMs falls back to the secondary rate limit wait for an unparseable retry-after', () => {
  const error = { status: 403, message: SECONDARY_MESSAGE, response: { headers: { 'retry-after': 'soon' } } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
});

test('serverNow reads the response Date header and falls back to the local clock', () => {
  assert.equal(serverNow({ date: 'Wed, 21 Oct 2026 07:28:00 GMT' }, 5), Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'));
  for (const headers of [{}, { date: '' }, { date: 'not a date' }, null, undefined]) {
    assert.equal(serverNow(headers, 5), 5, `expected the local clock for ${JSON.stringify(headers)}`);
  }
});

// A host clock two minutes slow: the reset is 30s away on GitHub's clock but
// 150s away on the host's, past the maximum delay
test('getRetryDelayMs measures x-ratelimit-reset against the response Date on a slow host clock', () => {
  const server = Math.floor(Date.now() / 1000) * 1000 + 120000;
  const headers = { date: new Date(server).toUTCString(), 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(server / 1000 + 30) };
  assert.equal(getRetryDelayMs({ status: 403, response: { headers } }, 'GET', 0), 30000);
});

// A host clock two minutes fast: the reset still lies 30s ahead for GitHub,
// though it has passed on the host clock and would be retried at once
test('getRetryDelayMs measures x-ratelimit-reset against the response Date on a fast host clock', () => {
  const server = Math.floor(Date.now() / 1000) * 1000 - 120000;
  const headers = { date: new Date(server).toUTCString(), 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(server / 1000 + 30) };
  assert.equal(getRetryDelayMs({ status: 429, response: { headers } }, 'POST', 0), 30000);
});

test('getRetryDelayMs measures a retry-after HTTP-date against the response Date', () => {
  const server = Math.floor(Date.now() / 1000) * 1000 + 120000;
  const headers = { date: new Date(server).toUTCString(), 'retry-after': new Date(server + 20000).toUTCString() };
  assert.equal(getRetryDelayMs({ status: 429, response: { headers } }, 'POST', 0), 20000);
  // The same on a 503 for a read
  assert.equal(getRetryDelayMs({ status: 503, response: { headers } }, 'GET', 0), 20000);
});

test('getRetryDelayMs keeps delay-seconds retry-after independent of the response Date', () => {
  const headers = { date: 'Wed, 21 Oct 2020 07:28:00 GMT', 'retry-after': '7' };
  assert.equal(getRetryDelayMs({ status: 429, response: { headers } }, 'POST', 0), 7000);
});

test('a rate-limited request waits for x-ratelimit-reset measured on the server clock', async () => {
  // The reset reads as passed on the local clock, so without the Date header
  // the retry would not wait; with it, the wait is the server-side second
  const server = Math.floor(Date.now() / 1000) * 1000 - 120000;
  const srv = await startServer([
    { status: 403, headers: { date: new Date(server).toUTCString(), 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(server / 1000 + 1) } },
    { status: 200 }
  ]);
  try {
    const started = Date.now();
    await srv.octokit.request('GET /user');
    assert.deepEqual(srv.requests, ['GET', 'GET']);
    assert.ok(Date.now() - started >= 900, 'expected the retry to wait about a second');
  } finally {
    srv.close();
  }
});

test('getRetryDelayMs ignores a distant x-ratelimit-reset on a secondary rate limit with quota left', () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const error = { status: 403, message: SECONDARY_MESSAGE, response: { headers: { 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': reset } } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), SECONDARY_RATE_LIMIT_DELAY_MS);
});

test('POST requests are retried after a secondary rate limit with retry-after', async () => {
  const srv = await startServer([{ status: 403, message: SECONDARY_MESSAGE, headers: { 'retry-after': '0' } }, { status: 201 }]);
  try {
    await srv.octokit.request('POST /repos/{owner}/{repo}/issues', { owner: 'me', repo: 'r', title: 't' });
    assert.deepEqual(srv.requests, ['POST', 'POST']);
  } finally {
    srv.close();
  }
});

test('getRetryDelayMs waits the retry-after a 5xx asks for on a read', () => {
  const error = { status: 503, response: { headers: { 'retry-after': '20' } } };
  assert.equal(getRetryDelayMs(error, 'GET', 0), 20000);
  const dated = { status: 503, response: { headers: { 'retry-after': new Date(Date.now() + 30000).toUTCString() } } };
  const delay = getRetryDelayMs(dated, 'GET', 0);
  assert.ok(delay > 25000 && delay <= 30000, `expected about 30s, got ${delay}`);
  const passed = { status: 503, response: { headers: { 'retry-after': new Date(Date.now() - 5000).toUTCString() } } };
  assert.equal(getRetryDelayMs(passed, 'GET', 0), 0);
});

test('getRetryDelayMs gives up on a 5xx retry-after beyond the maximum wait', () => {
  const error = { status: 503, response: { headers: { 'retry-after': String(MAX_RETRY_DELAY_MS / 1000 + 1) } } };
  assert.equal(getRetryDelayMs(error, 'GET', 0), null);
});

test('getRetryDelayMs keeps the backoff for a 5xx without a usable retry-after', () => {
  assert.equal(getRetryDelayMs({ status: 502, response: { headers: {} } }, 'GET', 1, 1000), 2000);
  assert.equal(getRetryDelayMs({ status: 503, response: { headers: { 'retry-after': 'soon' } } }, 'GET', 0, 1000), 1000);
  assert.equal(getRetryDelayMs({ status: 503 }, 'GET', 0, 1000), 1000);
});

test('getRetryDelayMs still never retries a 5xx write, even with retry-after', () => {
  const error = { status: 503, response: { headers: { 'retry-after': '1' } } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), null);
});

test('GET requests are retried after a 503 with retry-after', async () => {
  const srv = await startServer([{ status: 503, headers: { 'retry-after': '0' } }, { status: 200 }]);
  try {
    const { data } = await srv.octokit.request('GET /user');
    assert.equal(data.login, 'me');
    assert.deepEqual(srv.requests, ['GET', 'GET']);
  } finally {
    srv.close();
  }
});

test('getRetryDelayMs still treats a 403 permission error as permanent', () => {
  const error = { status: 403, message: 'Resource not accessible by integration', response: { headers: {} } };
  assert.equal(getRetryDelayMs(error, 'POST', 0), null);
});

test('getRequestRetries reads GITHUB_REQUEST_RETRIES and falls back on invalid values', () => {
  process.env.GITHUB_REQUEST_RETRIES = '0';
  try {
    assert.equal(getRequestRetries(), 0);
    process.env.GITHUB_REQUEST_RETRIES = 'abc';
    assert.equal(getRequestRetries(), 2);
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

// Blank, whitespace, '-1', '0x10', '+3' and similar are covered by the tests
// below; these are the forms only this test guards
test('getRequestRetries reads leading zeros and rejects whole-looking non-integers', () => {
  try {
    process.env.GITHUB_REQUEST_RETRIES = '05';
    assert.equal(getRequestRetries(), 5);
    for (const value of ['1e9', '3.0', '2 3']) {
      process.env.GITHUB_REQUEST_RETRIES = value;
      assert.equal(getRequestRetries(), 2, `value ${JSON.stringify(value)}`);
    }
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestRetries still lets 0 and 00 disable retries', () => {
  try {
    for (const value of ['0', '00', ' 0 ']) {
      process.env.GITHUB_REQUEST_RETRIES = value;
      assert.equal(getRequestRetries(), 0, JSON.stringify(value));
    }
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestRetries caps a large count at MAX_REQUEST_RETRIES', () => {
  try {
    process.env.GITHUB_REQUEST_RETRIES = String(MAX_REQUEST_RETRIES);
    assert.equal(getRequestRetries(), MAX_REQUEST_RETRIES);
    for (const value of [String(MAX_REQUEST_RETRIES + 1), '1000', '999999999']) {
      process.env.GITHUB_REQUEST_RETRIES = value;
      assert.equal(getRequestRetries(), MAX_REQUEST_RETRIES, value);
    }
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestRetries keeps the default for a blank value instead of disabling retries', () => {
  try {
    for (const blank of ['', ' ', '\t', ' \n ']) {
      process.env.GITHUB_REQUEST_RETRIES = blank;
      assert.equal(getRequestRetries(), 2, JSON.stringify(blank));
    }
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestRetries ignores surrounding whitespace around a whole number', () => {
  try {
    process.env.GITHUB_REQUEST_RETRIES = ' 5 ';
    assert.equal(getRequestRetries(), 5);
    process.env.GITHUB_REQUEST_RETRIES = '0\n';
    assert.equal(getRequestRetries(), 0);
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestRetries rejects values that are not plain whole digits', () => {
  try {
    for (const raw of ['-1', '1.5', '0x10', '1e3', '+3', '3 retries', '99999999999999999999']) {
      process.env.GITHUB_REQUEST_RETRIES = raw;
      assert.equal(getRequestRetries(), 2, raw);
    }
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

function captureWarnings(t) {
  const warnings = [];
  const original = logger.warn;
  logger.warn = (message, meta) => warnings.push({ message, meta });
  t.after(() => { logger.warn = original; });
  return warnings;
}

test('getRequestRetries warns once per ignored or capped value', (t) => {
  // Values no other test uses: the last reported value is module state
  const warnings = captureWarnings(t);
  try {
    process.env.GITHUB_REQUEST_RETRIES = '7.0';
    assert.equal(getRequestRetries(), 2);
    assert.equal(getRequestRetries(), 2);
    assert.equal(warnings.length, 1, 'the same value is reported once');
    assert.match(warnings[0].message, /Ignoring GITHUB_REQUEST_RETRIES/);
    assert.equal(warnings[0].meta.value, '7.0');

    process.env.GITHUB_REQUEST_RETRIES = '4096';
    assert.equal(getRequestRetries(), MAX_REQUEST_RETRIES);
    assert.equal(warnings.length, 2);
    assert.match(warnings[1].message, /Capping GITHUB_REQUEST_RETRIES/);
    assert.equal(warnings[1].meta.value, '4096');
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestRetries does not warn for unset, blank or valid values', (t) => {
  const warnings = captureWarnings(t);
  try {
    delete process.env.GITHUB_REQUEST_RETRIES;
    getRequestRetries();
    for (const value of ['', '  ', '0', ' 5 ', String(MAX_REQUEST_RETRIES)]) {
      process.env.GITHUB_REQUEST_RETRIES = value;
      getRequestRetries();
    }
    assert.deepEqual(warnings, []);
  } finally {
    delete process.env.GITHUB_REQUEST_RETRIES;
  }
});

test('getRequestTimeoutMs caps GITHUB_REQUEST_TIMEOUT_MS at the timer limit', () => {
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '9999999999';
  try {
    assert.equal(getRequestTimeoutMs(), MAX_TIMER_MS);
    process.env.GITHUB_REQUEST_TIMEOUT_MS = '45000';
    assert.equal(getRequestTimeoutMs(), 45000);
    process.env.GITHUB_REQUEST_TIMEOUT_MS = '-1';
    assert.equal(getRequestTimeoutMs(), 30000);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
  }
});

test('getRequestTimeoutMs keeps the default unless GITHUB_REQUEST_TIMEOUT_MS is whole positive milliseconds', () => {
  try {
    // Number() would read these as deadlines of a few milliseconds (or less),
    // aborting every request before GitHub could answer
    for (const raw of ['0x10', '1.5', '0.5', '1e1', '+20', '30s', '', '   ', '0', '00']) {
      process.env.GITHUB_REQUEST_TIMEOUT_MS = raw;
      assert.equal(getRequestTimeoutMs(), DEFAULT_REQUEST_TIMEOUT_MS, `value ${JSON.stringify(raw)}`);
    }
    // Surrounding whitespace from a systemd Environment= or env-file line is ignored
    process.env.GITHUB_REQUEST_TIMEOUT_MS = ' 45000\n';
    assert.equal(getRequestTimeoutMs(), 45000);
    process.env.GITHUB_REQUEST_TIMEOUT_MS = '9'.repeat(400);
    assert.equal(getRequestTimeoutMs(), MAX_TIMER_MS);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
  }
});

test('getRequestTimeoutMs never returns a fractional delay for a fractional GITHUB_REQUEST_TIMEOUT_MS', () => {
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '1500.7';
  try {
    // Whole milliseconds only: a fractional value keeps the default rather than
    // reaching AbortSignal.timeout, which throws a RangeError for it
    assert.ok(Number.isInteger(getRequestTimeoutMs()));
    assert.equal(getRequestTimeoutMs(), DEFAULT_REQUEST_TIMEOUT_MS);
    process.env.GITHUB_REQUEST_TIMEOUT_MS = '0.5';
    assert.equal(getRequestTimeoutMs(), 30000);
  } finally {
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
  }
});

test('a fractional GITHUB_REQUEST_TIMEOUT_MS does not fail every request', async () => {
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '30000.5';
  const srv = await startServer([{ status: 200 }]);
  try {
    const { data } = await srv.octokit.request('GET /user');
    assert.equal(data.login, 'me');
  } finally {
    srv.close();
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
  }
});

test('a very long GITHUB_REQUEST_TIMEOUT_MS does not abort requests at once', async () => {
  process.env.GITHUB_REQUEST_TIMEOUT_MS = '9999999999';
  const srv = await startServer([{ status: 200 }]);
  try {
    const { data } = await srv.octokit.request('GET /user');
    assert.equal(data.login, 'me');
  } finally {
    srv.close();
    delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
  }
});

test('getRetryDelayMs caps the exponential backoff at the maximum retry delay', () => {
  const transient = { status: 502, response: { headers: {} } };
  assert.equal(getRetryDelayMs(transient, 'GET', 0), 1000);
  assert.equal(getRetryDelayMs(transient, 'GET', 5), 32000);
  assert.equal(getRetryDelayMs(transient, 'GET', 6), MAX_RETRY_DELAY_MS);
  assert.equal(getRetryDelayMs(transient, 'GET', 40), MAX_RETRY_DELAY_MS);
  assert.equal(getRetryDelayMs(transient, 'GET', 2000), MAX_RETRY_DELAY_MS);
  // A rate limit without headers waits the capped maximum instead of giving
  // up once the uncapped backoff passes it
  const limited = { status: 429, response: { headers: {} } };
  assert.equal(getRetryDelayMs(limited, 'POST', 10), MAX_RETRY_DELAY_MS);
  // Non-retryable failures stay non-retryable at any attempt
  assert.equal(getRetryDelayMs(transient, 'POST', 40), null);
});

// Records the User-Agent of each request and answers 200
async function startAgentServer() {
  const agents = [];
  const server = http.createServer((req, res) => {
    agents.push(req.headers['user-agent']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ login: 'me' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    agents,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections(); server.close(); }
  };
}

test('USER_AGENT names the tool at the package.json version', () => {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(USER_AGENT, `sure-daily-github/${version}`);
});

test('requests identify the tool and its version by default', async () => {
  const srv = await startAgentServer();
  try {
    await createOctokit({ baseUrl: srv.baseUrl }).request('GET /user');
    assert.ok(srv.agents[0].startsWith(`${USER_AGENT} `), srv.agents[0]);
  } finally {
    srv.close();
  }
});

test('a caller-supplied userAgent still overrides the default', async () => {
  const srv = await startAgentServer();
  try {
    await createOctokit({ baseUrl: srv.baseUrl, userAgent: 'custom/9' }).request('GET /user');
    assert.ok(srv.agents[0].startsWith('custom/9 '), srv.agents[0]);
    assert.ok(!srv.agents[0].includes('sure-daily-github/'), srv.agents[0]);
  } finally {
    srv.close();
  }
});

test('GitHubClient and the advanced issue handler send the versioned agent', async (t) => {
  // Answer every request locally so neither client reaches api.github.com
  const agents = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    agents.push(new Headers(init.headers).get('user-agent'));
    return new Response(JSON.stringify({ login: 'me' }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  await new GitHubClient('token').validate();
  const handler = new AdvancedIssueHandler('token');
  assert.equal((await handler.init()).success, true);

  assert.equal(agents.length, 2);
  for (const agent of agents) assert.ok(agent.startsWith(`${USER_AGENT} `), agent);
});
