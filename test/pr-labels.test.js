import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PrMaintGitHub, LABEL_DEFINITIONS, MAX_THREAD_PAGES, THREAD_FIELDS, DASHBOARD_TITLE, rollupState, mergePolicyState, contextsState, contextsUnread, MAX_EXTRA_CONTEXT_PAGES, reviewThreadCount, unreadCount,
  canonicalLabel, normalizePullRequest, commentIssueNumber
} from '../src/github/pr-labels.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide, fingerprint } from '../src/core/pr-maint.js';
import { ActionExecutor } from '../src/core/executor.js';
import logger from '../src/utils/logger.js';
import { MARKERS, MERGE_POLICY_CONTEXT, PAUSED, NEEDS_HUMAN } from '../src/core/policy.js';

const OWNER = 'iamgerwin';

// Records every call; `responses` overrides individual methods
function stubOctokit(responses = {}) {
  const calls = [];
  const method = (name, fallback) => async (params) => {
    calls.push({ name, params });
    return (responses[name] || fallback)(params);
  };
  const octokit = {
    paginate: async (fn, params) => (await fn(params)).data,
    graphql: async (query, variables) => {
      calls.push({ name: 'graphql', query, params: variables });
      return (responses.graphql || (() => ({})))(variables);
    },
    rest: {
      users: { getAuthenticated: method('getAuthenticated', () => ({ data: { login: OWNER } })) },
      issues: {
        listLabelsForRepo: method('listLabelsForRepo', () => ({ data: [] })),
        createLabel: method('createLabel', () => ({ data: {} })),
        updateLabel: method('updateLabel', () => ({ data: {} })),
        addLabels: method('addLabels', () => ({ data: [] })),
        removeLabel: method('removeLabel', () => ({ data: [] })),
        listComments: method('listComments', () => ({ data: [] })),
        getComment: method('getComment', () => { throw Object.assign(new Error('Not Found'), { status: 404 }); }),
        createComment: method('createComment', (p) => ({ data: { id: 5, ...p } })),
        updateComment: method('updateComment', () => ({ data: {} })),
        get: method('get', () => { throw Object.assign(new Error('Not Found'), { status: 404 }); }),
        listForRepo: method('listForRepo', () => ({ data: [] })),
        create: method('create', (p) => ({ data: { number: 77, node_id: 'I_77', ...p } })),
        update: method('update', () => ({ data: {} }))
      },
      repos: { createCommitStatus: method('createCommitStatus', () => ({ data: {} })) }
    }
  };
  return { octokit, calls };
}

async function client(responses) {
  const stub = stubOctokit(responses);
  const github = new PrMaintGitHub(stub.octokit);
  await github.whoami();
  stub.calls.length = 0;
  return { github, calls: stub.calls };
}

const names = (calls) => calls.map(c => c.name);

test('ensureLabels creates missing labels, repairs drifted managed ones, and leaves human labels alone', async () => {
  const existing = [
    { name: 'sdg:conflict', color: 'ffffff', description: 'old' },
    { name: 'babysit', color: 'abcdef', description: 'my own colour' },
    ...LABEL_DEFINITIONS.filter(l => !['sdg:conflict', 'babysit'].includes(l.name))
  ];
  const { github, calls } = await client({ listLabelsForRepo: () => ({ data: existing }) });
  const { written } = await github.ensureLabels(OWNER, 'demo');
  assert.equal(written, 1);
  assert.deepEqual(calls.filter(c => c.name !== 'listLabelsForRepo').map(c => [c.name, c.params.name]), [['updateLabel', 'sdg:conflict']]);
});

test('ensureLabels creates all eight labels on an empty repository, then is a no-op', async () => {
  const created = [];
  const { github, calls } = await client({
    listLabelsForRepo: () => ({ data: created }),
    createLabel: (p) => { created.push(p); return { data: {} }; }
  });
  assert.equal((await github.ensureLabels(OWNER, 'demo')).written, 8);
  assert.deepEqual(created.map(l => l.name), [
    'sdg:conflict', 'sdg:fixing', 'sdg:waiting', 'sdg:ready', 'conflict-resolved', 'needs-human', 'babysit', PAUSED
  ]);
  assert.ok(created.every(l => /^[0-9a-f]{6}$/.test(l.color) && l.description.length <= 100));
  calls.length = 0;
  assert.equal((await github.ensureLabels(OWNER, 'demo')).written, 0);
  assert.deepEqual(names(calls), ['listLabelsForRepo']);
});

test('ensureLabels stops at the first write its admission refuses and reports it incomplete', async () => {
  const { github, calls } = await client();
  const admitted = [];
  const result = await github.ensureLabels(OWNER, 'demo', {
    write: async (what, fn) => {
      if (admitted.length === 2) return false;
      admitted.push(what);
      await fn();
      return true;
    }
  });
  assert.deepEqual(result, { written: 2, complete: false });
  assert.deepEqual(admitted, ['create label sdg:conflict', 'create label sdg:fixing']);
  assert.equal(calls.filter(c => c.name === 'createLabel').length, 2);
});

test('ensureLabels resumes after a partial create failure without recreating completed labels', async () => {
  const existing = [];
  const failure = Object.assign(new Error('Service unavailable'), { status: 503 });
  let fail = true;
  const { github, calls } = await client({
    listLabelsForRepo: () => ({ data: existing }),
    createLabel: (params) => {
      if (fail && params.name === LABEL_DEFINITIONS[2].name) throw failure;
      existing.push({ ...params });
      return { data: {} };
    }
  });

  await assert.rejects(github.ensureLabels(OWNER, 'demo'), error => error === failure);
  assert.deepEqual(existing.map(label => label.name), LABEL_DEFINITIONS.slice(0, 2).map(label => label.name));
  assert.deepEqual(names(calls), ['listLabelsForRepo', 'createLabel', 'createLabel', 'createLabel']);

  fail = false;
  calls.length = 0;
  assert.deepEqual(await github.ensureLabels(OWNER, 'demo'), { written: 6, complete: true });
  assert.deepEqual(calls.filter(call => call.name === 'createLabel').map(call => call.params.name),
    LABEL_DEFINITIONS.slice(2).map(label => label.name));
  assert.deepEqual(existing.map(label => label.name), LABEL_DEFINITIONS.map(label => label.name));

  calls.length = 0;
  assert.deepEqual(await github.ensureLabels(OWNER, 'demo'), { written: 0, complete: true });
  assert.deepEqual(names(calls), ['listLabelsForRepo']);
});

test('ensureLabels resumes drift repairs after failure and leaves human-owned labels unchanged', async () => {
  const existing = LABEL_DEFINITIONS.map(label => ({
    name: label.name.toUpperCase(), color: 'ffffff', description: 'custom description'
  }));
  const humanLabels = existing.slice(-2).map(label => ({ ...label }));
  const failure = Object.assign(new Error('Forbidden'), { status: 403 });
  let fail = true;
  const { github, calls } = await client({
    listLabelsForRepo: () => ({ data: existing }),
    updateLabel: (params) => {
      if (fail && params.name === existing[1].name) throw failure;
      Object.assign(existing.find(label => label.name === params.name), params);
      return { data: {} };
    }
  });

  await assert.rejects(github.ensureLabels(OWNER, 'demo'), error => error === failure);
  assert.deepEqual(calls.filter(call => call.name === 'updateLabel').map(call => call.params.name),
    existing.slice(0, 2).map(label => label.name));
  assert.equal(existing[0].color, LABEL_DEFINITIONS[0].color);
  assert.equal(existing[1].color, 'ffffff', 'the failed repair remains pending');

  fail = false;
  calls.length = 0;
  assert.deepEqual(await github.ensureLabels(OWNER, 'demo'), { written: 5, complete: true });
  assert.deepEqual(calls.filter(call => call.name === 'updateLabel').map(call => call.params.name),
    existing.slice(1, 6).map(label => label.name));
  assert.equal(calls.some(call => call.name === 'createLabel'), false);
  assert.deepEqual(existing.slice(-2), humanLabels);

  calls.length = 0;
  assert.deepEqual(await github.ensureLabels(OWNER, 'demo'), { written: 0, complete: true });
  assert.deepEqual(names(calls), ['listLabelsForRepo']);
});

