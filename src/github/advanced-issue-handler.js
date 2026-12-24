import { createOctokit } from './octokit.js';
import { fitIssueTitle, fitIssueBody } from './issue-limits.js';
import logger from '../utils/logger.js';
import randomizer from '../utils/randomizer.js';
import stateManager, { stripBom } from '../utils/state.js';
import { getTemplateDateParts } from '../utils/template-date.js';
import { DEFAULT_CONTENT_TEMPLATE } from '../config/loader.js';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Anchored to the project root (like StateManager) so it does not depend on cwd
const PROJECT_ROOT = path.join(__dirname, '../..');
const DEFAULT_STATE_FILE = path.join(PROJECT_ROOT, 'data/issue-state.json');

// A relative SDG_ISSUE_STATE_FILE is anchored to the project root too, so a
// run started from another directory still sees today's issue counts and
// pending intervals instead of starting a fresh file and creating them again.
// Surrounding whitespace is ignored, and a blank value keeps the default.
export function issueStateFilePath() {
  const text = String(process.env.SDG_ISSUE_STATE_FILE ?? '').trim();
  return text ? path.resolve(PROJECT_ROOT, text) : DEFAULT_STATE_FILE;
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;
// ISO string for a stored instant, or null when it cannot be placed in time
// (hand edit, or a number past the Date range): toISOString() and Intl would
// throw a RangeError and fail the whole status report for one bad field
const toIsoOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};
// Interval bounds in minutes when intervalMinutes leaves one out
const DEFAULT_INTERVAL_MIN = 60;
const DEFAULT_INTERVAL_MAX = 180;

// The pending nextIssueTime a repository still waits for at `now`, or null.
// A run sets it to at most intervalMinutes.max ahead, so one further ahead was
// not rolled at that clock reading: the clock was stepped back after it was
// set (a reboot before NTP sync, a corrected VM clock) or the file was edited.
// Honoring it would hold the repository back until the clock catches up, for
// hours or years, so it counts as elapsed, as run-lock.js treats a lock dated
// in the future. A repository without intervalMinutes keeps a pending wait up
// to the default maximum.
export function pendingIssueTime(nextIssueTime, intervalMinutes, now = Date.now()) {
  if (!Number.isFinite(nextIssueTime) || nextIssueTime <= now) return null;
  const maxMinutes = intervalMinutes?.max || DEFAULT_INTERVAL_MAX;
  return nextIssueTime - now > maxMinutes * 60 * 1000 ? null : nextIssueTime;
}

// The nextIssueTime a run keeps at `now` given the longest wait the
// repository's intervalMinutes allows (0 without intervalMinutes). A wait
// within that bound is kept as is. One further ahead is not:
// - if its gap from lastIssueTime fits the interval, it was rolled under the
//   current setting and the clock has since been stepped back, so it counts as
//   elapsed (null), as pendingIssueTime treats it;
// - otherwise (written while the clock ran ahead, before intervalMinutes was
//   shortened, or edited) it is capped to the longest wait from now;
// - without intervalMinutes a leftover wait is cleared (null).
export function boundedIssueTime(nextIssueTime, lastIssueTime, longestWaitMs, now = Date.now()) {
  if (typeof nextIssueTime !== 'number' || !(nextIssueTime > now + longestWaitMs)) return nextIssueTime;
  if (longestWaitMs <= 0) return null;
  const rolled = Number.isFinite(lastIssueTime) && nextIssueTime - lastIssueTime <= longestWaitMs;
  return rolled ? null : now + longestWaitMs;
}

// The loader normalizes dailyTarget to { min, max }; a bare number is one value
const targetBounds = (dailyTarget) => (typeof dailyTarget === 'object'
  ? dailyTarget
  : { min: dailyTarget, max: dailyTarget });

