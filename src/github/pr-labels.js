import logger from '../utils/logger.js';
import {
  MARKERS, MERGE_POLICY_CONTEXT, PAUSED, BABYSIT, NEEDS_HUMAN, CONFLICT_RESOLVED
} from '../core/policy.js';

export const DASHBOARD_TITLE = 'sdg: PR automation';

// Created on first act-mode run. Human-owned labels (babysit, the kill switch)
// are only created when missing, never recolored.
export const LABEL_DEFINITIONS = [
  { name: 'sdg:conflict', color: 'd93f0b', description: 'Lifecycle: resolving merge conflicts', managed: true },
  { name: 'sdg:fixing', color: 'fbca04', description: 'Lifecycle: addressing review findings or scorecard gaps', managed: true },
  { name: 'sdg:waiting', color: 'c5def5', description: 'Lifecycle: waiting on CI, re-review, quiet period or quarantine', managed: true },
  { name: 'sdg:ready', color: '0e8a16', description: 'Lifecycle: every merge gate passes', managed: true },
  { name: CONFLICT_RESOLVED, color: '5319e7', description: 'History: pr-maint resolved a conflict here, so merge quarantine applies', managed: true },
  { name: NEEDS_HUMAN, color: 'b60205', description: 'Escalated: reason and clearing condition are in the sdg status comment', managed: true },
  { name: BABYSIT, color: '1d76db', description: 'Priority hint: handled first with twice the per-PR budget', managed: false },
  { name: PAUSED, color: '000000', description: 'Kill switch: pr-maint ignores this PR, or everything when on the dashboard issue', managed: false }
];

// GitHub label names are unique case-insensitively, and ensureLabels keeps a
// label that already exists in another case (a human's "Automation-Paused")
// instead of renaming it, so PRs carry that spelling. Every rule compares the
// canonical names exactly, so a read label is mapped to its canonical name:
// otherwise the kill switch, needs-human and the lifecycle labels would be
// missed on such a repository. Labels pr-maint does not own pass through.
const CANONICAL_LABELS = new Map(LABEL_DEFINITIONS.map(({ name }) => [name.toLowerCase(), name]));

export function canonicalLabel(name) {
  return typeof name === 'string' ? CANONICAL_LABELS.get(name.toLowerCase()) ?? name : name;
}

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
// The conclusions a required status check accepts as passing. STALE (GitHub
// gave up on a check run) does not pass and needs a re-run, so it is pending,
// as is any conclusion or state this list does not know: an unknown value must
// never mark a PR ready or clear needs-human.
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

// The fields normalizePullRequest reads from a review thread, shared by the
// snapshot and the later-page query so every page is normalized alike
export const THREAD_FIELDS = `
  id
  isResolved
  opener: comments(first: 1) { nodes { author { login } } }
  latest: comments(last: 1) { nodes { id } }
`;