test('ensureLabels resumes an admission-limited setup without retrying already admitted writes', async () => {
  const existing = [];
  const { github, calls } = await client({
    listLabelsForRepo: () => ({ data: existing }),
    createLabel: (params) => { existing.push({ ...params }); return { data: {} }; }
  });
  const admitted = [];
  const write = async (what, fn) => {
    admitted.push(what);
    if (admitted.length > 2) return false;
    await fn();
    return true;
  };
  assert.deepEqual(await github.ensureLabels(OWNER, 'demo', { write }), { written: 2, complete: false });
  assert.deepEqual(admitted, LABEL_DEFINITIONS.slice(0, 3).map(label => `create label ${label.name}`));

  calls.length = 0;
  const resumed = [];
  assert.deepEqual(await github.ensureLabels(OWNER, 'demo', {
    write: async (what, fn) => { resumed.push(what); await fn(); return true; }
  }), { written: 6, complete: true });
  assert.deepEqual(resumed, LABEL_DEFINITIONS.slice(2).map(label => `create label ${label.name}`));
  assert.deepEqual(names(calls), ['listLabelsForRepo', ...Array(6).fill('createLabel')]);
});

test('canonicalLabel maps every known label in any case to its canonical name and passes others through', () => {
  for (const { name } of LABEL_DEFINITIONS) {
    assert.equal(canonicalLabel(name), name);
    assert.equal(canonicalLabel(name.toUpperCase()), name);
  }
  assert.equal(canonicalLabel('Automation-Paused'), PAUSED);
  assert.equal(canonicalLabel('Needs-Human'), NEEDS_HUMAN);
  assert.equal(canonicalLabel('Bug'), 'Bug');
  assert.equal(canonicalLabel('automation-paused-later'), 'automation-paused-later');
  assert.equal(canonicalLabel(undefined), undefined);
});

test('snapshot labels in another case still pause, escalate and place a PR', () => {
  // ensureLabels keeps a label that already exists in another case, so PRs carry it
  const node = (number, labels) => ({
    number, isDraft: false, isCrossRepository: false, headRefName: `b${number}`, headRefOid: 'a'.repeat(40), baseRefName: 'master',
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', author: { login: OWNER },
    labels: { nodes: labels.map(name => ({ name })) }
  });
  const prs = [node(1, ['Automation-Paused']), node(2, ['Needs-Human']), node(3, ['SDG:Waiting', 'Bug'])].map(normalizePullRequest);
  assert.deepEqual(prs.map(p => p.labels), [[PAUSED], [NEEDS_HUMAN], ['sdg:waiting', 'Bug']]);

  const { prs: rows } = decide({ prs }, { prs: {}, escalations: {}, dashboard: {} }, { mode: 'act', authors: [OWNER], owner: OWNER, now: Date.UTC(2026, 9, 17), pr: null });
  assert.equal(rows[0].skip, 'paused');
  assert.deepEqual(rows[0].actions, []);
  assert.ok(!rows[1].actions.some(a => a.type === 'label.add'), 'an escalated PR gets no lifecycle label');
  assert.equal(rows[2].lifecycle, 'sdg:waiting');
  assert.ok(!rows[2].actions.some(a => a.type === 'label.add' && a.payload.label === 'sdg:waiting'), 'no second sdg:waiting is added');
});

test('freshPullRequest reports labels in another case by their canonical names', async () => {
  const stub = stubOctokit();
  stub.octokit.rest.pulls = { get: async () => ({ data: { number: 3, state: 'open', head: { sha: 'h1' }, labels: [{ name: 'Automation-Paused' }, 'Needs-Human', { name: 'Bug' }], mergeable: true, mergeable_state: 'clean' } }) };
  const github = new PrMaintGitHub(stub.octokit);
  assert.deepEqual((await github.freshPullRequest(OWNER, 'demo', 3)).labels, [PAUSED, NEEDS_HUMAN, 'Bug']);
});

test('freshPullRequest reports mergeability, UNKNOWN until GitHub computed it', async () => {
  const pr = (extra) => ({ data: { number: 3, state: 'open', head: { sha: 'h1' }, labels: [], ...extra } });
  let data = pr({ mergeable: true, mergeable_state: 'clean' });
  const stub = stubOctokit();
  stub.octokit.rest.pulls = { get: async () => data };
  const github = new PrMaintGitHub(stub.octokit);
  assert.deepEqual((({ mergeable, mergeStateStatus }) => ({ mergeable, mergeStateStatus }))(await github.freshPullRequest(OWNER, 'demo', 3)),
    { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  data = pr({ mergeable: null, mergeable_state: 'unknown' });
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3)).mergeable, 'UNKNOWN');
  data = pr({ mergeable: false, mergeable_state: 'dirty' });
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3)).mergeStateStatus, 'DIRTY');
});

test('freshPullRequest reads live checks on request, failing closed when they belong to another head', async () => {
  const contexts = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  let oid = 'h1';
  const stub = stubOctokit({
    graphql: () => ({ repository: { pullRequest: { commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { nodes: contexts } } } }] } } } })
  });
  stub.octokit.rest.pulls = { get: async () => ({ data: { number: 3, state: 'open', head: { sha: 'h1' }, labels: [], mergeable: true, mergeable_state: 'clean' } }) };
  const github = new PrMaintGitHub(stub.octokit);
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3)).checks, undefined);
  assert.equal(stub.calls.length, 0, 'no checks read unless asked');
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, 'SUCCESS');
  oid = 'h0';
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, null);
});

test('freshPullRequest treats check contexts past the 100 it reads as pending', async () => {
  const passing = Array.from({ length: 100 }, (_, i) => ({ __typename: 'CheckRun', name: `job-${i}`, status: 'COMPLETED', conclusion: 'SUCCESS' }));
  let contexts = { totalCount: 130, nodes: passing };
  const stub = stubOctokit({
    graphql: () => ({ repository: { pullRequest: { commits: { nodes: [{ commit: { oid: 'h1', statusCheckRollup: { contexts } } }] } } } })
  });
  stub.octokit.rest.pulls = { get: async () => ({ data: { number: 3, state: 'open', head: { sha: 'h1' }, labels: [], mergeable: true, mergeable_state: 'clean' } }) };
  const github = new PrMaintGitHub(stub.octokit);
  // A failing check may sit among the 30 unread ones, so tests-red is not cleared
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, 'PENDING');
  assert.match(stub.calls[0].query, /contexts\(first: 100\) \{\s*totalCount/);
  contexts = { totalCount: 100, nodes: passing };
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, 'SUCCESS');
});

test('freshPullRequest propagates a failed REST read without querying checks and recovers on retry', async () => {
  const failure = Object.assign(new Error('pull request unavailable'), { status: 503 });
  let unavailable = true;
  const stub = stubOctokit();
  stub.octokit.rest.pulls = {
    get: async (params) => {
      stub.calls.push({ name: 'getPullRequest', params });
      if (unavailable) throw failure;
      return { data: { number: 3, state: 'closed', head: { sha: 'h2' }, labels: ['babysit', { name: 'needs-human' }], mergeable: false, mergeable_state: 'dirty' } };
    }
  };
  const github = new PrMaintGitHub(stub.octokit);

  await assert.rejects(github.freshPullRequest(OWNER, 'demo', 3, { checks: true }), error => error === failure);
  assert.deepEqual(stub.calls, [{
    name: 'getPullRequest', params: { owner: OWNER, repo: 'demo', pull_number: 3 }
  }]);

  unavailable = false;
  assert.deepEqual(await github.freshPullRequest(OWNER, 'demo', 3), {
    number: 3, state: 'CLOSED', headRefOid: 'h2', labels: ['babysit', 'needs-human'],
    mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY'
  });
  assert.deepEqual(names(stub.calls), ['getPullRequest', 'getPullRequest']);
});