// Template labels are added to the repository's labels (default ["automated"]),
// so a template that also lists "automated" would send it twice. GitHub label
// names are case-insensitive ("Bug" and "bug" are one label); the first spelling
// is kept, so the request and the dry-run preview list each label once.
export function uniqueLabels(labels) {
  const seen = new Set();
  return labels.filter(name => {
    const key = String(name).trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

class AdvancedIssueHandler {
  constructor(token) {
    this.token = token;
    this.client = null;
    this.stateFile = issueStateFilePath();
    // Persists the round-robin cursor shared with the simple issue handler
    this.cursorStore = stateManager;
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async init() {
    try {
      this.client = createOctokit({ auth: this.token });
      const { data: user } = await this.client.users.getAuthenticated();
      return { success: true, user: user.login };
    } catch (error) {
      logger.error('GitHub authentication failed', { error: error.message });
      return { success: false, error: error.message };
    }
  }

  async loadState() {
    try {
      const data = await fs.readFile(this.stateFile, 'utf-8');
      // A hand-edited file saved with a byte order mark is still this state,
      // not a corrupt one to reset (which would repeat today's issues)
      const parsed = JSON.parse(stripBom(data));
      if (!isPlainObject(parsed)) throw new Error('issue state is not a JSON object');
      // An array would drop every repo entry on save (so the daily target is
      // never reached) and a string or number would crash the run
      if (!isPlainObject(parsed.repositories)) parsed.repositories = {};
      return parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Keep the unreadable file for inspection instead of silently discarding progress
        // A file that cannot be read (permissions, a directory) usually cannot
        // be copied either; naming a backup that does not exist would hide that
        // the next save replaces the only copy
        try {
          const backup = await this.backupCorruptState();
          logger.error('Failed to load issue state, starting fresh', { error: error.message, backup });
        } catch (copyError) {
          logger.error('Failed to load issue state, starting fresh; the original could not be backed up and the next save replaces it', {
            error: error.message,
            backupError: copyError.message
          });
        }
      }
      // Initialize default state
      return {
        lastDailyReset: null,
        repositories: {}
      };
    }
  }

  // Copies the unreadable state file to `<file>.corrupt-<time>` and returns that
  // path. `status` and dry runs never save, so the corrupt file stays in place
  // and every later load would add another identical copy (a scheduler left in
  // dry-run mode, every tick): an existing backup with the same bytes is reused.
  // Throws when the copy fails so the caller does not name a missing backup.
  async backupCorruptState() {
    const dir = path.dirname(this.stateFile);
    const prefix = `${path.basename(this.stateFile)}.corrupt-`;
    const raw = await fs.readFile(this.stateFile).catch(() => null);
    if (raw) {
      const names = (await fs.readdir(dir).catch(() => [])).filter(name => name.startsWith(prefix)).sort();
      for (const name of names) {
        const existing = await fs.readFile(path.join(dir, name)).catch(() => null);
        if (existing && existing.equals(raw)) return path.join(dir, name);
      }
    }
    const backup = `${this.stateFile}.corrupt-${Date.now()}`;
    await fs.copyFile(this.stateFile, backup);
    return backup;
  }

  // Throws on failure: if progress cannot be persisted, creating more issues
  // would ignore the daily target on every subsequent run
  async saveState(state) {
    const tmpFile = `${this.stateFile}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
      // Write-then-rename so a crash mid-write cannot leave truncated JSON behind
      await fs.writeFile(tmpFile, JSON.stringify(state, null, 2));
      await fs.rename(tmpFile, this.stateFile);
    } catch (error) {
      await fs.rm(tmpFile, { force: true }).catch(() => {});
      logger.error('Failed to save state', { error: error.message });
      throw error;
    }
  }

  getRepoKey(repo) {
    return `${repo.owner}/${repo.repo}`;
  }

  // Key of the stored entry for a repository. GitHub names are case-insensitive,
  // so an entry recorded under other casing is the same repository and re-casing
  // the config must not reset today's count; older state files keyed by name only
  findRepoKey(state, repo) {
    const key = this.getRepoKey(repo);
    if (isPlainObject(state.repositories[key])) return key;
    const lower = key.toLowerCase();
    const existing = Object.keys(state.repositories)
      .find(k => k.toLowerCase() === lower && isPlainObject(state.repositories[k]));
    if (existing) return existing;
    // Legacy name-only entries must belong to the loaded state: names such as
    // "__proto__" otherwise alias Object.prototype and receive counter updates.
    return Object.hasOwn(state.repositories, repo.repo) ? repo.repo : key;
  }

  // Moves a differently keyed entry (other casing, or legacy name-only) to the configured key
  getRepoState(state, repo) {
    const key = this.getRepoKey(repo);
    const existing = this.findRepoKey(state, repo);
    if (existing !== key) {
      state.repositories[key] = state.repositories[existing];
      delete state.repositories[existing];
    }
    return state.repositories[key];
  }

  shouldResetDaily(state, timezone, now = new Date()) {
    if (!state.lastDailyReset) return true;

    // An unparseable timestamp (hand edit) cannot be placed in a day; reset
    // rather than let Intl throw a RangeError and abort the run
    const lastReset = new Date(state.lastDailyReset);
    if (!Number.isFinite(lastReset.getTime())) return true;

    // Check if we've crossed midnight in the specified timezone
    return this.getDateInTimezone(now, timezone) !== this.getDateInTimezone(lastReset, timezone);
  }

  // A new day clears counts and targets but keeps the issue timing, so an issue
  // created just before midnight still holds the next one back for its interval
  resetRepositories(repositories) {
    return Object.fromEntries(Object.entries(repositories).map(([key, entry]) => [key, {
      issuesCreatedToday: 0,
      lastIssueTime: entry?.lastIssueTime ?? null,
      todayTarget: null,
      nextIssueTime: entry?.nextIssueTime ?? null
    }]));
  }

  // YYYY-MM-DD in the timezone, from the same Intl parts as state.js windows.
  // Re-parsing a toLocaleString() result relies on implementation-defined Date
  // parsing: where it yields Invalid Date (e.g. the U+202F before AM/PM in newer
  // ICU), both sides compare equal and the daily reset never happens.
  getDateInTimezone(date, timezone) {
    return getTemplateDateParts(timezone, date).date;
  }

  getRandomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  // Keeps today's rolled target while the configured range is unchanged, so an
  // edited dailyTarget takes effect the same day instead of tomorrow (matching
  // commit mode). Returns true when a new target was rolled.
  resolveTodayTarget(repoState, dailyTarget) {
    const { min, max } = targetBounds(dailyTarget);
    if (this.keepsTodayTarget(repoState, dailyTarget)) {
      if (!repoState.targetRange) repoState.targetRange = { min, max };
      return false;
    }
    repoState.todayTarget = this.getRandomInt(min, max);
    repoState.targetRange = { min, max };
    return true;
  }

  // Whether today's stored target still applies to the configured dailyTarget,
  // so the next run keeps it instead of rolling a new one. Read-only, so
  // `status` can report the target the run will use.
  keepsTodayTarget(repoState, dailyTarget) {
    const { min, max } = targetBounds(dailyTarget);
    const target = repoState?.todayTarget;
    const saved = repoState?.targetRange;
    // State written before targetRange was recorded keeps its target if it still fits the range
    const sameRange = !saved || (saved.min === min && saved.max === max);
    // A rolled target always lies in the range; one outside it (hand edit,
    // corruption) is re-rolled even under a matching targetRange: a 0 would
    // stop today's issues and a 1000 would create far past the range
    return Number.isInteger(target) && sameRange && target >= min && target <= max;
  }

  // The longest wait between issues the repository's intervalMinutes allows,
  // with the same default as the roll after each issue; 0 without an interval
  longestIntervalMs(repo) {
    if (!repo.intervalMinutes) return 0;
    return (repo.intervalMinutes.max || DEFAULT_INTERVAL_MAX) * 60 * 1000;
  }

  getRandomElement(array) {
    if (!array || array.length === 0) return null;
    return array[Math.floor(Math.random() * array.length)];
  }

  generateIssueContent(repo, config, now = new Date()) {
    const randomization = config.randomization || {};
    const templates = config.contentTemplates || [];
    // Without a contentTemplates list, a configured contentTemplate (the one
    // simple issue mode uses) still applies, so moving a repository to a range
    // target or an interval does not silently drop it. The loader's built-in
    // default does not count, so unconfigured titles keep the date and time.
    // Only title and body are taken, as in simple issue mode (no labels).
    const single = config.contentTemplate && config.contentTemplate !== DEFAULT_CONTENT_TEMPLATE
      ? { title: config.contentTemplate.title, body: config.contentTemplate.body }
      : {};

    // Pick a random template or use default
    const template = templates.length > 0 ? this.getRandomElement(templates) : single;
    // ${date} and ${time} follow general.timezone, not the host's locale and clock
    const { date, time, timestamp } = getTemplateDateParts(config.general?.timezone || 'UTC', now);
    // An empty list would otherwise put "null" into the issue
    const pick = (list, fallback) => (Array.isArray(list) && list.length > 0 ? this.getRandomElement(list) : fallback);

    // Replace placeholders
    const replacements = {
      owner: repo.owner,
      repo: repo.repo,
      timestamp,
      randomBugTitle: pick(randomization.bugTitles, 'General bug'),
      randomFeatureTitle: pick(randomization.featureTitles, 'General feature'),
      randomDocTitle: pick(randomization.docTitles, 'General documentation'),
      randomPerfTitle: pick(randomization.perfTitles, 'General performance'),
      randomBugDescription: 'Issue detected in the system that needs attention',
      randomFeatureDescription: 'New functionality that would improve user experience',
      step1: 'Navigate to the relevant section',
      step2: 'Perform the action',
      step3: 'Observe the result',
      expectedBehavior: 'System should work as intended',
      actualBehavior: 'System behavior differs from expected',
      useCase: 'Improve workflow efficiency',
      proposedSolution: 'Implement the feature as described',
      alternatives: 'Alternative approaches were considered',
      priority: this.getRandomElement(['Low', 'Medium', 'High']),
      section: 'General documentation',
      currentState: 'Current documentation state',
      proposedChanges: 'Proposed documentation improvements',
      reason: 'To improve clarity and usability',
      area: 'System performance',
      currentPerf: 'Current performance metrics',
      targetPerf: 'Target performance goals',
      approach: 'Optimization strategy',
      date,
      time
    };
    
    // Generate title
    let title = template.title || `Automated Issue - ${replacements.date} ${replacements.time}`;
    let body = template.body || `# Automated Issue\n\n**Created:** ${timestamp}\n**Repository:** ${repo.repo}\n\n---\n*Automated issue created by sure-daily-github*`;
    
    // One pass with a replacer function: values are inserted literally, so a
    // configured title containing `$&`, `$'` or `$$` (string replacement
    // patterns) or a `${...}` placeholder is not rewritten. Unknown
    // placeholders are left as written.
    const fill = text => text.replace(/\$\{(\w+)\}/g, (match, key) =>
      Object.hasOwn(replacements, key) ? String(replacements[key]) : match);
    // Capped after filling: a long configured title or randomization title
    // list entry would otherwise be rejected by GitHub on every run
    title = fitIssueTitle(fill(title));
    body = fitIssueBody(fill(body));
    
    return {
      title,
      body,
      labels: uniqueLabels([...(template.labels || []), ...(repo.labels || [])])
    };
  }

  // One clock reading (`at`) decides the daily reset, the interval waits, the
  // recorded issue times and the ${date}/${time}/${timestamp} of every issue
  // in the run. Reading the clock again when an issue is rendered (after API
  // calls and the pause between repositories) could date a run started at
  // 23:59 on the next day while its count stays in the day the run reset to.
  async processRepositories(repositories, contentTemplate, dryRun, fullConfig, at = new Date()) {
    const state = await this.loadState();
    const timezone = fullConfig.general?.timezone || 'UTC';

    // Check if we need to reset daily counters
    if (this.shouldResetDaily(state, timezone, at)) {
      logger.info('Performing daily reset', { timezone });
      state.lastDailyReset = at.toISOString();
      state.repositories = this.resetRepositories(state.repositories);
    }

    // Results use the same { owner, repo } shape as the other handlers so the
    // CLI failure summary can name the repository
    const results = [];
    const now = at.getTime();
    const ready = [];

    for (const repo of repositories) {
      if (!repo.enabled) {
        results.push({
          success: true,
          skipped: true,
          owner: repo.owner,
          repo: repo.repo,
          reason: 'Repository disabled'
        });
        continue;
      }
      
      // Initialize repo state if not exists, or replace an entry of the wrong shape
      if (!isPlainObject(this.getRepoState(state, repo))) {
        state.repositories[this.getRepoKey(repo)] = {
          issuesCreatedToday: 0,
          lastIssueTime: null,
          todayTarget: null,
          nextIssueTime: null
        };
      }

      const repoState = this.getRepoState(state, repo);
      // A missing or non-numeric count would never reach the target (NaN >= n
      // is false), so issues would keep being created; start it over instead
      if (!isCount(repoState.issuesCreatedToday)) repoState.issuesCreatedToday = 0;

      // Determine today's target if not set, or re-roll it when the configured range changed
      if (repo.dailyTarget && this.resolveTodayTarget(repoState, repo.dailyTarget)) {
        logger.info(`Set daily target for ${repo.repo}`, { target: repoState.todayTarget });
      }
      
      // Check if we've reached today's target
      if (repoState.issuesCreatedToday >= repoState.todayTarget) {
        results.push({
          success: true,
          skipped: true,
          owner: repo.owner,
          repo: repo.repo,
          reason: `Daily target reached (${repoState.issuesCreatedToday}/${repoState.todayTarget})`
        });
        continue;
      }
      
      // A stored wait longer than the configured interval allows from now is
      // not honored as is: it would hold the repository back for that whole
      // stale wait (possibly for good). boundedIssueTime drops one rolled under
      // the current interval before the clock was stepped back, and caps any
      // other (clock ran ahead, intervalMinutes shortened or removed). The
      // result is saved with the rest of the state, so the cap does not move
      // with each run.
      const longestWaitMs = this.longestIntervalMs(repo);
      const bounded = boundedIssueTime(repoState.nextIssueTime, repoState.lastIssueTime, longestWaitMs, now);
      if (bounded !== repoState.nextIssueTime) {
        if (bounded === null && longestWaitMs > 0) {
          logger.warn(`Ignoring next issue time beyond intervalMinutes for ${repo.repo}`, {
            nextIssueTime: toIsoOrNull(repoState.nextIssueTime),
            maxMinutes: repo.intervalMinutes?.max || DEFAULT_INTERVAL_MAX
          });
        } else {
          logger.warn('Next issue time is further ahead than intervalMinutes allows, capping it', {
            repo: `${repo.owner}/${repo.repo}`,
            stored: toIsoOrNull(repoState.nextIssueTime),
            capped: toIsoOrNull(bounded)
          });
        }
        repoState.nextIssueTime = bounded;
      }

      // Check if enough time has passed since last issue
      const pending = pendingIssueTime(repoState.nextIssueTime, repo.intervalMinutes, now);
      if (pending !== null) {
        // Rounded up: a wait under half a minute would otherwise read as
        // "0 minutes remaining" while the repository is still held back
        const minutesRemaining = Math.ceil((pending - now) / 60000);
        results.push({
          success: true,
          skipped: true,
          owner: repo.owner,
          repo: repo.repo,
          reason: `Waiting for interval (${minutesRemaining} minutes remaining)`
        });
        continue;
      }

      ready.push(repo);
    }

    // Apply repositorySelection (strategy, maxPerExecution) to the repositories
    // that can take an issue now, so selection slots are not spent on repos
    // that are done for the day or still waiting for their interval
    const selected = randomizer.selectRepositories(ready, fullConfig.repositorySelection, this.cursorStore, { dryRun, rotation: repositories });
    for (const repo of ready) {
      if (!selected.includes(repo)) {
        results.push({
          success: true,
          skipped: true,
          owner: repo.owner,
          repo: repo.repo,
          reason: 'Not selected this run'
        });
      }
    }

    // Fail before the first API call, as the simple handlers do: once an issue
    // exists on GitHub a failed save cannot undo it, and every later run would
    // reload the old count and create the same issue again
    if (!dryRun && selected.length > 0) {
      await this.saveState(state);
    }

    for (const [index, repo] of selected.entries()) {
      const repoState = this.getRepoState(state, repo);
      let issueCreated = false;

      try {
        // Generate issue content
        const issueContent = this.generateIssueContent(repo, fullConfig, at);
        
        if (dryRun) {
          logger.info('DRY RUN: Would create issue', {
            repo: `${repo.owner}/${repo.repo}`,
            title: issueContent.title,
            labels: issueContent.labels
          });
          
          // Update state for dry run too
          repoState.issuesCreatedToday++;
          repoState.lastIssueTime = now;
          
          // Calculate next issue time with random interval
          if (repo.intervalMinutes) {
            const intervalMin = repo.intervalMinutes.min || DEFAULT_INTERVAL_MIN;
            const intervalMax = repo.intervalMinutes.max || DEFAULT_INTERVAL_MAX;
            const randomInterval = this.getRandomInt(intervalMin, intervalMax);
            repoState.nextIssueTime = now + (randomInterval * 60 * 1000);
          }
          
          results.push({
            success: true,
            owner: repo.owner,
            repo: repo.repo,
            dryRun: true,
            issue: issueContent,
            progress: `${repoState.issuesCreatedToday}/${repoState.todayTarget}`
          });
        } else {
          // Create the issue
          const { data: issue } = await this.client.issues.create({
            owner: repo.owner,
            repo: repo.repo,
            title: issueContent.title,
            body: issueContent.body,
            labels: issueContent.labels
          });
          
          logger.info('Issue created', {
            repo: `${repo.owner}/${repo.repo}`,
            number: issue.number,
            title: issue.title
          });
          
          // Update state
          repoState.issuesCreatedToday++;
          repoState.lastIssueTime = now;
          issueCreated = true;
          
          // Calculate next issue time with random interval
          if (repo.intervalMinutes) {
            const intervalMin = repo.intervalMinutes.min || DEFAULT_INTERVAL_MIN;
            const intervalMax = repo.intervalMinutes.max || DEFAULT_INTERVAL_MAX;
            const randomInterval = this.getRandomInt(intervalMin, intervalMax);
            repoState.nextIssueTime = now + (randomInterval * 60 * 1000);
            
            logger.info(`Next issue scheduled`, {
              repo: repo.repo,
              inMinutes: randomInterval,
              at: new Date(repoState.nextIssueTime).toLocaleString('en-US', { timeZone: timezone })
            });
          }
          
          results.push({
            success: true,
            owner: repo.owner,
            repo: repo.repo,
            issue: {
              number: issue.number,
              url: issue.html_url,
              title: issue.title
            },
            progress: `${repoState.issuesCreatedToday}/${repoState.todayTarget}`
          });
        }
      } catch (error) {
        logger.error('Failed to create issue', {
          repo: `${repo.owner}/${repo.repo}`,
          error: error.message
        });
        
        results.push({
          success: false,
          owner: repo.owner,
          repo: repo.repo,
          error: error.message
        });
      }

      // Persist after every created issue so a crash or restart mid-run
      // cannot lose the count and cause duplicates on the next run
      if (issueCreated) {
        await this.saveState(state);
      }

      // Space out issue creation across repositories like the other handlers do,
      // since back-to-back POSTs can trip GitHub's secondary rate limit. Every
      // selected repo calls the API (even a failed create), so only a dry run
      // and the last repo skip the pause.
      if (!dryRun && index < selected.length - 1) {
        await this.delay(1000);
      }
    }

    // Dry runs must not consume the real daily quota
    if (!dryRun) {
      await this.saveState(state);
    }

    return results;
  }

  async getStatus(repositories, timezone = 'UTC') {
    const state = await this.loadState();
    const statuses = [];
    // State from a previous day is only cleared by the next run; report what that run will see
    const stale = this.shouldResetDaily(state, timezone);
    const now = Date.now();

    for (const repo of repositories) {
      const repoState = state.repositories[this.findRepoKey(state, repo)] || {};
      const todayState = stale ? {} : repoState;
      // The next run's reset keeps a pending interval, so it still applies.
      // An elapsed interval, or one further ahead than intervalMinutes allows,
      // no longer holds the repo back (processRepositories applies the same
      // pendingIssueTime check), so it must not read as a future time.
      // With intervalMinutes the next run bounds a stale wait first
      // (boundedIssueTime), so a capped wait reads as the capped time.
      const stored = repo.intervalMinutes
        ? boundedIssueTime(repoState.nextIssueTime, repoState.lastIssueTime, this.longestIntervalMs(repo), now)
        : repoState.nextIssueTime;
      const pending = pendingIssueTime(stored, repo.intervalMinutes, now);
      const nextIssueAt = pending === null ? null : toIsoOrNull(pending);
      // A target rolled for a dailyTarget that has since been edited is
      // replaced by the next run, so it is not the target that run works to
      const targetApplies = !repo.dailyTarget || this.keepsTodayTarget(todayState, repo.dailyTarget);
      statuses.push({
        repo: `${repo.owner}/${repo.repo}`,
        issuesCreatedToday: todayState.issuesCreatedToday || 0,
        todayTarget: (targetApplies && todayState.todayTarget) || 'Not set',
        // A stored time that is no instant reads as Unknown, not as absent
        lastIssueTime: repoState.lastIssueTime ? (toIsoOrNull(repoState.lastIssueTime) ?? 'Unknown') : 'Never',
        // A pending value that is no instant still holds the run back
        nextIssueTime: pending !== null ? (nextIssueAt ?? 'Unknown') : 'Any time'
      });
    }
    
    // The CLI renders these instants in the configured timezone, not the host's
    // An unparseable reset time is reported as null (shouldResetDaily starts a
    // new day on it), flagged so the CLI can say so instead of failing after the table
    const lastDailyReset = toIsoOrNull(state.lastDailyReset);
    return {
      lastDailyReset,
      lastDailyResetUnreadable: Boolean(state.lastDailyReset) && lastDailyReset === null,
      timezone,
      repositories: statuses
    };
  }
}

export default AdvancedIssueHandler;
