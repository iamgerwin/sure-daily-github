import GitHubClient, { authFailureMessage } from './client.js';
import { fitIssueTitle, fitIssueBody } from './issue-limits.js';
import state from '../utils/state.js';
import logger from '../utils/logger.js';
import randomizer from '../utils/randomizer.js';
import { getTemplateDateParts } from '../utils/template-date.js';
import { uniqueLabels } from './advanced-issue-handler.js';

class IssueHandler {
  // Without a token only the local-state methods (getStatus) are usable
  constructor(token) {
    this.client = token ? new GitHubClient(token) : null;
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
  // given, as in advanced issue mode
  generateIssueContent(template, timezone = 'UTC', now = new Date(), repo = null, owner = null) {
    const { date, time, timestamp } = getTemplateDateParts(timezone, now);

    const title = template.title || `Daily Update - ${date}`;
    const body = template.body || `# Daily Update\n\nAutomated update for ${date}`;

    const fill = text => {
      const rendered = text
        .replace(/\$\{date\}/g, date)
        .replace(/\$\{time\}/g, time)
        .replace(/\$\{timestamp\}/g, timestamp);
      const withRepo = repo ? rendered.replace(/\$\{repo\}/g, () => repo) : rendered;
      return owner ? withRepo.replace(/\$\{owner\}/g, () => owner) : withRepo;
    };

    return { title: fitIssueTitle(fill(title)), body: fitIssueBody(fill(body)) };
  }

  async createIssue(owner, repo, title, body, labels = []) {
    try {
      const { data } = await this.client.octokit.rest.issues.create({
        owner,
        repo,
        title,
        body,
        labels
      });

      logger.info('Issue created successfully', {
        owner,
        repo,
        number: data.number,
        url: data.html_url
      });

      return {
        success: true,
        data: {
          number: data.number,
          url: data.html_url,
          title: data.title
        }
      };
    } catch (error) {
      logger.error('Failed to create issue', {
        owner,
        repo,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  // Hourly/daily/weekly limits for a repo, shared by selection and creation
  checkLimits(repoConfig, config = {}, targetCount = null, now = new Date()) {
    const { owner, repo, dailyTarget } = repoConfig;
    const timezone = config?.general?.timezone || 'UTC';
    const randomization = config?.randomization;
    // Time variations belong to randomization: with randomization switched off
    // their ranges are neither validated nor used for the issue count, so their
    // hourly and weekly caps must not silently throttle issues either
    const timeVar = randomization?.enabled && randomization.timeVariations?.enabled
      ? randomization.timeVariations
      : null;

    // Randomization replaces the repository dailyTarget as the daily cap, so a
    // rolled issueCount above it is not cut off after the first issue
    const randomTarget = randomization?.enabled
      ? timeVar?.daily ?? randomization.issueCount
      : null;
    const actualTarget = targetCount || randomTarget || dailyTarget;
    // A range rolls one target per repository per day, persisted like commit
    // mode's, so every run that day and `status` share it. Capping at the
    // range max instead let a schedule with several runs a day reach max
    // every day, so the "issues per day" range was never actually random.
    const dailyMax = actualTarget && typeof actualTarget === 'object'
      ? state.getDailyTarget(owner, repo, actualTarget, timezone, now)
      : actualTarget;
    const hourlyMax = timeVar?.hourly?.max;
    const weeklyMax = timeVar?.weekly?.max;

    return state.isWithinLimits(owner, repo, { hourlyMax, dailyMax, weeklyMax }, timezone, now);
  }

  // Issues the tightest of the hourly/daily/weekly limits still allows (Infinity when uncapped)
  remainingIssues(repoConfig, config = {}, now = new Date()) {
    const { counts, limits } = this.checkLimits(repoConfig, config, null, now);
    return Math.max(0, Math.min(
      limits.hourlyMax - counts.hourly,
      limits.dailyMax - counts.daily,
      limits.weeklyMax - counts.weekly
    ));
  }

  async createDailyIssue(repoConfig, contentTemplate, dryRun = false, targetCount = null, config = {}, now = new Date()) {
    const { owner, repo } = repoConfig;

    try {
      // Check, date and count the issue from the same clock reading: counting it
      // after the API call could land a 23:59:59 issue in the next day's window
      const timezone = config?.general?.timezone || 'UTC';
      const check = this.checkLimits(repoConfig, config, targetCount, now);
      if (!check.allowed) {
        logger.info('Limit reached, skipping issue creation', { owner, repo, check });
        return { success: true, skipped: true, reason: 'limit_reached' };
      }

      // Generate issue content
      const { title, body } = this.generateIssueContent(contentTemplate, timezone, now, repo, owner);
      // Each label once, as in advanced issue mode: GitHub label names are
      // case-insensitive, so ["bug", "Bug"] or a repeated name is one label
      const labels = uniqueLabels(repoConfig.labels || ['automated']);

      // Rendered like a real run, so a dry run shows the title and labels an
      // issue would get (as advanced issue mode does)
      if (dryRun) {
        const preview = { title, labels };
        logger.info('[DRY RUN] Would create issue', { owner, repo, ...preview });
        return { success: true, dryRun: true, preview };
      }

      // Fail before the API call: an uncounted issue would be repeated every run
      state.assertWritable();

      // Create issue
      const result = await this.createIssue(owner, repo, title, body, labels);

      if (result.success) {
        state.recordAction(owner, repo, { type: 'issue', timezone, now });
        logger.info('Daily issue created', {
          owner,
          repo,
          number: result.data.number,
          url: result.data.url
        });
      }

      return result;
    } catch (error) {
      logger.error('Failed to create daily issue', {
        owner,
        repo,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  async createMultipleIssues(repoConfig, contentTemplate, count, dryRun = false, config = {}, now = new Date()) {
    const { owner, repo } = repoConfig;
    const results = [];

    logger.info('Creating multiple issues', { owner, repo, count });

    // A dry run records nothing, so every preview would pass the same limit
    // check; stop where a real run would, once the previews use up the headroom
    const headroom = dryRun ? this.remainingIssues(repoConfig, config, now) : Infinity;

    for (let i = 0; i < count; i++) {
      let result;
      if (i < headroom) {
        result = await this.createDailyIssue(repoConfig, contentTemplate, dryRun, null, config, now);
      } else {
        logger.info('[DRY RUN] Limit reached, would skip further issues', { owner, repo, previewed: i });
        result = { success: true, skipped: true, reason: 'limit_reached' };
      }

      results.push(result);

      if (!result.success || result.skipped) {
        break; // Stop if we hit target or encounter error
      }

      // Small delay between issues to avoid rate limiting; a dry run makes no API call
      if (!dryRun && i < count - 1) {
        await this.delay(2000);
      }
    }

    return results;
  }

  // One clock reading (`at`) selects the repositories, sizes each one's batch
  // and dates and counts every issue in the run, as in commit and advanced
  // issue mode. Reading the clock again for each issue (after API calls and
  // the pauses between issues and repositories) could size a batch against
  // one day's limit and then create and count part of it on the next day,
  // spending that day's budget and dating one run's issues on two days.
  async processRepositories(repositories, contentTemplate, dryRun = false, config = {}, at = new Date()) {
    const results = [];

    // Apply repository selection strategy
    const selectionConfig = config.repositorySelection || { strategy: 'sequential' };
    const randomizationConfig = config.randomization;

    // Apply repositorySelection only to repos still within their limits,
    // so maxPerExecution slots are not spent on repos that are done for now
    const ready = [];
    for (const repo of repositories.filter(r => r.enabled)) {
      if (this.checkLimits(repo, config, null, at).allowed) {
        ready.push(repo);
      } else {
        logger.info('Limit reached, skipping issue creation', { owner: repo.owner, repo: repo.repo });
        results.push({ owner: repo.owner, repo: repo.repo, success: true, skipped: true, reason: 'limit_reached' });
      }
    }

    const selectedRepos = randomizer.selectRepositories(ready, selectionConfig, state, { dryRun, rotation: repositories });
    for (const repo of ready) {
      if (!selectedRepos.includes(repo)) {
        results.push({ owner: repo.owner, repo: repo.repo, success: true, skipped: true, reason: 'not_selected' });
      }
    }

    logger.info('Processing repositories', {
      total: repositories.length,
      ready: ready.length,
      selected: selectedRepos.length,
      strategy: selectionConfig.strategy
    });

    for (const [index, repo] of selectedRepos.entries()) {
      if (!repo.enabled) {
        logger.debug('Repository disabled, skipping', {
          owner: repo.owner,
          repo: repo.repo
        });
        continue;
      }

      // Create what today's rolled target still allows (within the hourly and
      // weekly caps). Rolling a second, per-run count from the same range and
      // stopping at the lower of the two skewed a once-a-day schedule toward
      // the range's min and left the day short of the target status reports.
      const remaining = this.remainingIssues(repo, config, at);
      let issueCount;
      if (Number.isFinite(remaining)) {
        issueCount = remaining;
      } else if (randomizationConfig?.enabled) {
        // No cap applies at all: fall back to a roll from the configured range
        issueCount = randomizer.getRandomCountWithTimeVariation(randomizationConfig, 'daily');
      } else {
        issueCount = randomizer.getRandomCount(repo.dailyTarget);
      }
      logger.info('Issues to create this run', {
        owner: repo.owner,
        repo: repo.repo,
        count: issueCount
      });

      // Create issues for this repository
      if (issueCount > 1) {
        const multiResults = await this.createMultipleIssues(repo, contentTemplate, issueCount, dryRun, config, at);

        // Aggregate results; `skipped` stays a boolean so the executor summary
        // does not count a limit-reached repo as both skipped and failed.
        // Any failed issue fails the repo, even after earlier ones succeeded,
        // so the run summary and exit code do not hide it.
        const successful = multiResults.filter(r => r.success && !r.skipped).length;
        const skippedCount = multiResults.filter(r => r.skipped).length;
        const failed = multiResults.filter(r => !r.success).length;

        results.push({
          owner: repo.owner,
          repo: repo.repo,
          success: failed === 0,
          skipped: successful === 0 && failed === 0 && skippedCount > 0,
          count: issueCount,
          successful,
          skippedCount,
          failed,
          details: multiResults
        });
      } else {
        const result = await this.createDailyIssue(repo, contentTemplate, dryRun, null, config, at);
        results.push({
          owner: repo.owner,
          repo: repo.repo,
          count: 1,
          ...result
        });
      }

      // Delay between repositories to avoid rate limiting, only after a repo
      // that called the API and only when another repo follows
      if (!dryRun && !results[results.length - 1].skipped && index < selectedRepos.length - 1) {
        await this.delay(1000);
      }
    }

    return results;
  }

  // Reports against the same daily cap checkLimits enforces in `run`, so an
  // enabled randomization range replaces the repository dailyTarget here too
  async getStatus(repositories, config = {}, now = new Date()) {
    return repositories.map(repoConfig => {
      const { owner, repo } = repoConfig;
      const { counts, limits } = this.checkLimits(repoConfig, config, null, now);
      const repoState = state.getRepoState(owner, repo);

      return {
        owner,
        repo,
        target: limits.dailyMax,
        today: counts.daily,
        total: repoState.totals?.issues ?? 0,
        lastCommit: repoState.lastCommitDate,
        // The hourly cap only pauses run until the next hour, so it does not
        // settle the day; a reached weekly cap skips the repo until next week
        needsCommit: counts.daily < limits.dailyMax && counts.weekly < limits.weeklyMax
      };
    });
  }
}

export default IssueHandler;