test('freshPullRequest retries both reads after a checks failure instead of reusing the old head', async () => {
  const failure = Object.assign(new Error('checks unavailable'), { status: 502 });
  let head = 'h1';
  let unavailable = true;
  const stub = stubOctokit({
    graphql: () => {
      if (unavailable) throw failure;
      return { repository: { pullRequest: { commits: { nodes: [{
        commit: { oid: head, statusCheckRollup: { contexts: { nodes: [
          { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }
        ] } } }
      }] } } } };
    }
  });
  stub.octokit.rest.pulls = {
    get: async (params) => {
      stub.calls.push({ name: 'getPullRequest', params });
      return { data: { number: 3, state: 'open', head: { sha: head }, labels: [] } };
    }
  };
  const github = new PrMaintGitHub(stub.octokit);

  await assert.rejects(github.freshPullRequest(OWNER, 'demo', 3, { checks: true }), error => error === failure);
  head = 'h2';
  unavailable = false;
  const fresh = await github.freshPullRequest(OWNER, 'demo', 3, { checks: true });
  assert.equal(fresh.headRefOid, 'h2');
  assert.equal(fresh.checks, 'SUCCESS');
  assert.deepEqual(names(stub.calls), ['getPullRequest', 'graphql', 'getPullRequest', 'graphql']);
  for (const call of stub.calls.filter(c => c.name === 'graphql')) {
    assert.deepEqual(call.params, { owner: OWNER, repo: 'demo', number: 3 });
  }
});

test('freshPullRequest fails closed when live check evidence is absent', async () => {
  let response;
  const stub = stubOctokit({ graphql: () => response });
  stub.octokit.rest.pulls = {
    get: async () => ({ data: { number: 3, state: 'open', head: { sha: 'h1' }, labels: [] } })
  };
  const github = new PrMaintGitHub(stub.octokit);
  const cases = [
    {},
    { repository: null },
    { repository: { pullRequest: null } },
    { repository: { pullRequest: { commits: { nodes: [] } } } },
    { repository: { pullRequest: { commits: { nodes: [{ commit: null }] } } } },
    { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: 'h1', statusCheckRollup: null } }] } } } },
    { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: 'h1', statusCheckRollup: { contexts: { nodes: [] } } } }] } } } }
  ];

  for (response of cases) {
    assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, null, JSON.stringify(response));
  }
  assert.equal(stub.calls.length, cases.length);
});

test('readDashboard returns null for a deleted, closed, or foreign issue', async () => {
  const issue = { number: 77, state: 'open', body: `${MARKERS.dashboard}\nx`, user: { login: OWNER } };
  let respond = () => ({ data: issue });
  const { github } = await client({ get: () => respond() });
  assert.equal((await github.readDashboard(OWNER, 'demo', 77)).number, 77);
  assert.equal(await github.readDashboard(OWNER, 'demo', null), null);
  respond = () => { throw Object.assign(new Error('Gone'), { status: 410 }); };
  assert.equal(await github.readDashboard(OWNER, 'demo', 77), null);
  respond = () => ({ data: { ...issue, state: 'closed' } });
  assert.equal(await github.readDashboard(OWNER, 'demo', 77), null);
  respond = () => ({ data: { ...issue, body: 'marker removed' } });
  assert.equal(await github.readDashboard(OWNER, 'demo', 77), null);
  respond = () => ({ data: { ...issue, user: { login: 'mallory' } } });
  assert.equal(await github.readDashboard(OWNER, 'demo', 77), null);
  respond = () => { throw Object.assign(new Error('boom'), { status: 500 }); };
  await assert.rejects(github.readDashboard(OWNER, 'demo', 77), /boom/);
});

test('upsertSticky creates the comment once, skips an identical body, and edits a changed one', async () => {
  const comments = [];
  const { github, calls } = await client({
    listComments: () => ({ data: comments }),
    createComment: (p) => { const c = { id: 9, body: p.body, user: { login: OWNER } }; comments.push(c); return { data: c }; },
    updateComment: (p) => { comments[0].body = p.body; return { data: {} }; }
  });
  const body = `${MARKERS.status}\nwaiting`;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body), { written: 1, id: 9 });
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body), { written: 0, id: 9 });
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, `${body}!`), { written: 1, id: 9 });
  assert.deepEqual(names(calls).filter(n => n !== 'listComments'), ['createComment', 'updateComment']);
});

test('upsertSticky ignores a marker pasted by someone else', async () => {
  const { github, calls } = await client({
    listComments: () => ({ data: [{ id: 3, body: `${MARKERS.status}\nfake`, user: { login: 'mallory' } }] })
  });
  await github.upsertSticky(OWNER, 'demo', 1, `${MARKERS.status}\nreal`);
  assert.deepEqual(names(calls), ['listComments', 'createComment']);
});

test('upsertSticky uses the cached comment id without listing comments', async () => {
  const body = `${MARKERS.status}\nsame`;
  const { github, calls } = await client({
    getComment: () => ({ data: { id: 4, body, user: { login: OWNER }, issue_url: `https://api.github.com/repos/${OWNER}/demo/issues/1` } })
  });
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), { written: 0, id: 4 });
  assert.deepEqual(names(calls), ['getComment']);
});

test('upsertSticky propagates a cached lookup failure without listing or writing, then recovers', async () => {
  const body = `${MARKERS.status}\nsame`;
  const error = Object.assign(new Error('comment lookup unavailable'), { status: 503 });
  let failing = true;
  const { github, calls } = await client({
    getComment: () => {
      if (failing) throw error;
      return { data: { id: 4, body, user: { login: OWNER }, issue_url: `https://api.github.com/repos/${OWNER}/demo/issues/1` } };
    }
  });

  await assert.rejects(github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), e => e === error);
  assert.deepEqual(names(calls), ['getComment']);

  failing = false;
  calls.length = 0;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), { written: 0, id: 4 });
  assert.deepEqual(names(calls), ['getComment']);
});

test('upsertSticky does not create after a missing cached comment and a failed listing', async () => {
  const body = `${MARKERS.status}\nwaiting`;
  const error = Object.assign(new Error('comment listing unavailable'), { status: 503 });
  let failing = true;
  const { github, calls } = await client({
    listComments: () => {
      if (failing) throw error;
      return { data: [{ id: 9, body, user: { login: OWNER } }] };
    }
  });

  await assert.rejects(github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), e => e === error);
  assert.deepEqual(names(calls), ['getComment', 'listComments']);

  failing = false;
  calls.length = 0;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), { written: 0, id: 9 });
  assert.deepEqual(names(calls), ['getComment', 'listComments']);
});

test('upsertSticky retries a failed update on the same comment and then becomes a no-op', async () => {
  const body = `${MARKERS.status}\nready`;
  const comment = { id: 9, body: `${MARKERS.status}\nwaiting`, user: { login: OWNER } };
  const error = Object.assign(new Error('comment update unavailable'), { status: 503 });
  let failing = true;
  const { github, calls } = await client({
    listComments: () => ({ data: [comment] }),
    updateComment: p => {
      if (failing) throw error;
      comment.body = p.body;
      return { data: comment };
    }
  });

  await assert.rejects(github.upsertSticky(OWNER, 'demo', 1, body), e => e === error);
  assert.deepEqual(names(calls), ['listComments', 'updateComment']);
  assert.equal(comment.body, `${MARKERS.status}\nwaiting`);

  failing = false;
  calls.length = 0;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body), { written: 1, id: 9 });
  assert.deepEqual(calls, [
    { name: 'listComments', params: { owner: OWNER, repo: 'demo', issue_number: 1, per_page: 100 } },
    { name: 'updateComment', params: { owner: OWNER, repo: 'demo', comment_id: 9, body } }
  ]);
  calls.length = 0;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body), { written: 0, id: 9 });
  assert.deepEqual(names(calls), ['listComments']);
});

