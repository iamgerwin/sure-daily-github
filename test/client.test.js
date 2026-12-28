import test from 'node:test';
import assert from 'node:assert/strict';

const { default: GitHubClient, normalizeRepoPath, writeErrorMessage } = await import('../src/github/client.js');

function stubClient({ getContent, put } = {}) {
  const client = new GitHubClient('ghp_test');
  const calls = { getContent: [], put: [] };
  client.octokit = {
    rest: {
      repos: {
        getContent: async (params) => {
          calls.getContent.push(params);
          if (getContent) return getContent(params);
          const error = new Error('Not Found');
          error.status = 404;
          throw error;
        },
        createOrUpdateFileContents: async (params) => {
          calls.put.push(params);
          if (put) return put(params);
          return { data: { commit: { sha: 'abc123' } } };
        }
      }
    }
  };
  return { client, calls };
}

test('listLabeledPullRequests filters open issues by label and keeps only pull requests', async () => {
  const client = new GitHubClient('ghp_test');
  const calls = [];
  const listForRepo = () => {};
  client.octokit = {
    rest: { issues: { listForRepo } },
    paginate: async (method, params) => {
      calls.push({ method, params });
      return [
        { number: 1, title: 'plain issue' },
        { number: 2, title: 'a PR', pull_request: { url: 'x' } }
      ];
    }
  };

  const result = await client.listLabeledPullRequests('me', 'demo', 'babysit');
  assert.equal(result.success, true);
  assert.deepEqual(result.data.map(i => i.number), [2]);
  assert.equal(calls[0].method, listForRepo);
  assert.deepEqual(calls[0].params, { owner: 'me', repo: 'demo', state: 'open', labels: 'babysit', per_page: 100 });
});

test('replyToReviewComment posts a thread reply and reports API errors without throwing', async () => {
  const client = new GitHubClient('ghp_test');
  const calls = [];
  client.octokit = {
    rest: {
      pulls: {
        createReplyForReviewComment: async (params) => {
          calls.push(params);
          if (params.comment_id === 404) {
            const error = new Error('Not Found');
            error.status = 404;
            throw error;
          }
          return { data: { id: 77 } };
        }
      }
    }
  };

  const ok = await client.replyToReviewComment('me', 'demo', 7, 11, 'Fixed');
  assert.deepEqual(ok, { success: true, data: { id: 77 } });
  assert.deepEqual(calls[0], { owner: 'me', repo: 'demo', pull_number: 7, comment_id: 11, body: 'Fixed' });

  const failed = await client.replyToReviewComment('me', 'demo', 7, 404, 'Fixed');
  assert.equal(failed.success, false);
  assert.equal(failed.status, 404);
  assert.match(failed.error, /Not Found/);
});

test('normalizeRepoPath collapses leading, trailing, and doubled slashes', () => {
  assert.equal(normalizeRepoPath('daily-updates/2026-10-15-1.md'), 'daily-updates/2026-10-15-1.md');
  assert.equal(normalizeRepoPath('daily-updates//2026-10-15-1.md'), 'daily-updates/2026-10-15-1.md');
  assert.equal(normalizeRepoPath('/daily-updates/2026-10-15-1.md'), 'daily-updates/2026-10-15-1.md');
  assert.equal(normalizeRepoPath('notes/daily///x.md'), 'notes/daily/x.md');
});

test('normalizeRepoPath rejects empty and relative-segment paths', () => {
  assert.throws(() => normalizeRepoPath(''), /Invalid repository file path/);
  assert.throws(() => normalizeRepoPath('//'), /Invalid repository file path/);
  assert.throws(() => normalizeRepoPath(undefined), /Invalid repository file path/);
  assert.throws(() => normalizeRepoPath('../secrets/x.md'), /must not contain/);
  assert.throws(() => normalizeRepoPath('./daily/x.md'), /must not contain/);
});

test('createOrUpdateFile sends a normalized path when the base path has a trailing slash', async () => {
  const { client, calls } = stubClient();
  const result = await client.createOrUpdateFile('me', 'demo', 'daily-updates//2026-10-15-1.md', 'hi', 'docs: update', 'main');

  assert.equal(result.success, true);
  assert.equal(calls.getContent[0].path, 'daily-updates/2026-10-15-1.md');
  assert.equal(calls.put[0].path, 'daily-updates/2026-10-15-1.md');
  assert.equal(calls.put[0].sha, undefined);
});

