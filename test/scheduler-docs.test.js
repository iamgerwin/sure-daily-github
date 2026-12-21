import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'ghp_test';

const { default: GitHubClient } = await import('../src/github/client.js');
const { default: IssueHandler } = await import('../src/github/issue-handler.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const schedulerDoc = () => fs.readFileSync(path.join(root, 'docs/SCHEDULER.md'), 'utf8');

function rateLimitSection() {
  const section = schedulerDoc().split('\n## Rate Limits\n')[1]?.split('\n## ')[0];
  assert.ok(section, 'docs/SCHEDULER.md should have a Rate Limits section');
  return section;
}

// A fake octokit that counts every request the client sends
function countingOctokit({ existingSha = null } = {}) {
  const calls = [];
  const record = (name, result) => async (params) => {
    calls.push(name);
    if (typeof result === 'function') return result(params);
    return result;
  };
  return {
    calls,
    octokit: {
      rest: {
        users: { getAuthenticated: record('users.getAuthenticated', { data: { login: 'me', id: 1 } }) },
        repos: {
          getContent: record('repos.getContent', () => {
            if (existingSha) return { data: { type: 'file', sha: existingSha } };
            throw Object.assign(new Error('Not Found'), { status: 404 });
          }),
          createOrUpdateFileContents: record('repos.createOrUpdateFileContents', { data: { commit: { sha: 'abc' } } })
        },
        issues: {
          create: record('issues.create', { data: { number: 7, html_url: 'https://github.com/me/demo/issues/7', title: 't' } })
        }
      }
    }
  };
}

test('an execution authenticates with one request, as docs/SCHEDULER.md says', async () => {
  const client = new GitHubClient('ghp_test');
  const fake = countingOctokit();
  client.octokit = fake.octokit;

  assert.equal((await client.validate()).success, true);
  assert.deepEqual(fake.calls, ['users.getAuthenticated']);
  assert.match(rateLimitSection(), /\*\*1 request per execution\*\* to authenticate/);
});

for (const existingSha of [null, 'deadbeef']) {
  test(`a commit to ${existingSha ? 'an existing' : 'a new'} file costs two requests, as docs/SCHEDULER.md says`, async () => {
    const client = new GitHubClient('ghp_test');
    const fake = countingOctokit({ existingSha });
    client.octokit = fake.octokit;

    const result = await client.createOrUpdateFile('me', 'demo', 'daily-updates/2026-12-11.md', 'x', 'docs: update');
    assert.equal(result.success, true);
    assert.deepEqual(fake.calls, ['repos.getContent', 'repos.createOrUpdateFileContents']);
    assert.match(rateLimitSection(), /\*\*2 requests per commit\*\*/);
  });
}

test('an issue costs one request, as docs/SCHEDULER.md says', async () => {
  const handler = new IssueHandler('ghp_test');
  const fake = countingOctokit();
  handler.client.octokit = fake.octokit;

  const result = await handler.createIssue('me', 'demo', 'title', 'body', ['automated']);
  assert.equal(result.success, true);
  assert.deepEqual(fake.calls, ['issues.create']);
  assert.match(rateLimitSection(), /\*\*1 request per issue\*\*/);
});

// The section once claimed ~10 requests per repository and derived "safe
// intervals" from it; no code path sends that many for one commit or issue
test('docs/SCHEDULER.md drops the old per-repository request estimate', () => {
  const section = rateLimitSection();
  assert.doesNotMatch(section, /~10 requests/);
  assert.doesNotMatch(section, /Safe intervals/i);
});

test('the worked example in docs/SCHEDULER.md adds up', () => {
  const match = rateLimitSection().match(/(\d+) repositories with a `dailyTarget` of (\d+) in commit mode on a `\*\/(\d+)` schedule send about (\d+) \+ (\d+) = (\d+) requests a day/);
  assert.ok(match, 'the Rate Limits section should keep its worked example');
  const [, repos, target, everyMinutes, runs, writes, total] = match.map(Number);
  assert.equal(runs, (24 * 60) / everyMinutes);
  assert.equal(writes, repos * target * 2);
  assert.equal(total, runs + writes);
});

// The startup line users are told to look for must carry the keys the
// scheduler really logs, in the order it logs them
test('the Scheduler started log line in docs/SCHEDULER.md matches what the scheduler logs', () => {
  const source = fs.readFileSync(path.join(root, 'src/core/scheduler.js'), 'utf8');
  const logged = source.match(/logger\.info\('Scheduler started', \{([\s\S]*?)\n\s*\}\);/)?.[1];
  assert.ok(logged, 'scheduler.js should log Scheduler started');
  const loggedKeys = [...logged.matchAll(/^\s*(\w+):/gm)].map(m => m[1]);

  const documented = schedulerDoc().match(/`\[INFO\] Scheduler started (\{.*\})`/)?.[1];
  assert.ok(documented, 'docs/SCHEDULER.md should quote the Scheduler started line');
  assert.deepEqual(Object.keys(JSON.parse(documented)), loggedKeys);
});