test('upsertSticky rediscovers a created comment after its response is lost instead of duplicating it', async () => {
  const body = `${MARKERS.status}\nwaiting`;
  const comments = [];
  const error = new Error('connection reset after comment creation');
  const { github, calls } = await client({
    listComments: () => ({ data: comments }),
    createComment: p => {
      comments.push({ id: 9, body: p.body, user: { login: OWNER } });
      throw error;
    }
  });

  await assert.rejects(github.upsertSticky(OWNER, 'demo', 1, body), e => e === error);
  assert.deepEqual(names(calls), ['listComments', 'createComment']);
  assert.equal(comments.length, 1);

  calls.length = 0;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body), { written: 0, id: 9 });
  assert.deepEqual(names(calls), ['listComments']);
  assert.equal(comments.length, 1);
});

test('upsertSticky does not edit a cached sticky that is on another pull request', async () => {
  const other = { id: 4, body: `${MARKERS.status}\nPR 2 status`, user: { login: OWNER }, issue_url: `https://api.github.com/repos/${OWNER}/demo/issues/2` };
  const { github, calls } = await client({ getComment: () => ({ data: other }) });
  const body = `${MARKERS.status}\nPR 1 status`;
  assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), { written: 1, id: 5 });
  assert.deepEqual(names(calls), ['getComment', 'listComments', 'createComment']);
  assert.equal(calls[2].params.issue_number, 1);
  assert.equal(other.body, `${MARKERS.status}\nPR 2 status`);
});

test('upsertSticky falls back to listing when the cached comment is gone, foreign, or has no issue_url', async () => {
  const sticky = { id: 9, body: `${MARKERS.status}\nold`, user: { login: OWNER }, issue_url: `https://api.github.com/repos/${OWNER}/demo/issues/1` };
  let respond;
  const { github, calls } = await client({ getComment: () => respond(), listComments: () => ({ data: [sticky] }) });
  const body = `${MARKERS.status}\nnew`;
  for (const cached of [
    () => { throw Object.assign(new Error('Not Found'), { status: 404 }); },
    () => ({ data: { ...sticky, id: 4, user: { login: 'mallory' } } }),
    () => ({ data: { ...sticky, id: 4, issue_url: undefined } })
  ]) {
    respond = cached;
    calls.length = 0;
    assert.deepEqual(await github.upsertSticky(OWNER, 'demo', 1, body, { commentId: 4 }), { written: 1, id: 9 });
    assert.deepEqual(names(calls), ['getComment', 'listComments', 'updateComment']);
    assert.equal(calls[2].params.comment_id, 9);
  }
});

test('upsertSticky and removeLabel rethrow errors other than not found', async () => {
  const boom = () => { throw Object.assign(new Error('boom'), { status: 500 }); };
  const { github, calls } = await client({ getComment: boom, removeLabel: boom });
  await assert.rejects(github.upsertSticky(OWNER, 'demo', 1, `${MARKERS.status}\nx`, { commentId: 4 }), /boom/);
  assert.deepEqual(names(calls), ['getComment']);
  await assert.rejects(github.removeLabel(OWNER, 'demo', 1, 'sdg:waiting'), /boom/);
});

test('commentIssueNumber reads the number from the issue_url', () => {
  assert.equal(commentIssueNumber({ issue_url: 'https://api.github.com/repos/o/r/issues/42' }), 42);
  assert.equal(commentIssueNumber({ issue_url: 'https://api.github.com/repos/o/r/issues/42/extra' }), null);
  assert.equal(commentIssueNumber({}), null);
  assert.equal(commentIssueNumber(null), null);
});

test('upsertSticky falls back to listing when the cached comment was deleted, editing the sticky it finds', async () => {
  const sticky = { id: 12, body: `${MARKERS.status}\nold`, user: { login: OWNER } };
  const { github, calls } = await client({ listComments: () => ({ data: [sticky] }) });
  const result = await github.upsertSticky(OWNER, 'demo', 1, `${MARKERS.status}\nnew`, { commentId: 4 });
  assert.deepEqual(result, { written: 1, id: 12 });
  assert.deepEqual(names(calls), ['getComment', 'listComments', 'updateComment']);
  assert.equal(calls[2].params.comment_id, 12);
});

test('upsertSticky does not edit a cached comment that lost its marker or is not ours', async () => {
  for (const cached of [
    { id: 4, body: 'marker removed by hand', user: { login: OWNER } },
    { id: 4, body: `${MARKERS.status}\npasted`, user: { login: 'mallory' } }
  ]) {
    const { github, calls } = await client({ getComment: () => ({ data: cached }) });
    const result = await github.upsertSticky(OWNER, 'demo', 1, `${MARKERS.status}\nreal`, { commentId: 4 });
    assert.deepEqual(result, { written: 1, id: 5 });
    assert.deepEqual(names(calls), ['getComment', 'listComments', 'createComment']);
  }
});

test('upsertSticky rethrows a failed cached comment lookup instead of posting a duplicate', async () => {
  const { github, calls } = await client({
    getComment: () => { throw Object.assign(new Error('Server Error'), { status: 502 }); }
  });
  await assert.rejects(github.upsertSticky(OWNER, 'demo', 1, `${MARKERS.status}\nx`, { commentId: 4 }), /Server Error/);
  assert.deepEqual(names(calls), ['getComment']);
});

test('upsertDashboard creates and pins the issue once, then edits only on change', async () => {
  const issues = [];
  const { github, calls } = await client({
    listForRepo: () => ({ data: issues }),
    create: (p) => { const i = { number: 77, node_id: 'I_77', state: 'open', body: p.body, title: p.title, user: { login: OWNER } }; issues.push(i); return { data: i }; },
    update: (p) => { issues[0].body = p.body; return { data: {} }; },
    get: () => ({ data: issues[0] })
  });
  const body = `${MARKERS.dashboard}\nv1`;
  assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', body), { written: 2, number: 77 });
  const create = calls.find(c => c.name === 'create');
  assert.equal(create.params.title, DASHBOARD_TITLE);
  assert.deepEqual(calls.find(c => c.name === 'graphql').params, { issueId: 'I_77' });

  calls.length = 0;
  assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', body, { number: 77 }), { written: 0, number: 77 });
  assert.deepEqual(names(calls), ['get']);
  assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', `${body}2`, { number: 77 }), { written: 1, number: 77 });
});

test('upsertDashboard keeps the new issue when pinning fails', async () => {
  const { github } = await client({ graphql: () => { throw new Error('pin limit reached'); } });
  assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', `${MARKERS.dashboard}\nx`), { written: 1, number: 77 });
});

test('upsertDashboard propagates cached read failures without creating a replacement, then recovers', async (t) => {
  for (const status of [403, 500]) {
    await t.test(`HTTP ${status}`, async () => {
      const body = `${MARKERS.dashboard}\nwaiting`;
      const issue = { number: 77, state: 'open', body, user: { login: OWNER } };
      const failure = Object.assign(new Error('dashboard lookup failed'), { status });
      let failing = true;
      const { github, calls } = await client({
        get: () => {
          if (failing) throw failure;
          return { data: issue };
        }
      });

      await assert.rejects(github.upsertDashboard(OWNER, 'demo', body, { number: 77 }), error => error === failure);
      assert.deepEqual(names(calls), ['get'], 'a read failure must not trigger discovery or writes');

      failing = false;
      calls.length = 0;
      assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', body, { number: 77 }), { written: 0, number: 77 });
      assert.deepEqual(names(calls), ['get']);
    });
  }
});

test('upsertDashboard stops on discovery failure and reuses the dashboard when discovery recovers', async () => {
  const body = `${MARKERS.dashboard}\nwaiting`;
  const issue = { number: 77, state: 'open', body, user: { login: OWNER } };
  const failure = Object.assign(new Error('dashboard listing failed'), { status: 503 });
  let failing = true;
  const { github, calls } = await client({
    listForRepo: () => {
      if (failing) throw failure;
      return { data: [issue] };
    }
  });

  await assert.rejects(github.upsertDashboard(OWNER, 'demo', body), error => error === failure);
  assert.deepEqual(names(calls), ['listForRepo'], 'a failed listing is not an empty repository');

  failing = false;
  calls.length = 0;
  assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', body), { written: 0, number: 77 });
  assert.deepEqual(names(calls), ['listForRepo']);
});