// Paused issues are fetched with every page, but only the first page's are read;
// past those 20, fetchSnapshot pages the rest with PAUSED_ISSUES_QUERY
const SNAPSHOT_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pausedIssues: issues(states: OPEN, labels: ["${PAUSED}"], first: 20) {
        nodes { number body }
        pageInfo { hasNextPage endCursor }
      }
      pullRequests(states: OPEN, first: 50, after: $cursor) {
        nodes {
          number
          isDraft
          isCrossRepository
          headRefName
          headRefOid
          baseRefName
          mergeable
          mergeStateStatus
          author { login }
          labels(first: 100) { totalCount nodes { name } }
          reviewThreads(first: 100) {
            totalCount
            nodes { ${THREAD_FIELDS} }
            pageInfo { hasNextPage endCursor }
          }
          reviews(last: 50) { nodes { id state author { login } } }
          commits(last: 1) {
            nodes {
              commit {
                oid
                statusCheckRollup {
                  contexts(first: 100) {
                    totalCount
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      __typename
                      ... on CheckRun { name status conclusion }
                      ... on StatusContext { context state }
                    }
                  }
                }
              }
            }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

// The labeled issues past the snapshot's first 20. The kill switch is the
// dashboard issue carrying the label, so it must be found wherever it sorts.
const PAUSED_ISSUES_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      issues(states: OPEN, labels: ["${PAUSED}"], first: 100, after: $cursor) {
        nodes { number body }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

const hasDashboardMarker = (issues) => (issues?.nodes || [])
  .some(issue => String(issue?.body || '').includes(MARKERS.dashboard));

// Check evidence for clearing needs-human, read right before the write
const FRESH_CHECKS_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: 100) {
                  totalCount
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    __typename
                    ... on CheckRun { name status conclusion }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

// The review threads after the snapshot's first page, for a PR that has more
// than 100: an unread thread could be unresolved or newly commented
const REVIEW_THREADS_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          nodes { ${THREAD_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

// The check contexts of one commit past the first page. A matrix build can
// run well over 100 checks; reading only the first 100 would hold every such
// PR at PENDING for good.
const MORE_CONTEXTS_QUERY = `
  query ($owner: String!, $repo: String!, $oid: GitObjectID!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      object(oid: $oid) {
        ... on Commit {
          statusCheckRollup {
            contexts(first: 100, after: $cursor) {
              totalCount
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on CheckRun { name status conclusion }
                ... on StatusContext { context state }
              }
            }
          }
        }
      }
    }
  }
`;

// Further thread pages read per PR at most (5,000 threads past the first 100);
// a PR beyond it is marked incomplete rather than read without end
export const MAX_THREAD_PAGES = 50;

// Pages read past the first per commit (1,000 contexts in all). Past that the
// rollup stays PENDING and a warning names the PR, so the hold is visible.
export const MAX_EXTRA_CONTEXT_PAGES = 9;

const PIN_ISSUE_MUTATION = `
  mutation ($issueId: ID!) {
    pinIssue(input: { issueId: $issueId }) { issue { number } }
  }
`;

const RESOLVE_THREAD_MUTATION = `
  mutation ($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
  }
`;

const sameLogin = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
// A deleted issue answers 410 Gone, a missing one 404
const isGone = (error) => error.status === 404 || error.status === 410;

// The issue or pull request number an issue comment belongs to, read from its
// issue_url (".../issues/<number>"); null when the URL is missing or malformed
export function commentIssueNumber(comment) {
  const match = /\/issues\/(\d+)$/.exec(String(comment?.issue_url ?? ''));
  return match ? Number(match[1]) : null;
}

// REST mergeability in the GraphQL vocabulary; null (not computed yet) is UNKNOWN
export function restMergeable(data) {
  const mergeable = data.mergeable === true ? 'MERGEABLE' : data.mergeable === false ? 'CONFLICTING' : 'UNKNOWN';
  return { mergeable, mergeStateStatus: String(data.mergeable_state || 'unknown').toUpperCase() };
}

// GitHub's own rollup counts our sdg/merge-policy status, so posting it would
// change the fingerprint and wake the next tick; this one leaves it out
export function rollupState(contexts = []) {
  const states = contexts
    .filter(c => c && c.context !== MERGE_POLICY_CONTEXT)
    .map(c => {
      const outcome = c.__typename === 'CheckRun'
        ? (c.status === 'COMPLETED' ? c.conclusion : null)
        : c.state;
      if (FAILED_CONCLUSIONS.has(outcome)) return 'FAILURE';
      return PASSING_CONCLUSIONS.has(outcome) ? 'SUCCESS' : 'PENDING';
    });
  if (states.length === 0) return null;
  if (states.includes('FAILURE')) return 'FAILURE';
  if (states.includes('PENDING')) return 'PENDING';
  return 'SUCCESS';
}

// The rollup of a statusCheckRollup.contexts connection. Only the first 100
// contexts are read, so on a PR with more (a large CI matrix) a failing check
// past them would go unseen and the rest would read as SUCCESS, marking the PR
// ready or clearing tests-red. Unread contexts fail closed: FAILURE when a read
// one failed, PENDING otherwise.
export function contextsState(connection) {
  const state = rollupState(connection?.nodes || []);
  return contextsUnread(connection) && state !== 'FAILURE' ? 'PENDING' : state;
}

// Both queries read contexts 100 at a time
export const CONTEXTS_PAGE_SIZE = 100;

// True when the connection may hold contexts that were not read: GitHub
// reports more than were read, or says another page follows. Without a
// totalCount (the selection was dropped, or GitHub left it out) a full page
// cannot be told apart from a truncated one, so it counts as unread; a short
// page without one is complete.
export function contextsUnread(connection) {
  const read = connection?.nodes?.length || 0;
  const total = connection?.totalCount;
  if (connection?.pageInfo?.hasNextPage === true) return true;
  if (Number.isInteger(total)) return total > read;
  return read >= CONTEXTS_PAGE_SIZE;
}

// Our own status on this head, so a re-run (or a lost ledger) never posts it twice
export function mergePolicyState(contexts = []) {
  return contexts.find(c => c?.context === MERGE_POLICY_CONTEXT)?.state || null;
}

// How many review threads the PR has. Only the first (oldest) 100 are read, so
// on a longer PR the newest threads are unseen; the count lets the fingerprint
// wake on a thread added past them and the status line say they were not
// read. A response without totalCount is complete.
export function reviewThreadCount(connection) {
  const read = connection?.nodes?.length || 0;
  const total = connection?.totalCount;
  return Number.isInteger(total) && total > read ? total : read;
}

// Threads past the first 100 the snapshot reads. Those are the newest, so
// without this count a new thread or an unresolved one there would neither
// wake the PR nor show in its status comment. A response without totalCount
// is treated as complete.
export function unreadCount(connection) {
  return reviewThreadCount(connection) - (connection?.nodes?.length || 0);
}

// False when the PR carries more labels than the snapshot read, so a label past
// them (automation-paused, needs-human, a lifecycle label) may be unseen. A
// response without totalCount is complete.
export function labelsComplete(connection) {
  const total = connection?.totalCount;
  return !(Number.isInteger(total) && total > (connection?.nodes || []).length);
}

// `contexts` replaces the node's own check connection (fetchSnapshot passes
// the one it read in full)
export function normalizePullRequest(node, { contexts: completed } = {}) {
  const connection = completed ?? node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const contexts = connection?.nodes || [];
  return {
    number: node.number,
    isDraft: Boolean(node.isDraft),
    isCrossRepository: Boolean(node.isCrossRepository),
    headRefName: node.headRefName,
    headRefOid: node.headRefOid,
    baseRefName: node.baseRefName,
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    author: node.author?.login || null,
    labels: (node.labels?.nodes || []).map(l => canonicalLabel(l.name)),
    labelsComplete: labelsComplete(node.labels),
    // Set when a later page of review threads could not be read: the list is
    // partial, so decide() holds the PR instead of judging it on what was read
    threadsIncomplete: Boolean(node.reviewThreadsIncomplete),
    reviewThreads: (node.reviewThreads?.nodes || []).map(t => ({
      id: t.id,
      isResolved: Boolean(t.isResolved),
      author: t.opener?.nodes?.[0]?.author?.login || null,
      lastCommentId: t.latest?.nodes?.[0]?.id || null
    })),
    reviewThreadCount: reviewThreadCount(node.reviewThreads),
    reviewThreadsUnread: unreadCount(node.reviewThreads),
    reviews: (node.reviews?.nodes || []).map(r => ({ id: r.id, state: r.state, author: r.author?.login || null })),
    checks: contextsState(connection),
    mergePolicy: mergePolicyState(contexts)
  };
}

// Every GitHub read and write pr-maint makes. Writes return { written: n }
// (0 when GitHub already had the content) so callers can count real writes.
export class PrMaintGitHub {
  constructor(octokit) {
    this.octokit = octokit;
    this.login = null;
  }

  async whoami() {
    const { data } = await this.octokit.rest.users.getAuthenticated();
    this.login = data.login;
    return data.login;
  }

  // One query (paginated by 50 PRs) for everything decide() reads
  async fetchSnapshot(owner, repo) {
    const prs = [];
    let paused = false;
    let cursor = null;
    let first = true;
    do {
      const data = await this.octokit.graphql(SNAPSHOT_QUERY, { owner, repo, cursor });
      const repository = data.repository;
      if (first) {
        paused = hasDashboardMarker(repository.pausedIssues) || await this.pausedPastFirstPage(owner, repo, repository.pausedIssues);
        first = false;
      }
      for (const node of repository.pullRequests.nodes) {
        await this.readRemainingThreads(owner, repo, node);
        const commit = node.commits?.nodes?.[0]?.commit;
        const contexts = await this.readAllContexts(owner, repo, node.number, commit?.oid, commit?.statusCheckRollup?.contexts);
        prs.push(normalizePullRequest(node, { contexts }));
      }
      cursor = repository.pullRequests.pageInfo.hasNextPage ? repository.pullRequests.pageInfo.endCursor : null;
    } while (cursor);
    return { owner, repo, paused, prs: prs.sort((a, b) => a.number - b.number) };
  }

  // Appends the review threads past the first page to a snapshot node, so the
  // fingerprint, the unresolved-thread count and the thread ownership check see
  // every thread. Costs one query per further 100 threads, only on such PRs.
  async readRemainingThreads(owner, repo, node) {
    const threads = node.reviewThreads;
    let cursor = threads?.pageInfo?.hasNextPage ? threads.pageInfo.endCursor : null;
    const seen = new Set();
    while (cursor) {
      // A cursor that repeats (a malformed response) or a PR past the page cap
      // would loop on: stop, and mark the list partial so decide() holds it
      if (seen.has(cursor) || seen.size >= MAX_THREAD_PAGES) {
        logger.warn('pr-maint review threads not fully read', { repo: `${owner}/${repo}`, pr: node.number, pages: seen.size });
        node.reviewThreadsIncomplete = true;
        return;
      }
      seen.add(cursor);
      const data = await this.octokit.graphql(REVIEW_THREADS_QUERY, { owner, repo, number: node.number, cursor });
      const page = data.repository?.pullRequest?.reviewThreads;
      // Gone since the snapshot page (deleted, or no longer visible): the list
      // is partial, so the PR is marked and decide() plans nothing for it
      if (!page) {
        node.reviewThreadsIncomplete = true;
        return;
      }
      threads.nodes = [...(threads.nodes || []), ...(page.nodes || [])];
      cursor = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    }
  }

  // With more than 20 open issues labeled automation-paused, the dashboard can
  // sort past the snapshot's page; reading only that page would keep writing
  // while the kill switch is on. Pages the rest until the dashboard is found.
  async pausedPastFirstPage(owner, repo, firstPage) {
    let pageInfo = firstPage?.pageInfo;
    while (pageInfo?.hasNextPage && pageInfo.endCursor) {
      const data = await this.octokit.graphql(PAUSED_ISSUES_QUERY, { owner, repo, cursor: pageInfo.endCursor });
      const issues = data.repository?.issues;
      if (hasDashboardMarker(issues)) return true;
      pageInfo = issues?.pageInfo;
    }
    return false;
  }

  // The head pin: re-read right before a write. Mergeability comes with it;
  // `checks` also reads the check rollup (only clearing needs-human needs it),
  // failing closed to null when it belongs to another head.
  async freshPullRequest(owner, repo, number, { checks = false } = {}) {
    const { data } = await this.octokit.rest.pulls.get({ owner, repo, pull_number: number });
    const fresh = {
      number: data.number,
      state: String(data.state).toUpperCase(),
      headRefOid: data.head?.sha || null,
      labels: (data.labels || []).map(l => canonicalLabel(typeof l === 'string' ? l : l.name)),
      ...restMergeable(data)
    };
    if (checks) {
      const result = await this.octokit.graphql(FRESH_CHECKS_QUERY, { owner, repo, number });
      const commit = result.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
      fresh.checks = commit && commit.oid === fresh.headRefOid
        ? contextsState(await this.readAllContexts(owner, repo, number, commit.oid, commit.statusCheckRollup?.contexts))
        : null;
    }
    return fresh;
  }

  // The commit's check contexts read past the first page, at most
  // MAX_EXTRA_CONTEXT_PAGES more. Returns the connection unchanged when it is
  // complete or a read context already failed (FAILURE wins either way); when
  // contexts are still unread after the cap, or GitHub gave no cursor to page
  // from, logs a warning so the PENDING hold is not silent.
  async readAllContexts(owner, repo, number, oid, connection) {
    if (!contextsUnread(connection) || rollupState(connection.nodes || []) === 'FAILURE') return connection;
    const nodes = [...(connection.nodes || [])];
    let { totalCount } = connection;
    let pageInfo = connection.pageInfo;
    let pages = 0;
    while (oid && pageInfo?.hasNextPage && pageInfo.endCursor && pages < MAX_EXTRA_CONTEXT_PAGES) {
      const data = await this.octokit.graphql(MORE_CONTEXTS_QUERY, { owner, repo, oid, cursor: pageInfo.endCursor });
      const page = data.repository?.object?.statusCheckRollup?.contexts;
      pages++;
      if (!page) { pageInfo = null; break; }
      nodes.push(...(page.nodes || []));
      if (Number.isInteger(page.totalCount)) totalCount = page.totalCount;
      pageInfo = page.pageInfo;
      if (rollupState(nodes) === 'FAILURE') break;
    }
    const read = { ...connection, nodes, pageInfo };
    // No count given, but GitHub said the last page was read: the list is the count
    read.totalCount = Number.isInteger(totalCount) ? totalCount : (pageInfo?.hasNextPage === false ? nodes.length : undefined);
    if (contextsUnread(read) && rollupState(nodes) !== 'FAILURE') {
      logger.warn(`pr-maint: ${owner}/${repo}#${number} has ${totalCount ?? 'an unknown number of'} check contexts, ${nodes.length} read; checks held as PENDING`);
    }
    return read;
  }

  // Creates missing labels and repairs drifted managed ones; zero writes once
  // in place. `write(what, fn)` admits each write (false stops the setup, so
  // `complete` is false and it is retried later).
  async ensureLabels(owner, repo, { write = async (what, fn) => { await fn(); return true; } } = {}) {
    const existing = await this.octokit.paginate(this.octokit.rest.issues.listLabelsForRepo, { owner, repo, per_page: 100 });
    const byName = new Map(existing.map(l => [l.name.toLowerCase(), l]));
    let written = 0;
    for (const { name, color, description, managed } of LABEL_DEFINITIONS) {
      const current = byName.get(name.toLowerCase());
      let op = null;
      if (!current) {
        op = [`create label ${name}`, () => this.octokit.rest.issues.createLabel({ owner, repo, name, color, description })];
      } else if (managed && (current.color?.toLowerCase() !== color || (current.description || '') !== description)) {
        op = [`repair label ${name}`, () => this.octokit.rest.issues.updateLabel({ owner, repo, name: current.name, color, description })];
      }
      if (!op) continue;
      if (!(await write(...op))) return { written, complete: false };
      written++;
    }
    return { written, complete: true };
  }

  async addLabel(owner, repo, number, label) {
    await this.octokit.rest.issues.addLabels({ owner, repo, issue_number: number, labels: [label] });
    return { written: 1 };
  }

  async removeLabel(owner, repo, number, label) {
    try {
      await this.octokit.rest.issues.removeLabel({ owner, repo, issue_number: number, name: label });
      return { written: 1 };
    } catch (error) {
      if (error.status === 404) return { written: 0 };
      throw error;
    }
  }

  // Only comments we wrote count: anyone can paste a marker
  isOurs(item, marker) {
    return String(item?.body || '').includes(marker) && sameLogin(item?.user?.login, this.login);
  }

  // One sticky comment per PR, edited only when its body changed. The cached
  // id comes from the ledger, not GitHub: comment ids are repository-wide, so
  // a stale or mismatched entry could name our sticky on another pull request,
  // and editing it would overwrite that PR's status. It is used only when the
  // comment is on this pull request; otherwise the comments are listed.
  async upsertSticky(owner, repo, number, body, { commentId = null } = {}) {
    let existing = null;
    if (commentId) {
      try {
        const { data } = await this.octokit.rest.issues.getComment({ owner, repo, comment_id: commentId });
        if (this.isOurs(data, MARKERS.status) && commentIssueNumber(data) === Number(number)) existing = data;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    if (!existing) {
      const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
        owner, repo, issue_number: number, per_page: 100
      });
      existing = comments.find(c => this.isOurs(c, MARKERS.status)) || null;
    }
    if (existing && existing.body === body) return { written: 0, id: existing.id };
    if (existing) {
      await this.octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
      return { written: 1, id: existing.id };
    }
    const { data } = await this.octokit.rest.issues.createComment({ owner, repo, issue_number: number, body });
    return { written: 1, id: data.id };
  }

  // The known dashboard issue, or null when it was deleted, closed, or is not
  // ours (marker and author) any more
  async readDashboard(owner, repo, number) {
    if (!number) return null;
    try {
      const { data } = await this.octokit.rest.issues.get({ owner, repo, issue_number: number });
      return data.state === 'open' && !data.pull_request && this.isOurs(data, MARKERS.dashboard) ? data : null;
    } catch (error) {
      if (isGone(error)) return null;
      throw error;
    }
  }

  // One pinned dashboard issue, found by its marker, edited only on change
  async upsertDashboard(owner, repo, body, { number = null, pin = true } = {}) {
    let existing = await this.readDashboard(owner, repo, number);
    if (!existing) {
      const issues = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
        owner, repo, state: 'open', creator: this.login, per_page: 100
      });
      existing = issues.find(issue => !issue.pull_request && this.isOurs(issue, MARKERS.dashboard)) || null;
    }
    if (existing && existing.body === body) return { written: 0, number: existing.number };
    if (existing) {
      await this.octokit.rest.issues.update({ owner, repo, issue_number: existing.number, body });
      return { written: 1, number: existing.number };
    }

    const { data } = await this.octokit.rest.issues.create({ owner, repo, title: DASHBOARD_TITLE, body });
    if (!pin) return { written: 1, number: data.number };
    try {
      await this.octokit.graphql(PIN_ISSUE_MUTATION, { issueId: data.node_id });
      return { written: 2, number: data.number };
    } catch (error) {
      // An unpinned dashboard still works; the owner can pin it by hand
      logger.warn('Failed to pin the dashboard issue', { owner, repo, number: data.number, error: error.message });
      return { written: 1, number: data.number };
    }
  }

  async postStatus(owner, repo, sha, { state, description }) {
    await this.octokit.rest.repos.createCommitStatus({
      owner, repo, sha, state, context: MERGE_POLICY_CONTEXT, description
    });
    return { written: 1 };
  }

  async resolveThread(threadId) {
    await this.octokit.graphql(RESOLVE_THREAD_MUTATION, { threadId });
    return { written: 1 };
  }
}
