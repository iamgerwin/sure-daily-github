import { createOctokit } from './octokit.js';
import logger from '../utils/logger.js';

// The contents API 404s on empty path segments ("a//b.md"), which a configured
// path with a trailing or doubled slash would otherwise produce for every commit
export function normalizeRepoPath(filePath) {
  const segments = String(filePath ?? '').split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new Error(`Invalid repository file path: "${filePath}"`);
  }
  if (segments.some(segment => segment === '.' || segment === '..')) {
    throw new Error(`Repository file path must not contain "." or ".." segments: "${filePath}"`);
  }
  return segments.join('/');
}

// The message for a failed commit or issue write. GitHub answers a write to a
// repository the token cannot see with a bare 404 "Not Found" (it never
// confirms that a private repository exists), and a write the token has no
// permission for with a 403 "Resource not accessible by ...". Printed as is,
// the run summary reads "owner/repo: Not Found - https://docs.github.com/...",
// which looks like a typo in the config rather than a token problem, so these
// two get a note on what to check. `permission` names the fine-grained
// permission the write needs; `target` names what may be missing. Any other
// error (a validation failure, a rate limit) is returned unchanged.
export function writeErrorMessage(error, permission, target = 'the repository') {
  const message = String(error?.message ?? error);
  if (error?.status === 404 && /^Not Found\b/.test(message)) {
    return `${message} (${target} does not exist or the token cannot access it; a fine-grained token must include this repository with ${permission})`;
  }
  if (error?.status === 403 && /resource not accessible/i.test(message)) {
    return `${message} (the token needs ${permission} on this repository)`;
  }
  return message;
}

// The error for a failed validate() (or advanced issue handler init). The bare
// "GitHub authentication failed" is all `run` and `fix-conflicts` print, so it
// carries the reason: a revoked token, a timeout and a rate limit need
// different fixes. Same format as babysit's authentication error.
export function authFailureMessage(result) {
  return `GitHub authentication failed: ${result?.error || 'unknown error'}`;
}