test('upsertDashboard recovers from rejected creates without duplicating an issue created before the error', async (t) => {
  for (const createdBeforeError of [false, true]) {
    await t.test(createdBeforeError ? 'response lost after creation' : 'request rejected before creation', async () => {
      const body = `${MARKERS.dashboard}\nwaiting`;
      const issues = [];
      const failure = Object.assign(new Error('dashboard create failed'), { status: 502 });
      let failing = true;
      const { github, calls } = await client({
        listForRepo: () => ({ data: issues }),
        create: (p) => {
          const issue = { number: 77, node_id: 'I_77', state: 'open', body: p.body, user: { login: OWNER } };
          if (!failing || createdBeforeError) issues.push(issue);
          if (failing) throw failure;
          return { data: issue };
        }
      });

      await assert.rejects(github.upsertDashboard(OWNER, 'demo', body), error => error === failure);
      assert.deepEqual(names(calls), ['listForRepo', 'create'], 'pinning must not run after a rejected create');
      assert.equal(issues.length, createdBeforeError ? 1 : 0);

      failing = false;
      calls.length = 0;
      assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', body), {
        written: createdBeforeError ? 0 : 2, number: 77
      });
      assert.deepEqual(names(calls), createdBeforeError ? ['listForRepo'] : ['listForRepo', 'create', 'graphql']);
      assert.equal(issues.length, 1, 'recovery leaves exactly one dashboard');

      calls.length = 0;
      assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', body), { written: 0, number: 77 });
      assert.deepEqual(names(calls), ['listForRepo'], 'a subsequent retry is a no-op');
    });
  }
});

test('upsertDashboard propagates update rejection, retries the same issue, then becomes a no-op', async () => {
  const body = `${MARKERS.dashboard}\nnew`;
  const issue = { number: 77, state: 'open', body: `${MARKERS.dashboard}\nold`, user: { login: OWNER } };
  const failure = Object.assign(new Error('dashboard update failed'), { status: 503 });
  let failing = true;
  const { github, calls } = await client({
    get: () => ({ data: issue }),
    update: (p) => {
      if (failing) throw failure;
      issue.body = p.body;
      return { data: issue };
    }
  });
  const upsert = () => github.upsertDashboard(OWNER, 'demo', body, { number: 77 });

  await assert.rejects(upsert(), error => error === failure);
  assert.deepEqual(names(calls), ['get', 'update']);
  assert.equal(issue.body, `${MARKERS.dashboard}\nold`);

  failing = false;
  calls.length = 0;
  assert.deepEqual(await upsert(), { written: 1, number: 77 });
  assert.deepEqual(names(calls), ['get', 'update']);
  assert.deepEqual(calls[1].params, { owner: OWNER, repo: 'demo', issue_number: 77, body });
  assert.equal(issue.body, body);

  calls.length = 0;
  assert.deepEqual(await upsert(), { written: 0, number: 77 });
  assert.deepEqual(names(calls), ['get']);
});

test('postStatus posts the sdg/merge-policy context on the given sha', async () => {
  const { github, calls } = await client();
  await github.postStatus(OWNER, 'demo', 'abc', { state: 'pending', description: 'Merge policy not evaluated yet' });
  assert.deepEqual(calls[0].params, {
    owner: OWNER, repo: 'demo', sha: 'abc', state: 'pending', context: MERGE_POLICY_CONTEXT, description: 'Merge policy not evaluated yet'
  });
});

test('removeLabel treats a label that is already gone as no write', async () => {
  const { github } = await client({ removeLabel: () => { throw Object.assign(new Error('Not Found'), { status: 404 }); } });
  assert.deepEqual(await github.removeLabel(OWNER, 'demo', 1, 'sdg:waiting'), { written: 0 });
});

test('removeLabel rethrows any failure other than a missing label', async () => {
  for (const status of [403, 500]) {
    const { github } = await client({ removeLabel: () => { throw Object.assign(new Error(`HTTP ${status}`), { status }); } });
    await assert.rejects(github.removeLabel(OWNER, 'demo', 1, 'sdg:waiting'), new RegExp(`HTTP ${status}`));
  }
});

test('upsertDashboard finds its issue by marker when the known number is gone, without a duplicate', async () => {
  const existing = { number: 81, state: 'open', body: `${MARKERS.dashboard}\nold`, user: { login: OWNER } };
  const { github, calls } = await client({
    listForRepo: () => ({ data: [{ number: 80, body: `${MARKERS.dashboard}\nx`, user: { login: OWNER }, pull_request: {} }, existing] })
  });
  assert.deepEqual(await github.upsertDashboard(OWNER, 'demo', `${MARKERS.dashboard}\nnew`, { number: 77 }), { written: 1, number: 81 });
  assert.deepEqual(names(calls), ['get', 'listForRepo', 'update']);
  assert.equal(calls[1].params.creator, OWNER);
});

test('fetchSnapshot normalizes every page and detects a paused dashboard', async () => {
  const page = (numbers, next) => ({
    repository: {
      pausedIssues: { nodes: [{ number: 3, body: `${MARKERS.dashboard}\n` }] },
      pullRequests: {
        nodes: numbers.map(number => ({
          number,
          headRefOid: 'a'.repeat(40),
          mergeable: 'MERGEABLE',
          author: { login: OWNER },
          labels: { nodes: [{ name: 'babysit' }] },
          reviewThreads: { nodes: [{ id: 'T1', isResolved: false, opener: { nodes: [{ author: { login: 'coderabbitai' } }] }, latest: { nodes: [{ id: 'C9' }] } }] },
          reviews: { nodes: [{ id: 'R1', state: 'COMMENTED', author: { login: 'coderabbitai' } }] }
        })),
        pageInfo: { hasNextPage: Boolean(next), endCursor: next }
      }
    }
  });
  let n = 0;
  const { github, calls } = await client({ graphql: () => (n++ === 0 ? page([2], 'c1') : page([1], null)) });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.equal(snapshot.paused, true);
  assert.deepEqual(snapshot.prs.map(p => p.number), [1, 2]);
  assert.deepEqual(snapshot.prs[0].reviewThreads, [{ id: 'T1', isResolved: false, author: 'coderabbitai', lastCommentId: 'C9' }]);
  assert.deepEqual(calls.map(c => c.params.cursor), [null, 'c1']);
});

test('fetchSnapshot reads every review thread of a PR with more than one page of them', async () => {
  const thread = (id, isResolved) => ({ id, isResolved, opener: { nodes: [{ author: { login: 'coderabbitai' } }] }, latest: { nodes: [{ id: `C${id}` }] } });
  const pull = (number, reviewThreads) => ({
    number, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER },
    labels: { nodes: [] }, reviewThreads, reviews: { nodes: [] }
  });
  const snapshotPage = {
    repository: {
      pausedIssues: { nodes: [] },
      pullRequests: {
        nodes: [
          pull(1, { nodes: [thread('T1', true)], pageInfo: { hasNextPage: true, endCursor: 't1' } }),
          pull(2, { nodes: [thread('T9', false)], pageInfo: { hasNextPage: false, endCursor: 'x' } })
        ],
        pageInfo: { hasNextPage: false, endCursor: null }
      }
    }
  };
  const threadPages = {
    t1: { nodes: [thread('T2', true)], pageInfo: { hasNextPage: true, endCursor: 't2' } },
    t2: { nodes: [thread('T3', false)], pageInfo: { hasNextPage: false, endCursor: 't3' } }
  };
  const { github, calls } = await client({
    graphql: (vars) => (vars.number === undefined
      ? snapshotPage
      : { repository: { pullRequest: { reviewThreads: threadPages[vars.cursor] } } })
  });

  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  // The unresolved thread on the third page is seen
  assert.deepEqual(snapshot.prs[0].reviewThreads.map(t => [t.id, t.isResolved, t.lastCommentId]),
    [['T1', true, 'CT1'], ['T2', true, 'CT2'], ['T3', false, 'CT3']]);
  assert.deepEqual(snapshot.prs[1].reviewThreads.map(t => t.id), ['T9']);
  // Only the PR with more threads costs extra queries, one per further page
  assert.deepEqual(calls.map(c => c.params), [
    { owner: OWNER, repo: 'demo', cursor: null },
    { owner: OWNER, repo: 'demo', number: 1, cursor: 't1' },
    { owner: OWNER, repo: 'demo', number: 1, cursor: 't2' }
  ]);
  // Every page selects the same thread fields, so later pages normalize alike
  assert.ok(calls.every(c => c.query.includes(THREAD_FIELDS)));
});

