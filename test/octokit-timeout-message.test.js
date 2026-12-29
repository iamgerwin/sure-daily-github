import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createOctokit, describeTimeout } from '../src/github/octokit.js';
import logger from '../src/utils/logger.js';

// A server that accepts connections and never answers, so every attempt
// runs into GITHUB_REQUEST_TIMEOUT_MS
async function startSilentServer() {
  const requests = [];
  const server = http.createServer((req) => { requests.push(req.method); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    requests,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => { server.closeAllConnections(); server.close(); }
  };
}

async function withTimeout(ms, fn) {
  const previous = process.env.GITHUB_REQUEST_TIMEOUT_MS;
  process.env.GITHUB_REQUEST_TIMEOUT_MS = String(ms);
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.GITHUB_REQUEST_TIMEOUT_MS;
    else process.env.GITHUB_REQUEST_TIMEOUT_MS = previous;
  }
}

test('a read that times out names the request, the limit and the setting', async () => {
  const srv = await startSilentServer();
  try {
    await withTimeout(100, async () => {
      const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { retries: 0 } });
      await assert.rejects(octokit.request('GET /user'), (error) => {
        assert.equal(error.message, 'GitHub request GET /user timed out after 100 ms (GITHUB_REQUEST_TIMEOUT_MS)');
        assert.equal(error.timedOut, true);
        // The status callers already branch on is unchanged
        assert.equal(error.status, 500);
        return true;
      });
    });
  } finally {
    srv.close();
  }
});

test('a write that times out warns that GitHub may still have applied it', async () => {
  const srv = await startSilentServer();
  try {
    await withTimeout(100, async () => {
      const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { retries: 2, baseDelayMs: 5 } });
      await assert.rejects(
        octokit.rest.issues.create({ owner: 'o', repo: 'r', title: 't' }),
        (error) => {
          assert.equal(
            error.message,
            'GitHub request POST /repos/{owner}/{repo}/issues timed out after 100 ms (GITHUB_REQUEST_TIMEOUT_MS); GitHub may still have applied it, check before retrying'
          );
          return true;
        }
      );
      // Still never retried, so a timed-out write is not repeated
      assert.equal(srv.requests.length, 1);
    });
  } finally {
    srv.close();
  }
});

test('a read retried after timeouts is reported as timed out once retries run out', async (t) => {
  const warnings = [];
  t.mock.method(logger, 'warn', (message, meta) => warnings.push({ message, meta }));
  const srv = await startSilentServer();
  try {
    await withTimeout(100, async () => {
      const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { retries: 1, baseDelayMs: 5 } });
      await assert.rejects(octokit.request('GET /user'), /GET \/user timed out after 100 ms/);
    });
    assert.equal(srv.requests.length, 2);
    const retry = warnings.find(w => w.message === 'GitHub request failed, retrying');
    assert.equal(retry.meta.timedOut, true);
  } finally {
    srv.close();
  }
});

test('a caller cancellation is not reported as a timeout', async () => {
  const srv = await startSilentServer();
  try {
    await withTimeout(5000, async () => {
      const octokit = createOctokit({ baseUrl: srv.baseUrl, retry: { retries: 0 } });
      const controller = new AbortController();
      const pending = octokit.request('GET /user', { request: { signal: controller.signal } });
      setTimeout(() => controller.abort(), 50);
      await assert.rejects(pending, (error) => {
        assert.doesNotMatch(error.message, /GITHUB_REQUEST_TIMEOUT_MS/);
        assert.notEqual(error.timedOut, true);
        return true;
      });
    });
  } finally {
    srv.close();
  }
});

test('describeTimeout treats GraphQL queries as reads and mutations as writes', () => {
  const query = describeTimeout(new Error('x'), { method: 'POST', url: '/graphql', query: 'query { viewer { login } }' }, 30000);
  assert.equal(query.message, 'GitHub request POST /graphql timed out after 30 s (GITHUB_REQUEST_TIMEOUT_MS)');
  const mutation = describeTimeout(new Error('x'), { method: 'POST', url: '/graphql', query: 'mutation { x }' }, 60000);
  assert.match(mutation.message, /timed out after 1 minute .*may still have applied it/);
});