const OPEN_PULL_REQUESTS_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(states: OPEN, first: 100, after: $cursor) {
        nodes {
          number
          headRefName
          headRefOid
          baseRefName
          isCrossRepository
          mergeable
          mergeStateStatus
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

class GitHubClient {
  constructor(token) {
    if (!token) {
      throw new Error('GitHub token is required');
    }

    // Rate limit and transient failure retries are handled by createOctokit
    this.octokit = createOctokit({ auth: token });

    this.authenticated = false;
  }

  async validate() {
    try {
      const { data } = await this.octokit.rest.users.getAuthenticated();
      this.authenticated = true;
      logger.info('GitHub authentication successful', { user: data.login });
      return { success: true, user: data.login, id: data.id };
    } catch (error) {
      logger.error('GitHub authentication failed', { error: error.message });
      return { success: false, error: error.message };
    }
  }

  // Without a branch, the contents API reads from and writes to the repository's
  // default branch, so repos whose default is not "main" still work unconfigured
  async getFile(owner, repo, path, branch = null) {
    try {
      path = normalizeRepoPath(path);
      const params = { owner, repo, path };
      if (branch) params.ref = branch;
      const { data } = await this.octokit.rest.repos.getContent(params);
      return { success: true, data };
    } catch (error) {
      if (error.status === 404) {
        return { success: false, notFound: true };
      }
      logger.error('Failed to get file', { owner, repo, path, error: error.message });
      return { success: false, error: error.message };
    }
  }

  async createOrUpdateFile(owner, repo, path, content, message, branch = null) {
    try {
      path = normalizeRepoPath(path);

      // Check if file exists
      const existingFile = await this.getFile(owner, repo, path, branch);
      // Only a 404 means "create"; writing without a sha after any other lookup
      // failure would hide the real cause behind a misleading 422 from the API
      if (!existingFile.success && !existingFile.notFound) {
        throw new Error(`Could not check whether ${path} exists: ${existingFile.error}`);
      }
      // The contents API lists a directory as an array (and reports symlinks and
      // submodules by type); writing there without a file sha only earns an
      // unexplained 422, so name the real problem instead
      if (existingFile.success) {
        const { data } = existingFile;
        const type = Array.isArray(data) ? 'dir' : data?.type;
        if (type && type !== 'file') {
          throw new Error(`Cannot write ${path}: it is an existing ${type === 'dir' ? 'directory' : type}, not a file`);
        }
      }

      const params = {
        owner,
        repo,
        path,
        message,
        content: Buffer.from(content).toString('base64')
      };
      if (branch) params.branch = branch;

      // If file exists, include sha for update
      if (existingFile.success && existingFile.data.sha) {
        params.sha = existingFile.data.sha;
      }

      const { data } = await this.octokit.rest.repos.createOrUpdateFileContents(params);

      logger.info('File committed successfully', {
        owner,
        repo,
        path,
        sha: data.commit.sha
      });

      return { success: true, data };
    } catch (error) {
      // The lookup above reads a 404 as "create", so a repository the token
      // cannot see (or a missing branch) first fails here, on the write
      const message = writeErrorMessage(error, 'Contents: Read and write', 'the repository or branch');
      logger.error('Failed to create/update file', {
        owner,
        repo,
        path,
        error: message
      });
      return { success: false, error: message };
    }
  }

  // REST pull listings omit mergeability, which would cost one extra request
  // per PR; GraphQL returns it for a whole page at once
  // `shouldContinue` is checked before each page after the first; when it
  // stops pagination, the pages already fetched are returned with timedOut
  async listOpenPullRequests(owner, repo, { shouldContinue } = {}) {
    try {
      const pulls = [];
      let cursor = null;
      do {
        if (cursor && shouldContinue && !shouldContinue()) {
          return { success: true, data: pulls, timedOut: true, error: 'scan budget exhausted' };
        }
        const data = await this.octokit.graphql(OPEN_PULL_REQUESTS_QUERY, { owner, repo, cursor });
        const page = data.repository.pullRequests;
        pulls.push(...page.nodes);
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor);
      return { success: true, data: pulls };
    } catch (error) {
      logger.error('Failed to list pull requests', { owner, repo, error: error.message });
      return { success: false, error: error.message };
    }
  }

  // Shared { success, data } / { success: false, error } wrapper for babysit calls
  async call(action, meta, fn) {
    try {
      return { success: true, data: await fn() };
    } catch (error) {
      logger.error(`Failed to ${action}`, { ...meta, error: error.message });
      return { success: false, error: error.message, status: error.status };
    }
  }

  async getAuthenticatedUser() {
    return this.call('get authenticated user', {}, async () => {
      const { data } = await this.octokit.rest.users.getAuthenticated();
      return { login: data.login, id: data.id };
    });
  }

  // The issues API filters by label server-side; pull requests are the issues
  // that carry a `pull_request` key
  async listLabeledPullRequests(owner, repo, label) {
    return this.call('list labeled pull requests', { owner, repo, label }, async () => {
      const issues = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
        owner, repo, state: 'open', labels: label, per_page: 100
      });
      return issues.filter(issue => issue.pull_request);
    });
  }

  async getPullRequest(owner, repo, number) {
    return this.call('get pull request', { owner, repo, number }, async () => {
      const { data } = await this.octokit.rest.pulls.get({ owner, repo, pull_number: number });
      return data;
    });
  }

  async listReviewComments(owner, repo, number) {
    return this.call('list review comments', { owner, repo, number }, () =>
      this.octokit.paginate(this.octokit.rest.pulls.listReviewComments, { owner, repo, pull_number: number, per_page: 100 }));
  }

  async listReviews(owner, repo, number) {
    return this.call('list reviews', { owner, repo, number }, () =>
      this.octokit.paginate(this.octokit.rest.pulls.listReviews, { owner, repo, pull_number: number, per_page: 100 }));
  }

  async listIssueComments(owner, repo, number) {
    return this.call('list issue comments', { owner, repo, number }, () =>
      this.octokit.paginate(this.octokit.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 }));
  }

  // GitHub only accepts replies to the top-level comment of a review thread
  async replyToReviewComment(owner, repo, number, commentId, body) {
    return this.call('reply to review comment', { owner, repo, number, commentId }, async () => {
      const { data } = await this.octokit.rest.pulls.createReplyForReviewComment({
        owner, repo, pull_number: number, comment_id: commentId, body
      });
      return data;
    });
  }

  async createIssueComment(owner, repo, number, body) {
    return this.call('create issue comment', { owner, repo, number }, async () => {
      const { data } = await this.octokit.rest.issues.createComment({ owner, repo, issue_number: number, body });
      return data;
    });
  }
}

export default GitHubClient;