test('fetchSnapshot marks the thread list incomplete when the PR disappears between pages', async () => {
  const node = {
    number: 4, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER },
    labels: { nodes: [] }, reviews: { nodes: [] },
    reviewThreads: { nodes: [{ id: 'T1', isResolved: false }], pageInfo: { hasNextPage: true, endCursor: 't1' } }
  };
  const { github } = await client({
    graphql: (vars) => (vars.number === undefined
      ? { repository: { pausedIssues: { nodes: [] }, pullRequests: { nodes: [node], pageInfo: { hasNextPage: false } } } }
      : { repository: { pullRequest: null } })
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.deepEqual(snapshot.prs[0].reviewThreads.map(t => t.id), ['T1']);
  assert.equal(snapshot.prs[0].threadsIncomplete, true);
  // A partial list is never judged: no label, sticky, status or thread write
  const [row] = decide(snapshot, { prs: {}, escalations: {} }, { mode: 'act', authors: [OWNER], owner: OWNER, now: Date.now(), pr: null }).prs;
  assert.equal(row.skip, 'threads');
  assert.deepEqual(row.actions, []);
});

test('fetchSnapshot stops on a repeated thread cursor and on the page cap, marking the list incomplete', async () => {
  const node = (number) => ({
    number, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER },
    labels: { nodes: [] }, reviews: { nodes: [] },
    reviewThreads: { nodes: [{ id: `T${number}-0`, isResolved: true }], pageInfo: { hasNextPage: true, endCursor: 'c0' } }
  });
  const { github, calls } = await client({
    graphql: (vars) => {
      if (vars.number === undefined) {
        return { repository: { pausedIssues: { nodes: [] }, pullRequests: { nodes: [node(1), node(2)], pageInfo: { hasNextPage: false } } } };
      }
      // #1 always answers the same cursor; #2 always has a fresh next page
      const n = calls.filter(c => c.params.number === vars.number).length;
      const endCursor = vars.number === 1 ? 'c0' : `c${n}`;
      return { repository: { pullRequest: { reviewThreads: { nodes: [{ id: `T${vars.number}-${n}`, isResolved: true }], pageInfo: { hasNextPage: true, endCursor } } } } };
    }
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.equal(calls.filter(c => c.params.number === 1).length, 1);
  assert.equal(calls.filter(c => c.params.number === 2).length, MAX_THREAD_PAGES);
  assert.deepEqual(snapshot.prs.map(p => p.threadsIncomplete), [true, true]);
});

test('an unresolved thread past the first 100 shows in the sticky, moves the fingerprint and may be resolved', async (t) => {
  const thread = (n, isResolved, comment = `C${n}`) => ({
    id: `T${n}`, isResolved, opener: { nodes: [{ author: { login: 'coderabbitai' } }] }, latest: { nodes: [{ id: comment }] }
  });
  const firstPage = Array.from({ length: 100 }, (_, i) => thread(i + 1, true));
  const fetch = async (lastComment) => {
    const node = {
      number: 7, headRefOid: 'a'.repeat(40), headRefName: 'auto-pr/7', baseRefName: 'master',
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', author: { login: OWNER }, labels: { nodes: [] }, reviews: { nodes: [] },
      reviewThreads: { nodes: firstPage, pageInfo: { hasNextPage: true, endCursor: 'p1' } }
    };
    const { github } = await client({
      graphql: (vars) => (vars.number === undefined
        ? { repository: { pausedIssues: { nodes: [] }, pullRequests: { nodes: [node], pageInfo: { hasNextPage: false } } } }
        : { repository: { pullRequest: { reviewThreads: { nodes: [thread(101, true), thread(120, false, lastComment)], pageInfo: { hasNextPage: false } } } } })
    });
    return { github, pr: (await github.fetchSnapshot(OWNER, 'demo')).prs[0] };
  };

  const { github, pr } = await fetch('C120');
  assert.equal(pr.reviewThreads.length, 102);
  // The sticky counts the thread from the second page
  const [row] = decide({ prs: [pr] }, { prs: {}, escalations: {} }, { mode: 'act', authors: [OWNER], owner: OWNER, now: Date.now(), pr: null }).prs;
  const body = row.actions.find(a => a.type === 'comment.upsert').payload.body;
  assert.match(body, /1 unresolved review thread(?!s)/);
  // A new comment on that thread is a change
  const { pr: commented } = await fetch('C120-new');
  assert.notEqual(fingerprint(commented), fingerprint(pr));

  // The ownership check at write time sees it too: the head pin keeps the snapshot's threads
  github.octokit.rest.pulls = { get: async () => ({ data: { number: 7, state: 'open', head: { sha: 'a'.repeat(40) }, labels: [], mergeable: true, mergeable_state: 'clean' } }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-pr-labels-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resolved = [];
  const executor = new ActionExecutor({
    mode: 'act',
    handlers: { 'thread.resolve:pr': async (a) => { resolved.push(a.payload.threadId); return { written: 1 }; } },
    fresh: (number) => github.freshPullRequest(OWNER, 'demo', number),
    state: { writes: [], breaker: null },
    ctx: { owner: OWNER, authors: [OWNER], caps: { writesPerPrPerTick: 20, writesPerHour: 200 } },
    repo: `${OWNER}/demo`,
    now: () => Date.now(),
    decisionsFile: path.join(dir, 'decisions.jsonl')
  });
  const action = { type: 'thread.resolve', scope: 'pr', pr: 7, headSha: 'a'.repeat(40), payload: { threadId: 'T120', outcome: 'fixed' } };
  const result = await executor.run(action, { snapshotPr: pr });
  assert.equal(result.status, 'done', JSON.stringify(result.verdict));
  assert.deepEqual(resolved, ['T120']);
});

test('fetchSnapshot counts review threads past the 100 it reads', async () => {
  const thread = (i) => ({ id: `T${i}`, isResolved: true, opener: { nodes: [] }, latest: { nodes: [{ id: `C${i}` }] } });
  const node = (number, reviewThreads) => ({
    number, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER }, labels: { nodes: [] }, reviewThreads
  });
  const hundred = Array.from({ length: 100 }, (_, i) => thread(i));
  const { github, calls } = await client({
    graphql: () => ({
      repository: {
        pausedIssues: { nodes: [] },
        pullRequests: {
          nodes: [
            node(1, { totalCount: 130, nodes: hundred }),
            node(2, { totalCount: 100, nodes: hundred }),
            node(3, { nodes: [thread(1)] })
          ],
          pageInfo: { hasNextPage: false, endCursor: null }
        }
      }
    })
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.match(calls[0].query, /reviewThreads\(first: 100\) \{\s*totalCount/);
  assert.deepEqual(snapshot.prs.map(p => p.reviewThreadsUnread), [30, 0, 0]);
});

test('unreadCount is zero unless totalCount exceeds the nodes returned', () => {
  assert.equal(unreadCount(undefined), 0);
  assert.equal(unreadCount({ nodes: [] }), 0);
  assert.equal(unreadCount({ totalCount: 0, nodes: [] }), 0);
  assert.equal(unreadCount({ totalCount: 2, nodes: [{}, {}] }), 0);
  assert.equal(unreadCount({ totalCount: 5, nodes: [{}, {}] }), 3);
  assert.equal(unreadCount({ totalCount: '5', nodes: [] }), 0);
});

test('fetchSnapshot reads up to 100 labels and flags a PR with more as incomplete', async () => {
  const labels = (count, totalCount) => ({ totalCount, nodes: Array.from({ length: count }, (_, i) => ({ name: `l-${i}` })) });
  const node = (number, connection) => ({
    number, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER }, labels: connection
  });
  const { github, calls } = await client({
    graphql: () => ({
      repository: {
        pausedIssues: { nodes: [] },
        pullRequests: {
          nodes: [node(1, labels(100, 101)), node(2, labels(100, 100)), node(3, { nodes: [{ name: 'babysit' }] })],
          pageInfo: { hasNextPage: false, endCursor: null }
        }
      }
    })
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.match(calls[0].query, /labels\(first: 100\) \{ totalCount nodes \{ name \} \}/);
  assert.deepEqual(snapshot.prs.map(p => p.labelsComplete), [false, true, true]);
  assert.equal(snapshot.prs[0].labels.length, 100);
});

// The snapshot reads only the first 20 issues labeled automation-paused; the
// dashboard sorting past them must still pause the tick
function pausedPages({ firstPage, laterPages }) {
  const queries = [];
  const graphql = (variables, query) => {
    if (/pullRequests/.test(query)) {
      return {
        repository: {
          pausedIssues: firstPage,
          pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }
        }
      };
    }
    queries.push(variables.cursor);
    return { repository: { issues: laterPages[variables.cursor] } };
  };
  return { graphql, queries };
}

async function pagedClient(pages) {
  const { graphql, queries } = pausedPages(pages);
  const stub = stubOctokit();
  stub.octokit.graphql = async (query, variables) => graphql(variables, query);
  return { github: new PrMaintGitHub(stub.octokit), queries };
}

const others = (from, count) => Array.from({ length: count }, (_, i) => ({ number: from + i, body: 'unrelated' }));

test('fetchSnapshot finds a paused dashboard past the first 20 labeled issues', async () => {
  const { github, queries } = await pagedClient({
    firstPage: { nodes: others(1, 20), pageInfo: { hasNextPage: true, endCursor: 'p1' } },
    laterPages: {
      p1: { nodes: others(21, 100), pageInfo: { hasNextPage: true, endCursor: 'p2' } },
      p2: { nodes: [{ number: 300, body: `${MARKERS.dashboard}\n` }], pageInfo: { hasNextPage: false, endCursor: null } }
    }
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.equal(snapshot.paused, true);
  assert.deepEqual(queries, ['p1', 'p2']);
});

test('fetchSnapshot reports not paused after reading every labeled issue without the dashboard', async () => {
  const { github, queries } = await pagedClient({
    firstPage: { nodes: others(1, 20), pageInfo: { hasNextPage: true, endCursor: 'p1' } },
    laterPages: { p1: { nodes: others(21, 5), pageInfo: { hasNextPage: false, endCursor: null } } }
  });
  assert.equal((await github.fetchSnapshot(OWNER, 'demo')).paused, false);
  assert.deepEqual(queries, ['p1']);
});

test('fetchSnapshot reads no further labeled issues when the first page settles it', async () => {
  const found = await pagedClient({
    firstPage: { nodes: [{ number: 3, body: MARKERS.dashboard }], pageInfo: { hasNextPage: true, endCursor: 'p1' } },
    laterPages: {}
  });
  assert.equal((await found.github.fetchSnapshot(OWNER, 'demo')).paused, true);
  assert.deepEqual(found.queries, []);

  const complete = await pagedClient({
    firstPage: { nodes: others(1, 3), pageInfo: { hasNextPage: false, endCursor: null } },
    laterPages: {}
  });
  assert.equal((await complete.github.fetchSnapshot(OWNER, 'demo')).paused, false);
  assert.deepEqual(complete.queries, []);
});

test('fetchSnapshot reads the check context count and fails closed past the 100 it reads', async () => {
  const passing = Array.from({ length: 100 }, (_, i) => ({ __typename: 'CheckRun', name: `job-${i}`, status: 'COMPLETED', conclusion: 'SUCCESS' }));
  const node = (number, contexts) => ({
    number, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER }, labels: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] }
  });
  const { github, calls } = await client({
    graphql: () => ({
      repository: {
        pausedIssues: { nodes: [] },
        pullRequests: {
          nodes: [node(1, { totalCount: 101, nodes: passing }), node(2, { totalCount: 100, nodes: passing })],
          pageInfo: { hasNextPage: false, endCursor: null }
        }
      }
    })
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.match(calls[0].query, /contexts\(first: 100\) \{\s*totalCount/);
  assert.deepEqual(snapshot.prs.map(p => p.checks), ['PENDING', 'SUCCESS']);
});

test('fetchSnapshot reads the review thread count so threads past the 100 read are not lost', async () => {
  const threads = (count) => Array.from({ length: count }, (_, i) => ({ id: `T${i}`, isResolved: true, latest: { nodes: [{ id: `C${i}` }] } }));
  const node = (number, reviewThreads) => ({
    number, headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE', author: { login: OWNER }, labels: { nodes: [] }, reviewThreads
  });
  const { github, calls } = await client({
    graphql: () => ({
      repository: {
        pausedIssues: { nodes: [] },
        pullRequests: {
          nodes: [node(1, { totalCount: 130, nodes: threads(100) }), node(2, { totalCount: 100, nodes: threads(100) }), node(3, { nodes: threads(2) })],
          pageInfo: { hasNextPage: false, endCursor: null }
        }
      }
    })
  });
  const snapshot = await github.fetchSnapshot(OWNER, 'demo');
  assert.match(calls[0].query, /reviewThreads\(first: 100\) \{\s*totalCount/);
  assert.deepEqual(snapshot.prs.map(p => p.reviewThreadCount), [130, 100, 2]);
  assert.deepEqual(snapshot.prs.map(p => p.reviewThreads.length), [100, 100, 2]);
});

test('reviewThreadCount never reports fewer threads than were read', () => {
  const nodes = [{ id: 'T1' }, { id: 'T2' }];
  assert.equal(reviewThreadCount({ totalCount: 5, nodes }), 5);
  assert.equal(reviewThreadCount({ totalCount: 1, nodes }), 2);
  assert.equal(reviewThreadCount({ nodes }), 2, 'no totalCount reads as complete');
  assert.equal(reviewThreadCount(undefined), 0);
});

test('rollupState leaves out our own status and reports the worst remaining state', () => {
  const run = (status, conclusion) => ({ __typename: 'CheckRun', name: 'test', status, conclusion });
  const ctx = (context, state) => ({ __typename: 'StatusContext', context, state });
  assert.equal(rollupState([]), null);
  assert.equal(rollupState([ctx(MERGE_POLICY_CONTEXT, 'PENDING')]), null);
  assert.equal(rollupState([run('COMPLETED', 'SUCCESS'), ctx(MERGE_POLICY_CONTEXT, 'FAILURE')]), 'SUCCESS');
  assert.equal(rollupState([run('IN_PROGRESS', null), run('COMPLETED', 'SUCCESS')]), 'PENDING');
  assert.equal(rollupState([run('COMPLETED', 'FAILURE'), ctx('ci', 'PENDING')]), 'FAILURE');
  assert.equal(mergePolicyState([ctx('ci', 'SUCCESS'), ctx(MERGE_POLICY_CONTEXT, 'PENDING')]), 'PENDING');
});

test('contextsState fails closed when GitHub has more check contexts than were read', () => {
  const run = (conclusion) => ({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion });
  const passing = [run('SUCCESS'), run('SUCCESS')];
  // Every context read: the plain rollup
  assert.equal(contextsState({ totalCount: 2, nodes: passing }), 'SUCCESS');
  assert.equal(contextsState({ nodes: passing }), 'SUCCESS', 'no totalCount reads as complete');
  // Unread contexts may hold a failure, so passing read ones are only pending
  assert.equal(contextsState({ totalCount: 3, nodes: passing }), 'PENDING');
  // A failure already read stays a failure
  assert.equal(contextsState({ totalCount: 3, nodes: [run('SUCCESS'), run('FAILURE')] }), 'FAILURE');
  // Only our own status read, more unread: not "no checks"
  assert.equal(contextsState({ totalCount: 2, nodes: [{ __typename: 'StatusContext', context: MERGE_POLICY_CONTEXT, state: 'SUCCESS' }] }), 'PENDING');
  assert.equal(contextsState(undefined), null);
  assert.equal(contextsState({ totalCount: 0, nodes: [] }), null);
});

test('rollupState counts only passing conclusions as success; stale and unknown ones are pending', () => {
  const run = (status, conclusion) => ({ __typename: 'CheckRun', name: 'test', status, conclusion });
  const ctx = (context, state) => ({ __typename: 'StatusContext', context, state });
  // Required status checks accept success, neutral and skipped
  assert.equal(rollupState([run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'NEUTRAL'), run('COMPLETED', 'SKIPPED')]), 'SUCCESS');
  assert.equal(rollupState([ctx('ci', 'SUCCESS')]), 'SUCCESS');
  // A stale check run has to be re-run before it passes
  assert.equal(rollupState([run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'STALE')]), 'PENDING');
  // Values GitHub may add later, or a completed run without a conclusion, never pass
  assert.equal(rollupState([run('COMPLETED', 'SOMETHING_NEW')]), 'PENDING');
  assert.equal(rollupState([run('COMPLETED', null)]), 'PENDING');
  assert.equal(rollupState([ctx('ci', 'SOMETHING_NEW')]), 'PENDING');
  assert.equal(rollupState([ctx('ci', 'EXPECTED')]), 'PENDING');
  // Failures still win over pending
  for (const conclusion of ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']) {
    assert.equal(rollupState([run('COMPLETED', 'STALE'), run('COMPLETED', conclusion)]), 'FAILURE', conclusion);
  }
  assert.equal(rollupState([run('COMPLETED', 'STALE'), ctx('ci', 'ERROR')]), 'FAILURE');
});

test('contextsState never passes a check list that was not read in full', () => {
  const run = (conclusion) => ({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion });
  const passing = Array.from({ length: 100 }, () => run('SUCCESS'));
  // Every context read: the rollup as usual
  assert.equal(contextsState({ totalCount: 100, nodes: passing }), 'SUCCESS');
  // A full page without totalCount may be truncated: fail closed
  assert.equal(contextsState({ nodes: passing }), 'PENDING');
  // A short page without totalCount is complete
  assert.equal(contextsState({ nodes: passing.slice(0, 99) }), 'SUCCESS');
  // GitHub saying another page follows wins over a stale count
  assert.equal(contextsState({ totalCount: 100, nodes: passing, pageInfo: { hasNextPage: true, endCursor: 'c' } }), 'PENDING');
  // A 101st context was not read and may have failed
  assert.equal(contextsState({ totalCount: 101, nodes: passing }), 'PENDING');
  // A failure among the read contexts still wins
  assert.equal(contextsState({ totalCount: 101, nodes: [...passing.slice(1), run('FAILURE')] }), 'FAILURE');
  // Only our own status read, more unread: not "no checks"
  assert.equal(contextsState({ totalCount: 2, nodes: [{ __typename: 'StatusContext', context: MERGE_POLICY_CONTEXT, state: 'SUCCESS' }] }), 'PENDING');
  assert.equal(contextsState(undefined), null);
  assert.equal(contextsUnread(undefined), false);
  assert.equal(contextsUnread({ nodes: [] }), false);
});

test('fetchSnapshot and freshPullRequest page check contexts past the first 100 by commit', async () => {
  const run = (conclusion) => ({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion });
  const first = { totalCount: 150, pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: Array.from({ length: 100 }, () => run('SUCCESS')) };
  let rest = Array.from({ length: 50 }, () => run('SUCCESS'));
  const stub = stubOctokit({
    graphql: ({ number, oid, cursor }) => {
      if (oid) {
        assert.equal(oid, 'h1');
        assert.equal(cursor, 'c1');
        return { repository: { object: { statusCheckRollup: { contexts: { totalCount: 150, pageInfo: { hasNextPage: false, endCursor: 'c2' }, nodes: rest } } } } };
      }
      return number
        ? { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: 'h1', statusCheckRollup: { contexts: first } } }] } } } }
        : {
            repository: {
              pausedIssues: { nodes: [] },
              pullRequests: {
                nodes: [{ number: 3, author: { login: OWNER }, commits: { nodes: [{ commit: { oid: 'h1', statusCheckRollup: { contexts: first } } }] } }],
                pageInfo: { hasNextPage: false, endCursor: null }
              }
            }
          };
    }
  });
  stub.octokit.rest.pulls = { get: async () => ({ data: { number: 3, state: 'open', head: { sha: 'h1' }, labels: [], mergeable: true, mergeable_state: 'clean' } }) };
  const github = new PrMaintGitHub(stub.octokit);

  // All 150 read: a healthy matrix build is not held back
  assert.equal((await github.fetchSnapshot(OWNER, 'demo')).prs[0].checks, 'SUCCESS');
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, 'SUCCESS');
  const queries = stub.calls.filter(c => c.name === 'graphql').map(c => c.query);
  assert.equal(queries.length, 4, 'one extra page per read');
  for (const query of [queries[0], queries[2]]) assert.match(query, /contexts\(first: 100\) \{\s+totalCount\s+pageInfo \{ hasNextPage endCursor \}\s+nodes/);
  for (const query of [queries[1], queries[3]]) assert.match(query, /contexts\(first: 100, after: \$cursor\)/);

  // A failure on the second page is seen
  rest = [...rest.slice(1), run('FAILURE')];
  assert.equal((await github.fetchSnapshot(OWNER, 'demo')).prs[0].checks, 'FAILURE');
  assert.equal((await github.freshPullRequest(OWNER, 'demo', 3, { checks: true })).checks, 'FAILURE');
});

test('readAllContexts stops at the page cap or a failure and warns when checks stay unread', async (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const run = (conclusion) => ({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion });
  const page = (n, conclusion = 'SUCCESS') => ({ totalCount: 5000, pageInfo: { hasNextPage: true, endCursor: `c${n}` }, nodes: Array.from({ length: 100 }, () => run(conclusion)) });
  let n = 0;
  const stub = stubOctokit({ graphql: () => ({ repository: { object: { statusCheckRollup: { contexts: page(++n) } } } }) });
  const github = new PrMaintGitHub(stub.octokit);

  // 5,000 contexts: capped, held PENDING, and the hold is logged
  const capped = await github.readAllContexts(OWNER, 'demo', 3, 'h1', page(0));
  assert.equal(stub.calls.length, MAX_EXTRA_CONTEXT_PAGES);
  assert.equal(capped.nodes.length, 100 * (MAX_EXTRA_CONTEXT_PAGES + 1));
  assert.equal(contextsState(capped), 'PENDING');
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /demo#3 has 5000 check contexts, 1000 read; checks held as PENDING/);

  // A failure already read needs no more pages and no warning
  stub.calls.length = 0;
  const failed = page(0, 'FAILURE');
  assert.equal(await github.readAllContexts(OWNER, 'demo', 3, 'h1', failed), failed);
  assert.equal(stub.calls.length, 0);

  // A complete connection is returned as is
  const complete = { totalCount: 1, nodes: [run('SUCCESS')] };
  assert.equal(await github.readAllContexts(OWNER, 'demo', 3, 'h1', complete), complete);

  // More contexts but no cursor to page from (or no commit): held and logged
  const noCursor = { totalCount: 150, nodes: page(0).nodes };
  assert.equal(contextsState(await github.readAllContexts(OWNER, 'demo', 3, 'h1', noCursor)), 'PENDING');
  assert.equal(contextsState(await github.readAllContexts(OWNER, 'demo', 3, null, page(0))), 'PENDING');
  assert.equal(stub.calls.length, 0);
  assert.equal(warn.mock.callCount(), 3);
});