test('createOrUpdateFile passes the existing sha for updates', async () => {
  const { client, calls } = stubClient({ getContent: async () => ({ data: { sha: 'old' } }) });
  const result = await client.createOrUpdateFile('me', 'demo', '/notes/today.md', 'hi', 'docs: update');

  assert.equal(result.success, true);
  assert.equal(calls.put[0].path, 'notes/today.md');
  assert.equal(calls.put[0].sha, 'old');
});

for (const { status, message, exists, reported = message } of [
  {
    status: 403,
    message: 'Resource not accessible by integration',
    exists: false,
    reported: 'Resource not accessible by integration (the token needs Contents: Read and write on this repository)'
  },
  { status: 409, message: 'File SHA does not match', exists: true },
  { status: 422, message: 'Validation Failed', exists: true }
]) {
  test(`createOrUpdateFile reports a ${status} write failure and refreshes the lookup on recovery`, async () => {
    let lookups = 0;
    const { client, calls } = stubClient({
      getContent: async () => {
        lookups++;
        if (!exists) {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        }
        return { data: { type: 'file', sha: lookups === 1 ? 'old-sha' : 'fresh-sha' } };
      }
    });
    const committed = { commit: { sha: 'new-commit' }, content: { sha: 'new-file-sha' } };
    client.octokit.rest.repos.createOrUpdateFileContents = async (params) => {
      calls.put.push(params);
      if (calls.put.length === 1) {
        throw Object.assign(new Error(message), { status });
      }
      return { data: committed };
    };

    const write = () => client.createOrUpdateFile(
      'me', 'demo', '/notes//today.md', 'Daily update ✓\n', 'docs: daily update', 'updates'
    );
    assert.deepEqual(await write(), { success: false, error: reported });
    assert.equal(calls.getContent.length, 1);
    assert.equal(calls.put.length, 1, 'a rejected write is not retried inside the client');

    assert.deepEqual(await write(), { success: true, data: committed });
    assert.equal(lookups, 2, 'the next call must read the current file instead of reusing its SHA');
    assert.deepEqual(calls.getContent, [
      { owner: 'me', repo: 'demo', path: 'notes/today.md', ref: 'updates' },
      { owner: 'me', repo: 'demo', path: 'notes/today.md', ref: 'updates' }
    ]);
    const expected = {
      owner: 'me', repo: 'demo', path: 'notes/today.md',
      message: 'docs: daily update',
      content: Buffer.from('Daily update ✓\n').toString('base64'),
      branch: 'updates'
    };
    assert.deepEqual(calls.put, [
      { ...expected, ...(exists ? { sha: 'old-sha' } : {}) },
      { ...expected, ...(exists ? { sha: 'fresh-sha' } : {}) }
    ]);
  });
}

test('createOrUpdateFile fails without calling the API for an invalid path', async () => {
  const { client, calls } = stubClient();
  const result = await client.createOrUpdateFile('me', 'demo', '../escape.md', 'hi', 'docs: update');

  assert.equal(result.success, false);
  assert.match(result.error, /must not contain/);
  assert.equal(calls.getContent.length, 0);
  assert.equal(calls.put.length, 0);
});

test('createOrUpdateFile does not write when the existence lookup fails with a non-404 error', async () => {
  const { client, calls } = stubClient({
    getContent: async () => {
      const error = new Error('Resource not accessible by integration');
      error.status = 403;
      throw error;
    }
  });
  const result = await client.createOrUpdateFile('me', 'demo', 'daily-updates/x.md', 'hi', 'docs: update', 'main');

  assert.equal(result.success, false);
  assert.match(result.error, /Could not check whether daily-updates\/x\.md exists: Resource not accessible by integration/);
  assert.equal(calls.getContent.length, 1);
  assert.equal(calls.put.length, 0);
});

test('createOrUpdateFile refuses to write over an existing directory', async () => {
  const { client, calls } = stubClient({
    getContent: async () => ({ data: [{ type: 'file', name: 'a.md', sha: 'x' }] })
  });
  const result = await client.createOrUpdateFile('me', 'demo', 'daily-updates/', 'hi', 'docs: update', 'main');

  assert.equal(result.success, false);
  assert.match(result.error, /Cannot write daily-updates: it is an existing directory, not a file/);
  assert.equal(calls.put.length, 0);
});

