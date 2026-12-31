import GitHubClient, { normalizeRepoPath, authFailureMessage } from './client.js';
import state from '../utils/state.js';
import logger from '../utils/logger.js';
import randomizer from '../utils/randomizer.js';
import { getTemplateDateParts } from '../utils/template-date.js';
import { RUN_LOCK_LOST_ERROR } from '../utils/run-lock.js';

class CommitHandler {
  // Without a token only the local-state methods (getStatus) are usable
  constructor(token) {
    this.client = token ? new GitHubClient(token) : null;
    // Set by the executor: true once the run lock was lost to another process
    this.lockLost = null;
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async init() {
    if (!this.client) {
      throw new Error('GitHub token is required');
    }
    const result = await this.client.validate();
    if (!result.success) {
      throw new Error(authFailureMessage(result));
    }
    return result;
  }

  // ${repo} and ${owner} are filled when the repository name and owner are
  // given, as in commit messages
  generateContent(template, timezone = 'UTC', now = new Date(), repo = null, owner = null) {
    const { date, time, timestamp } = getTemplateDateParts(timezone, now);

    const content = template.body || `# Daily Update\n\nProgress update for ${date}`;

    const rendered = content
      .replace(/\$\{date\}/g, date)
      .replace(/\$\{time\}/g, time)
      .replace(/\$\{timestamp\}/g, timestamp);
    const withRepo = repo ? rendered.replace(/\$\{repo\}/g, () => repo) : rendered;
    return owner ? withRepo.replace(/\$\{owner\}/g, () => owner) : withRepo;
  }

  // Supports the same ${date}, ${time} and ${timestamp} placeholders as the
  // content template, plus ${repo} and (when given) ${owner}
  generateCommitMessage(template, repo, timezone = 'UTC', now = new Date(), owner = null) {
    const { date, time, timestamp } = getTemplateDateParts(timezone, now);
    const message = template || `docs: daily update ${date}`;

    const rendered = message
      .replace(/\$\{date\}/g, date)
      .replace(/\$\{time\}/g, time)
      .replace(/\$\{timestamp\}/g, timestamp)
      .replace(/\$\{repo\}/g, repo);
    return owner ? rendered.replace(/\$\{owner\}/g, () => owner) : rendered;
  }

  generateFilePath(basePath, repo, timezone = 'UTC', now = new Date()) {
    const { date } = getTemplateDateParts(timezone, now);
    const timestamp = now.getTime();

    // Create unique filename with date and timestamp
    return `${basePath}/${date}-${timestamp}.md`;
  }

  // The config loader normalizes dailyTarget to { min, max }; state limits need a
  // number, so a real range resolves to today's rolled target for the repository
  resolveDailyTarget({ owner, repo, dailyTarget }, timezone = 'UTC', now = new Date()) {
    if (dailyTarget && typeof dailyTarget === 'object') {
      return state.getDailyTarget(owner, repo, dailyTarget, timezone, now);
    }
    return dailyTarget || 1;
  }

  async createDailyCommit(repoConfig, contentTemplate, dryRun = false, timezone = 'UTC', now = new Date()) {
    const { owner, repo, branch, path: basePath, commitMessage } = repoConfig;

    try {
      // Check, date and count the commit from the same clock reading: counting it
      // after the API call could land a 23:59:59 commit in the next day's window
      const target = this.resolveDailyTarget(repoConfig, timezone, now);
      if (!state.isCommitNeeded(owner, repo, target, timezone, now)) {
        logger.info('Daily target already met', { owner, repo, target });
        return { success: true, skipped: true, reason: 'target_met' };
      }

      const content = this.generateContent(contentTemplate, timezone, now, repo, owner);
      const message = this.generateCommitMessage(commitMessage, repo, timezone, now, owner);
      const filePath = this.generateFilePath(basePath, repo, timezone, now);

      // Rendered like a real run, so a dry run shows the file and message a
      // commit would get (as advanced issue mode shows its title and labels).
      // The path is normalized as the contents API call does, so a path a real
      // run would reject fails the dry run too.
      if (dryRun) {
        const preview = { path: normalizeRepoPath(filePath), message };
        logger.info('[DRY RUN] Would create commit', { owner, repo, branch, ...preview });
        return { success: true, dryRun: true, preview };
      }

      // A run whose lock was taken over shares the state file with the new
      // holder, so a commit made now could repeat one that run makes
      if (this.lockLost?.()) {
        logger.error('Run lock lost, not creating commit', { owner, repo });
        return { success: false, lockLost: true, error: RUN_LOCK_LOST_ERROR };
      }

      // Fail before the API call: an uncounted commit would be repeated every run
      state.assertWritable();

      // Create commit
      const result = await this.client.createOrUpdateFile(
        owner,
        repo,
        filePath,
        content,
        message,
        branch
      );

      if (result.success) {
        state.recordCommit(owner, repo, timezone, now);
        logger.info('Daily commit created', {
          owner,
          repo,
          path: filePath,
          sha: result.data.commit.sha
        });
      }

      return result;
    } catch (error) {
      logger.error('Failed to create daily commit', {
        owner,
        repo,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  async processRepositories(repositories, contentTemplate, dryRun = false, config = {}) {
    const results = [];
    const timezone = config?.general?.timezone || 'UTC';
    const enabled = repositories.filter(repo => repo.enabled);

    // Apply repositorySelection only to repos that still need a commit today,
    // so maxPerExecution slots are not spent on repos whose target is met
    const ready = [];
    for (const repo of enabled) {
      const target = this.resolveDailyTarget(repo, timezone);
      if (state.isCommitNeeded(repo.owner, repo.repo, target, timezone)) {
        ready.push(repo);
      } else {
        logger.info('Daily target already met', { owner: repo.owner, repo: repo.repo, target });
        results.push({ owner: repo.owner, repo: repo.repo, success: true, skipped: true, reason: 'target_met' });
      }
    }

    const selected = randomizer.selectRepositories(ready, config?.repositorySelection, state, { dryRun, rotation: enabled });
    for (const repo of ready) {
      if (!selected.includes(repo)) {
        results.push({ owner: repo.owner, repo: repo.repo, success: true, skipped: true, reason: 'not_selected' });
      }
    }

    logger.info('Processing repositories', {
      total: repositories.length,
      ready: ready.length,
      selected: selected.length,
      strategy: config?.repositorySelection?.strategy || 'sequential'
    });

    for (const [index, repo] of selected.entries()) {
      const result = await this.createDailyCommit(repo, contentTemplate, dryRun, timezone);
      results.push({
        owner: repo.owner,
        repo: repo.repo,
        ...result
      });

      // Small delay to avoid rate limiting, only after a repo that called the
      // API (not a dry run or skip) and only when another repo follows
      if (!dryRun && !result.skipped && index < selected.length - 1) {
        await this.delay(1000);
      }
    }

    return results;
  }

  // One clock reading rolls the target and counts the day, so a status read
  // across midnight cannot pair one day's target with the next day's count
  async getStatus(repositories, timezone = 'UTC', now = new Date()) {
    const status = [];

    for (const repo of repositories) {
      const repoState = state.getRepoState(repo.owner, repo.repo);
      const target = this.resolveDailyTarget(repo, timezone, now);
      // Daily window counter covers both commits and issues (simple issue mode reuses this status)
      const { allowed: needsCommit, counts } = state.isWithinLimits(repo.owner, repo.repo, { dailyMax: target }, timezone, now);

      status.push({
        owner: repo.owner,
        repo: repo.repo,
        target,
        today: counts.daily,
        total: repoState.totalCommits,
        lastCommit: repoState.lastCommitDate,
        needsCommit
      });
    }

    return status;
  }
}

export default CommitHandler;