test('createOrUpdateFile refuses to write over a symlink or submodule', async () => {
  for (const type of ['symlink', 'submodule']) {
    const { client, calls } = stubClient({ getContent: async () => ({ data: { type, sha: 'x' } }) });
    const result = await client.createOrUpdateFile('me', 'demo', 'notes/link', 'hi', 'docs: update');

    assert.equal(result.success, false);
    assert.match(result.error, new RegExp(`it is an existing ${type}, not a file`));
    assert.equal(calls.put.length, 0);
  }
});

test('createOrUpdateFile updates an existing file reported with type file', async () => {
  const { client, calls } = stubClient({ getContent: async () => ({ data: { type: 'file', sha: 'old' } }) });
  const result = await client.createOrUpdateFile('me', 'demo', 'notes/today.md', 'hi', 'docs: update');

  assert.equal(result.success, true);
  assert.equal(calls.put[0].sha, 'old');
});

test('getFile normalizes the path and reports 404 as notFound', async () => {
  const { client, calls } = stubClient();
  const result = await client.getFile('me', 'demo', 'daily-updates//x.md');

  assert.deepEqual(result, { success: false, notFound: true });
  assert.equal(calls.getContent[0].path, 'daily-updates/x.md');
});

test('createOrUpdateFile omits branch and ref when none is configured', async () => {
  const { client, calls } = stubClient();
  const result = await client.createOrUpdateFile('me', 'demo', 'daily-updates/x.md', 'hi', 'docs: update', null);

  assert.equal(result.success, true);
  assert.equal('ref' in calls.getContent[0], false);
  assert.equal('branch' in calls.put[0], false);
});

test('createOrUpdateFile targets the configured branch for both lookup and write', async () => {
  const { client, calls } = stubClient();
  await client.createOrUpdateFile('me', 'demo', 'daily-updates/x.md', 'hi', 'docs: update', 'master');

  assert.equal(calls.getContent[0].ref, 'master');
  assert.equal(calls.put[0].branch, 'master');
});

for (const existing of [false, true]) {
  test(`createOrUpdateFile preserves UTF-8 content and metadata when ${existing ? 'updating' : 'creating'} a file`, async () => {
    const { client, calls } = stubClient(existing
      ? { getContent: async () => ({ data: { type: 'file', sha: 'previous-sha' } }) }
      : {});
    const content = '# Daily update\nCafé — 東京 🚀\n\nEmbedded \0 byte\n';
    const message = 'docs: record today’s progress 🚀';

    const result = await client.createOrUpdateFile('me', 'demo', 'notes/today.md', content, message, 'updates');

    assert.deepEqual(result, { success: true, data: { commit: { sha: 'abc123' } } });
    assert.deepEqual(calls.getContent, [{ owner: 'me', repo: 'demo', path: 'notes/today.md', ref: 'updates' }]);
    assert.deepEqual(calls.put, [{
      owner: 'me', repo: 'demo', path: 'notes/today.md', message,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: 'updates',
      ...(existing ? { sha: 'previous-sha' } : {})
    }]);
    assert.equal(Buffer.from(calls.put[0].content, 'base64').toString('utf8'), content);
  });
}

test('createOrUpdateFile sends empty content when clearing an existing file', async () => {
  const { client, calls } = stubClient({
    getContent: async () => ({ data: { type: 'file', sha: 'previous-sha' } })
  });

  const result = await client.createOrUpdateFile('me', 'demo', 'notes/today.md', '', 'docs: clear notes');

  assert.equal(result.success, true);
  assert.equal(calls.put.length, 1);
  assert.equal(calls.put[0].content, '');
  assert.equal(calls.put[0].sha, 'previous-sha');
});

test('createOrUpdateFile reports rejected writes without a fallback create', async (t) => {
  for (const [status, message, reported = message] of [
    [403, 'Resource not accessible by integration',
      'Resource not accessible by integration (the token needs Contents: Read and write on this repository)'],
    [409, 'File SHA does not match'],
    [422, 'Validation Failed']
  ]) {
    await t.test(`HTTP ${status}`, async () => {
      const { client, calls } = stubClient({
        getContent: async () => ({ data: { type: 'file', sha: 'previous-sha' } }),
        put: async () => { throw apiError(message, status); }
      });

      const result = await client.createOrUpdateFile('me', 'demo', 'notes/today.md', 'new content', 'docs: update');

      assert.deepEqual(result, { success: false, error: reported });
      assert.equal(calls.getContent.length, 1);
      assert.equal(calls.put.length, 1);
      assert.equal(calls.put[0].sha, 'previous-sha');
    });
  }
});

test('createOrUpdateFile reads a fresh SHA on the next call after a failed write', async () => {
  let version = 0;
  const { client, calls } = stubClient({
    getContent: async () => ({ data: { type: 'file', sha: `version-${++version}` } }),
    put: async () => {
      if (version === 1) throw apiError('File SHA does not match', 409);
      return { data: { commit: { sha: 'recovered' } } };
    }
  });

  const failed = await client.createOrUpdateFile('me', 'demo', 'notes/today.md', 'first', 'docs: update');
  const recovered = await client.createOrUpdateFile('me', 'demo', 'notes/today.md', 'second', 'docs: update');

  assert.deepEqual(failed, { success: false, error: 'File SHA does not match' });
  assert.deepEqual(recovered, { success: true, data: { commit: { sha: 'recovered' } } });
  assert.equal(calls.getContent.length, 2);
  assert.deepEqual(calls.put.map(params => params.sha), ['version-1', 'version-2']);
  assert.equal(Buffer.from(calls.put[1].content, 'base64').toString('utf8'), 'second');
});

test('listOpenPullRequests follows GraphQL pagination', async () => {
  const client = new GitHubClient('ghp_test');
  const calls = [];
  const pages = [
    { nodes: [{ number: 1, mergeable: 'CONFLICTING' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
    { nodes: [{ number: 2, mergeable: 'MERGEABLE' }], pageInfo: { hasNextPage: false, endCursor: 'c2' } }
  ];
  client.octokit = {
    graphql: async (query, variables) => {
      calls.push(variables);
      return { repository: { pullRequests: pages[calls.length - 1] } };
    }
  };

  const result = await client.listOpenPullRequests('me', 'demo');

  assert.equal(result.success, true);
  assert.deepEqual(result.data.map(pr => pr.number), [1, 2]);
  assert.deepEqual(calls, [
    { owner: 'me', repo: 'demo', cursor: null },
    { owner: 'me', repo: 'demo', cursor: 'c1' }
  ]);
});

test('listOpenPullRequests reports API failures', async () => {
  const client = new GitHubClient('ghp_test');
  client.octokit = { graphql: async () => { throw new Error('Could not resolve to a Repository'); } };

  const result = await client.listOpenPullRequests('me', 'missing');

  assert.deepEqual(result, { success: false, error: 'Could not resolve to a Repository' });
});

test('listOpenPullRequests discards partial results on a later-page failure and starts the next scan fresh', async () => {
  const client = new GitHubClient('ghp_test');
  const calls = [];
  let failSecondPage = true;
  client.octokit = {
    graphql: async (query, variables) => {
      calls.push(variables);
      if (variables.cursor === 'c1' && failSecondPage) {
        throw apiError('Service Unavailable', 503);
      }
      const page = variables.cursor === null
        ? { nodes: [{ number: 1 }], pageInfo: { hasNextPage: true, endCursor: 'c1' } }
        : { nodes: [{ number: 2 }], pageInfo: { hasNextPage: false, endCursor: 'c2' } };
      return { repository: { pullRequests: page } };
    }
  };

  const failed = await client.listOpenPullRequests('me', 'demo');

  // A partial listing must not look like a successful, complete scan.
  assert.deepEqual(failed, { success: false, error: 'Service Unavailable' });
  assert.deepEqual(calls, [
    { owner: 'me', repo: 'demo', cursor: null },
    { owner: 'me', repo: 'demo', cursor: 'c1' }
  ]);

  failSecondPage = false;
  const recovered = await client.listOpenPullRequests('me', 'demo');

  // Neither the failed cursor nor the first scan's nodes survive a new call.
  assert.deepEqual(recovered, { success: true, data: [{ number: 1 }, { number: 2 }] });
  assert.deepEqual(calls.slice(2), [
    { owner: 'me', repo: 'demo', cursor: null },
    { owner: 'me', repo: 'demo', cursor: 'c1' }
  ]);
});

test('listOpenPullRequests completes an empty terminal page without checking the next-page budget', async () => {
  const client = new GitHubClient('ghp_test');
  const calls = [];
  let budgetChecks = 0;
  client.octokit = {
    graphql: async (query, variables) => {
      calls.push(variables);
      return {
        repository: {
          pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }
        }
      };
    }
  };

  const result = await client.listOpenPullRequests('me', 'empty', {
    shouldContinue: () => { budgetChecks++; return false; }
  });

  assert.deepEqual(result, { success: true, data: [] });
  assert.deepEqual(calls, [{ owner: 'me', repo: 'empty', cursor: null }]);
  assert.equal(budgetChecks, 0);
});

test('listOpenPullRequests stops before the next page when shouldContinue is false', async () => {
  const client = new GitHubClient('ghp_test');
  let pages = 0;
  client.octokit = {
    graphql: async () => {
      pages++;
      return { repository: { pullRequests: { nodes: [{ number: pages }], pageInfo: { hasNextPage: true, endCursor: `c${pages}` } } } };
    }
  };

  const result = await client.listOpenPullRequests('me', 'demo', { shouldContinue: () => pages < 2 });

  assert.equal(pages, 2);
  assert.deepEqual(result, {
    success: true, data: [{ number: 1 }, { number: 2 }], timedOut: true, error: 'scan budget exhausted'
  });
});

test('listOpenPullRequests keeps the first page when the budget expires before page 2', async () => {
  const client = new GitHubClient('ghp_test');
  let pages = 0;
  client.octokit = {
    graphql: async () => {
      pages++;
      return { repository: { pullRequests: { nodes: [{ number: pages }], pageInfo: { hasNextPage: true, endCursor: `c${pages}` } } } };
    }
  };

  const result = await client.listOpenPullRequests('me', 'demo', { shouldContinue: () => false });

  assert.equal(pages, 1);
  assert.equal(result.success, true);
  assert.equal(result.timedOut, true);
  assert.deepEqual(result.data, [{ number: 1 }]);
});

test('authFailureMessage names the reason validate() reported', async () => {
  const { authFailureMessage } = await import('../src/github/client.js');
  assert.equal(authFailureMessage({ success: false, error: 'Bad credentials' }), 'GitHub authentication failed: Bad credentials');
  assert.equal(authFailureMessage({ success: false }), 'GitHub authentication failed: unknown error');
  assert.equal(authFailureMessage(undefined), 'GitHub authentication failed: unknown error');
});

test('validate() reports the API error that authFailureMessage passes on', async () => {
  const client = new GitHubClient('ghp_test');
  client.octokit = { rest: { users: { getAuthenticated: async () => { throw Object.assign(new Error('Bad credentials'), { status: 401 }); } } } };
  const result = await client.validate();
  assert.equal(result.success, false);
  assert.equal(result.error, 'Bad credentials');
});

test('validate() checks the current identity on every call rather than caching a successful response', async () => {
  const client = new GitHubClient('ghp_test');
  const identities = [
    { login: 'first-user', id: 42, name: 'Ignored profile field' },
    { login: 'second-user', id: 77, name: 'Another profile' }
  ];
  let calls = 0;
  client.octokit = {
    rest: {
      users: {
        getAuthenticated: async () => ({ data: identities[calls++] })
      }
    }
  };

  assert.equal(client.authenticated, false);
  assert.deepEqual(await client.validate(), { success: true, user: 'first-user', id: 42 });
  assert.equal(client.authenticated, true);
  assert.deepEqual(await client.validate(), { success: true, user: 'second-user', id: 77 });
  assert.equal(calls, 2);
});

for (const [message, status] of [
  ['Bad credentials', 401],
  ['API rate limit exceeded', 403],
  ['connect ETIMEDOUT', undefined]
]) {
  test(`validate() reports ${message} and recovers without replacing the client`, async () => {
    const client = new GitHubClient('ghp_test');
    let calls = 0;
    client.octokit = {
      rest: {
        users: {
          getAuthenticated: async () => {
            calls++;
            if (calls === 1 || calls === 3) {
              throw Object.assign(new Error(message), { status });
            }
            return { data: { login: 'octo', id: 42 } };
          }
        }
      }
    };

    assert.deepEqual(await client.validate(), { success: false, error: message });
    assert.equal(client.authenticated, false);
    assert.deepEqual(await client.validate(), { success: true, user: 'octo', id: 42 });
    assert.equal(client.authenticated, true);
    // A previous success must not hide a later authentication or transport error.
    assert.deepEqual(await client.validate(), { success: false, error: message });
    assert.deepEqual(await client.validate(), { success: true, user: 'octo', id: 42 });
    assert.equal(calls, 4);
  });
}

function apiError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Babysit reads and writes go through these wrappers; the babysitter tests stub
// the whole client, so the GitHub parameters they send are only checked here
function stubBabysitClient({ fail = null } = {}) {
  const client = new GitHubClient('ghp_test');
  const calls = [];
  const endpoint = (name, data) => async (params) => {
    calls.push({ name, params });
    if (fail?.[name]) throw fail[name];
    return { data };
  };
  const rest = {
    users: { getAuthenticated: endpoint('getAuthenticated', { login: 'octo', id: 42, name: 'ignored' }) },
    pulls: {
      get: endpoint('pulls.get', { number: 7, head: { sha: 'abc' } }),
      listReviewComments: endpoint('pulls.listReviewComments', []),
      listReviews: endpoint('pulls.listReviews', [])
    },
    issues: {
      listComments: endpoint('issues.listComments', []),
      createComment: endpoint('issues.createComment', { id: 99 })
    }
  };
  const names = new Map([
    [rest.pulls.listReviewComments, 'pulls.listReviewComments'],
    [rest.pulls.listReviews, 'pulls.listReviews'],
    [rest.issues.listComments, 'issues.listComments']
  ]);
  client.octokit = {
    rest,
    paginate: async (method, params) => {
      const name = names.get(method);
      calls.push({ name: `paginate:${name}`, params });
      if (fail?.[name]) throw fail[name];
      return [{ id: 1, via: name }];
    }
  };
  return { client, calls };
}

test('getAuthenticatedUser returns only the login and id', async () => {
  const { client } = stubBabysitClient();
  assert.deepEqual(await client.getAuthenticatedUser(), { success: true, data: { login: 'octo', id: 42 } });
});

test('getAuthenticatedUser reports an auth failure with its status instead of throwing', async () => {
  const { client } = stubBabysitClient({ fail: { getAuthenticated: apiError('Bad credentials', 401) } });
  const result = await client.getAuthenticatedUser();
  assert.equal(result.success, false);
  assert.equal(result.status, 401);
  assert.match(result.error, /Bad credentials/);
});

test('getPullRequest requests the pull by pull_number and returns its data', async () => {
  const { client, calls } = stubBabysitClient();
  const result = await client.getPullRequest('me', 'demo', 7);
  assert.deepEqual(result, { success: true, data: { number: 7, head: { sha: 'abc' } } });
  assert.deepEqual(calls, [{ name: 'pulls.get', params: { owner: 'me', repo: 'demo', pull_number: 7 } }]);
});

// babysitter.lookupHead treats status 404 as a deleted pull request and any
// other failure as transient, so the status must survive the wrapper
test('getPullRequest keeps the HTTP status of a failed lookup', async () => {
  const gone = stubBabysitClient({ fail: { 'pulls.get': apiError('Not Found', 404) } });
  const missing = await gone.client.getPullRequest('me', 'demo', 7);
  assert.equal(missing.success, false);
  assert.equal(missing.status, 404);

  const flaky = stubBabysitClient({ fail: { 'pulls.get': apiError('fetch failed') } });
  const transient = await flaky.client.getPullRequest('me', 'demo', 7);
  assert.equal(transient.success, false);
  assert.equal(transient.status, undefined);
  assert.match(transient.error, /fetch failed/);
});

test('listing review comments, reviews and issue comments paginates every page of the pull request', async () => {
  const { client, calls } = stubBabysitClient();
  const results = [
    await client.listReviewComments('me', 'demo', 7),
    await client.listReviews('me', 'demo', 7),
    await client.listIssueComments('me', 'demo', 7)
  ];

  assert.deepEqual(results.map(r => r.data[0].via), ['pulls.listReviewComments', 'pulls.listReviews', 'issues.listComments']);
  assert.ok(results.every(r => r.success));
  assert.deepEqual(calls, [
    { name: 'paginate:pulls.listReviewComments', params: { owner: 'me', repo: 'demo', pull_number: 7, per_page: 100 } },
    { name: 'paginate:pulls.listReviews', params: { owner: 'me', repo: 'demo', pull_number: 7, per_page: 100 } },
    // Conversation comments live on the issue API, keyed by issue_number
    { name: 'paginate:issues.listComments', params: { owner: 'me', repo: 'demo', issue_number: 7, per_page: 100 } }
  ]);
});

test('a failed comment listing is reported with its status instead of throwing', async () => {
  const { client } = stubBabysitClient({ fail: { 'pulls.listReviews': apiError('Server Error', 502) } });
  const result = await client.listReviews('me', 'demo', 7);
  assert.equal(result.success, false);
  assert.equal(result.status, 502);
  assert.match(result.error, /Server Error/);
});

test('createIssueComment posts to the pull request conversation by issue_number', async () => {
  const { client, calls } = stubBabysitClient();
  const result = await client.createIssueComment('me', 'demo', 7, 'Summary');
  assert.deepEqual(result, { success: true, data: { id: 99 } });
  assert.deepEqual(calls, [{ name: 'issues.createComment', params: { owner: 'me', repo: 'demo', issue_number: 7, body: 'Summary' } }]);

  const failing = stubBabysitClient({ fail: { 'issues.createComment': apiError('Forbidden', 403) } });
  const failed = await failing.client.createIssueComment('me', 'demo', 7, 'Summary');
  assert.equal(failed.success, false);
  assert.equal(failed.status, 403);
});

// An uncalled wrapper drifts from the rest of the client unnoticed: the removed
// getDefaultBranch silently answered "main" when the repository lookup failed,
// although commits rely on the contents API resolving the real default branch
test('every GitHubClient method is called somewhere in src/', async () => {
  const fs = await import('fs');
  const path = await import('path');
  const { fileURLToPath } = await import('url');
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const listFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
  const source = listFiles(srcDir).map(file => fs.readFileSync(file, 'utf8')).join('\n');

  const methods = Object.getOwnPropertyNames(GitHubClient.prototype).filter(name => name !== 'constructor');
  assert.ok(methods.length > 0);
  const uncalled = methods.filter(name => !new RegExp(`\\.${name}\\(`).test(source));
  assert.deepEqual(uncalled, []);
});

// GitHub hides a repository the token cannot see behind a bare 404, which the
// run summary would print as "owner/repo: Not Found - <docs url>"
const DOCS = 'https://docs.github.com/rest/repos/contents#create-or-update-file-contents';

test('writeErrorMessage says a write 404 may be a repository the token cannot access', () => {
  const error = Object.assign(new Error(`Not Found - ${DOCS}`), { status: 404 });
  assert.equal(
    writeErrorMessage(error, 'Issues: Read and write'),
    `Not Found - ${DOCS} (the repository does not exist or the token cannot access it; a fine-grained token must include this repository with Issues: Read and write)`
  );
  assert.match(writeErrorMessage(error, 'Contents: Read and write', 'the repository or branch'), /\(the repository or branch does not exist/);
});

test('writeErrorMessage names the permission a 403 "Resource not accessible" lacks', () => {
  for (const message of ['Resource not accessible by personal access token', 'Resource not accessible by integration']) {
    const error = Object.assign(new Error(message), { status: 403 });
    assert.equal(writeErrorMessage(error, 'Issues: Read and write'), `${message} (the token needs Issues: Read and write on this repository)`);
  }
});

test('writeErrorMessage leaves every other error as GitHub worded it', () => {
  const cases = [
    // A missing branch names itself; a rate limit or secondary limit is not a scope problem
    Object.assign(new Error('Branch nope not found'), { status: 404 }),
    Object.assign(new Error('API rate limit exceeded for user ID 1.'), { status: 403 }),
    Object.assign(new Error('You have exceeded a secondary rate limit'), { status: 403 }),
    Object.assign(new Error('Validation Failed'), { status: 422 }),
    // No status: thrown before or without a GitHub response
    new Error('Not Found'),
    new Error('Repository file path must not contain "." or ".." segments: "../x"')
  ];
  for (const error of cases) assert.equal(writeErrorMessage(error, 'Issues: Read and write'), error.message);
  assert.equal(writeErrorMessage('plain text', 'Issues: Read and write'), 'plain text');
});

test('createOrUpdateFile explains a 404 write to a repository the token cannot see', async () => {
  // The lookup 404s as well, which reads as "create", so the write is what fails
  const { client, calls } = stubClient({
    put: async () => { throw Object.assign(new Error(`Not Found - ${DOCS}`), { status: 404 }); }
  });

  const result = await client.createOrUpdateFile('me', 'private-repo', 'updates/today.md', 'x', 'docs: daily update');

  assert.equal(calls.put.length, 1);
  assert.equal(result.success, false);
  assert.equal(
    result.error,
    `Not Found - ${DOCS} (the repository or branch does not exist or the token cannot access it; a fine-grained token must include this repository with Contents: Read and write)`
  );
});
