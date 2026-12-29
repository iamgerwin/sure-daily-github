import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import './env.js';
import cron from 'node-cron';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';
import { SOURCE_HUNK_STRATEGIES } from '../core/conflict-resolver.js';
import { MODES, DEFAULT_CAPS } from '../core/policy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isValidTimezone(timezone) {
  if (typeof timezone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// YAML 1.2 (js-yaml) reads `no`, `off` and `"false"` as strings, which are
// truthy, so a flag meant to switch something off would silently stay on
function validateBooleanFlag(value, label, errors) {
  if (value !== undefined && value !== null && typeof value !== 'boolean') {
    errors.push(`${label} must be true or false`);
  }
}

const isTargetCount = (value) => Number.isInteger(value) && value >= 1 && value <= 100;

// Accepts a whole number or a { min, max } range, each value within 1-100
function validateDailyTarget(target, label, errors) {
  if (typeof target === 'number') {
    if (!isTargetCount(target)) {
      errors.push(`${label} must be a whole number between 1 and 100`);
    }
  } else if (target && typeof target === 'object' && !Array.isArray(target)) {
    if (target.min === undefined || target.min === null || target.max === undefined || target.max === null) {
      errors.push(`${label} range must have min and max values`);
    } else if (!isTargetCount(target.min) || !isTargetCount(target.max)) {
      errors.push(`${label} range must be whole numbers between 1 and 100`);
    } else if (target.min > target.max) {
      errors.push(`${label} min cannot be greater than max`);
    }
  } else {
    errors.push(`${label} must be a number or a { min, max } range`);
  }
}

// Largest count crypto.randomInt can draw from a range starting at 1: it
// throws when max - min reaches 2^48, which would crash the run, not validate
export const MAX_COUNT_RANGE_VALUE = 2 ** 48 - 1;

// A { min, max } range of positive whole numbers up to MAX_COUNT_RANGE_VALUE
function validateCountRange(range, label, errors) {
  if (!range || typeof range !== 'object' || Array.isArray(range)
    || range.min === undefined || range.min === null || range.max === undefined || range.max === null) {
    errors.push(`${label} must have min and max values`);
  } else if (!Number.isInteger(range.min) || !Number.isInteger(range.max) || range.min < 1 || range.max < 1) {
    errors.push(`${label} must be positive whole numbers`);
  } else if (range.min > MAX_COUNT_RANGE_VALUE || range.max > MAX_COUNT_RANGE_VALUE) {
    errors.push(`${label} values must be at most ${MAX_COUNT_RANGE_VALUE}`);
  } else if (range.min > range.max) {
    errors.push(`${label} min cannot be greater than max`);
  }
}

// Prefixes of tokens that authenticate API calls: classic and fine-grained PATs,
// OAuth app tokens, and GitHub App tokens (ghs_ is what GitHub Actions provides
// as GITHUB_TOKEN, ghu_ a user-to-server token). ghr_ refresh tokens cannot.
export const GITHUB_TOKEN_PREFIXES = ['ghp_', 'github_pat_', 'gho_', 'ghs_', 'ghu_'];

// GITHUB_TOKEN without surrounding whitespace, or '' when unset or blank. A
// quoted .env value or a secret file can carry a stray space or newline: API
// calls still work (fetch trims header values), but the git auth header that
// fix-conflicts and babysit pass to git embeds the raw token, so their fetch
// and push would fail with an auth error, and a leading space failed the
// prefix check above with a misleading "invalid format".
export function readGitHubToken(env = process.env) {
  return String(env.GITHUB_TOKEN ?? '').trim();
}

// GitHub rejects a label name longer than this with a 422 ("name is too long"),
// so an issue that carries one fails on every run
export const MAX_LABEL_NAME_LENGTH = 50;

// GitHub rejects an issue whose title is longer than this (422 "title is too
// long"), so a template title past it fails on every run
export const MAX_ISSUE_TITLE_LENGTH = 256;

// GitHub expects a list of label names; a bare string such as `labels: bug`
// would be spread into one label per character ("b", "u", "g")
function validateLabels(labels, label, errors) {
  if (labels === undefined || labels === null) return;
  if (!Array.isArray(labels) || labels.some(name => typeof name !== 'string' || !name.trim())) {
    errors.push(`${label} must be a list of non-empty label names`);
    return;
  }
  // Counted in characters (code points), not UTF-16 units, so an emoji counts once
  const tooLong = labels.filter(name => [...name.trim()].length > MAX_LABEL_NAME_LENGTH);
  if (tooLong.length > 0) {
    errors.push(`${label} must be at most ${MAX_LABEL_NAME_LENGTH} characters each (too long: ${tooLong.map(name => `"${name}"`).join(', ')})`);
  }
}

const isMissing = (value) => value === undefined || value === null || value === '';

// An unquoted all-digit owner or repo (`repo: 2024`) reads from YAML as a
// number; it is used as its string form, like a numeric branch. Anything else
// that is not a string (list, mapping, boolean) is not a name: null.
function repoNameText(value) {
  if (typeof value === 'string') return value;
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

// The commit path is checked by normalizeRepoPath only when a commit is made,
// so "./updates" or "../x" would pass `validate` and then fail every commit.
// Surrounding whitespace is trimmed (see repoPathText); a path of nothing but
// whitespace would be kept as a folder named "  " instead of the default.
function validateRepoPath(repoPath, label, errors) {
  if (repoPath === undefined || repoPath === null) return;
  if (typeof repoPath !== 'string' && typeof repoPath !== 'number') {
    errors.push(`${label} must be a directory path string`);
  } else if (typeof repoPath === 'number' && !(Number.isSafeInteger(repoPath) && repoPath >= 0)) {
    // YAML reads an unquoted 1.10 as 1.1, -1 as a negative number and .inf as
    // Infinity, so the folder written would not be the one in the config;
    // only a plain whole number keeps its digits (like a numeric owner or repo)
    errors.push(`${label} must be quoted unless it is a whole number (YAML read it as ${repoPath})`);
  } else if (typeof repoPath === 'string' && repoPath !== '' && !repoPath.trim()) {
    errors.push(`${label} must not be blank`);
  } else if (repoPathText(repoPath).split('/').some(segment => segment === '.' || segment === '..')) {
    errors.push(`${label} must not contain "." or ".." segments`);
  }
}

// node-cron accepts expressions that do not run the way they read. A sixth
// leading field is seconds, so `* * * * * *` or `*/10 * * * * *` start an
// execution (and its GitHub API calls) several times a minute; fields past
// the sixth are ignored, so a trailing year such as `0 0 9 * * * 2027` runs
// every day. Returns the problem, or null for a 5-field expression or a
// 6-field one whose seconds field is a single number.
export function cronFieldError(expression) {
  const fields = String(expression).trim().split(/\s+/);
  if (fields.length > 6) {
    return `schedule.cron has ${fields.length} fields; use 5 (minute hour day-of-month month day-of-week) or 6 with a leading seconds field: ${expression}`;
  }
  if (fields.length === 6 && !/^\d+$/.test(fields[0])) {
    return `schedule.cron seconds field must be a single number so the scheduler runs at most once a minute, got "${fields[0]}": ${expression}`;
  }
  return cronRangeError(fields.length === 5 ? CRON_FIELDS.slice(1) : CRON_FIELDS, fields, expression);
}

// Field names and value bounds, seconds first; a 5-field expression has none
const CRON_FIELDS = [
  { name: 'seconds', min: 0, max: 59 },
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], first: 1 },
  { name: 'day-of-week', min: 0, max: 6, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], first: 0 }
];

// A range endpoint as a number: digits, or a month or weekday name (full or
// three letters, as node-cron accepts). null when it is neither.
function cronValue(token, field) {
  if (/^\d+$/.test(token)) return Number(token);
  const index = field.names?.indexOf(token.slice(0, 3).toLowerCase()) ?? -1;
  return /^[a-z]+$/i.test(token) && index !== -1 ? index + field.first : null;
}

// node-cron 3 expands ranges in ways that differ from how they read, and
// validates them anyway:
// - a range written backwards is swapped, not wrapped: hour `22-2` (meant as
//   overnight) runs every hour from 02:00 to 22:00, `nov-feb` runs March to
//   October as well
// - in day-of-week only the first "7" becomes Sunday (0) before ranges are
//   expanded, and `sun` is always 0: `1-7` and `mon-sun` run on Sunday and
//   Monday only, `5-7` from Sunday to Friday, `0-7` on Sunday only
// Returns the first such range, or null.
function cronRangeError(fieldSpecs, fields, expression) {
  for (const [index, field] of fieldSpecs.entries()) {
    for (const item of fields[index].split(',')) {
      const match = /^([^-/]+)-([^-/]+)(?:\/.*)?$/.exec(item);
      if (!match) continue;
      const [, startText, endText] = match;
      const start = cronValue(startText, field);
      const end = cronValue(endText, field);
      if (start === null || end === null) continue;
      const sundayEnd = /^sun/i.test(endText) && start !== 0;
      if (field.name === 'day-of-week' && (start === 7 || end === 7 || sundayEnd)) {
        return `schedule.cron day-of-week range "${item}" does not run as written: the scheduler does not read 7 or sun at the end of a range as Sunday; list Sunday as 0 on its own (e.g. "1-6,0"): ${expression}`;
      }
      if (start > end) {
        return `schedule.cron ${field.name} range "${item}" is written backwards: the scheduler runs it as ${end}-${start}, not wrapping around; split it (e.g. "${start}-${field.max},${field.min}-${end}"): ${expression}`;
      }
    }
  }
  return null;
}

// A quoted " daily-updates " would otherwise commit into a folder whose name
// starts and ends with a space, beside the intended one
function repoPathText(repoPath) {
  return typeof repoPath === 'string' ? repoPath.trim() : String(repoPath);
}

// Template text is run through String#replace at commit/issue time, so a YAML
// number, list or mapping would pass `validate` and then fail every run
function validateTemplateText(value, label, errors) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    errors.push(`${label} must be a string`);
  }
}

// title/body of a content template; the template itself must be a mapping
function validateContentTemplate(template, label, errors) {
  if (template === undefined || template === null) return;
  if (typeof template !== 'object' || Array.isArray(template)) {
    errors.push(`${label} must be a mapping`);
    return;
  }
  validateTemplateText(template.title, `${label}.title`, errors);
  // An empty title falls back to the default one, but a whitespace-only title
  // is sent as is and GitHub rejects every issue with a blank title
  if (typeof template.title === 'string' && template.title !== '' && !template.title.trim()) {
    errors.push(`${label}.title must not be blank`);
  }
  // Placeholders are left out of the count since a value such as ${repo} may
  // be shorter than its name; text that is over the limit even without them
  // makes GitHub reject every issue created from this template
  if (typeof template.title === 'string') {
    const fixedLength = [...template.title.replace(/\$\{\w+\}/g, '')].length;
    if (fixedLength > MAX_ISSUE_TITLE_LENGTH) {
      errors.push(`${label}.title must be at most ${MAX_ISSUE_TITLE_LENGTH} characters, not counting placeholders (has ${fixedLength})`);
    }
  }
  validateTemplateText(template.body, `${label}.body`, errors);
}

const PROJECT_ROOT = path.join(__dirname, '../..');

// Where commands without --config read the configuration (and `init` writes it).
// A relative CONFIG_PATH (the shipped .env.example uses ./config/config.yaml)
// is resolved against the project root, where .env lives, not the caller's
// working directory: otherwise the scheduler, cron and a shell in another
// directory would each read a different file, or none. Surrounding whitespace
// is ignored and a blank value falls back to the default.
export function defaultConfigPath() {
  const configured = String(process.env.CONFIG_PATH ?? '').trim();
  return configured
    ? path.resolve(PROJECT_ROOT, configured)
    : path.join(PROJECT_ROOT, 'config/config.yaml');
}

// Used when the config has no contentTemplate. Shared by identity so advanced
// issue mode can tell it apart from a configured one and keep its own default.
export const DEFAULT_CONTENT_TEMPLATE = Object.freeze({
  title: 'Daily Update',
  body: 'Progress update for ${date}'
});

export const BABYSIT_ENGINES = ['opencode', 'claude'];

export const BABYSIT_DEFAULTS = {
  enabled: false,
  label: 'babysit',
  engine: 'opencode',
  model: 'openai/gpt-6.1-sol',
  ownPRsOnly: true,
  maxPrsPerRun: 5,
  testTimeoutMinutes: 15,
  engineTimeoutMinutes: 30
};

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInt = (value) => Number.isInteger(value) && value >= 1;
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

const TITLE_LIST_KEYS = ['bugTitles', 'featureTitles', 'docTitles', 'perfTitles'];

function validateBabysit(babysit, errors) {
  if (babysit === undefined || babysit === null) return;
  if (typeof babysit !== 'object' || Array.isArray(babysit)) {
    errors.push('babysit must be a mapping');
    return;
  }
  for (const key of ['enabled', 'ownPRsOnly']) {
    if (babysit[key] !== undefined && typeof babysit[key] !== 'boolean') {
      errors.push(`babysit.${key} must be true or false`);
    }
  }
  if (babysit.label !== undefined && !isNonEmptyString(babysit.label)) {
    errors.push('babysit.label must be a non-empty string');
  } else if (babysit.label !== undefined) {
    // The scan passes the label as GitHub's comma-separated `labels` filter, so
    // a comma splits it into several labels a PR must all carry, and a name
    // longer than GitHub allows can never be on a PR: either way every scan
    // would silently find nothing to babysit
    if (babysit.label.includes(',')) {
      errors.push('babysit.label must be a single label name without commas');
    }
    if ([...babysit.label.trim()].length > MAX_LABEL_NAME_LENGTH) {
      errors.push(`babysit.label must be at most ${MAX_LABEL_NAME_LENGTH} characters`);
    }
  }
  if (babysit.engine !== undefined && !BABYSIT_ENGINES.includes(babysit.engine)) {
    errors.push(`babysit.engine must be one of: ${BABYSIT_ENGINES.join(', ')}`);
  }
  // The model is passed as a CLI argument, so a leading dash would be read as a flag
  // Checked after trimming, which is how the value is used
  if (babysit.model !== undefined && (!isNonEmptyString(babysit.model) || babysit.model.trim().startsWith('-'))) {
    errors.push('babysit.model must be a non-empty string not starting with "-"');
  }
  for (const key of ['maxPrsPerRun', 'testTimeoutMinutes', 'engineTimeoutMinutes']) {
    if (babysit[key] !== undefined && !isPositiveInt(babysit[key])) {
      errors.push(`babysit.${key} must be a positive whole number`);
    }
  }
}

// Validation accepts a label or model whose trimmed text is non-empty, so a
// quoted " babysit" or "opus " must be trimmed too: the padded label would
// be sent as the PR label filter and the padded model as the engine's
// --model argument, neither of which matches the real name
function normalizeBabysit(babysit) {
  const settings = { ...BABYSIT_DEFAULTS, ...(babysit || {}) };
  return { ...settings, label: settings.label.trim(), model: settings.model.trim() };
}

export const PR_MAINT_MODES = MODES;

export const PR_MAINT_DEFAULTS = {
  enabled: false,
  mode: 'shadow',
  authors: ['iamgerwin'],
  rateLimits: { ...DEFAULT_CAPS },
  // Enforced once the workers and merges that spend them land
  budgets: {
    claudeRunsPerPrPerDay: 6,
    claudeRunsPerDay: 40,
    pushesPerPrPerDay: 4,
    mergesPerDay: 3
  }
};

function validatePrMaint(prMaint, errors) {
  if (prMaint === undefined || prMaint === null) return;
  if (typeof prMaint !== 'object' || Array.isArray(prMaint)) {
    errors.push('prMaint must be a mapping');
    return;
  }
  if (prMaint.enabled !== undefined && typeof prMaint.enabled !== 'boolean') {
    errors.push('prMaint.enabled must be true or false');
  }
  if (prMaint.mode !== undefined && !PR_MAINT_MODES.includes(prMaint.mode)) {
    errors.push(`prMaint.mode must be one of: ${PR_MAINT_MODES.join(', ')}`);
  }
  if (prMaint.authors !== undefined) {
    if (!Array.isArray(prMaint.authors) || prMaint.authors.length === 0) {
      errors.push('prMaint.authors must be a non-empty list of GitHub logins');
    } else {
      prMaint.authors.forEach((author, i) => {
        if (typeof author !== 'string' || !/^[A-Za-z0-9-]+(\[bot\])?$/.test(author)) {
          errors.push(`prMaint.authors[${i}] must be a GitHub login`);
        }
      });
    }
  }
  for (const group of ['rateLimits', 'budgets']) {
    const values = prMaint[group];
    if (values === undefined || values === null) continue;
    if (typeof values !== 'object' || Array.isArray(values)) {
      errors.push(`prMaint.${group} must be a mapping`);
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(PR_MAINT_DEFAULTS[group], key)) {
        errors.push(`prMaint.${group}.${key} is not a known setting`);
      } else if (!isPositiveInt(value)) {
        errors.push(`prMaint.${group}.${key} must be a positive whole number`);
      }
    }
  }
}

class ConfigLoader {
  constructor() {
    this.config = null;
  }

  // requireToken: false is for commands that only read local state (`status`)
  load(configPath = null, { requireToken = true } = {}) {
    // Determine config file path
    const filePath = configPath || defaultConfigPath();

    try {
      if (!fs.existsSync(filePath)) {
        throw new Error(`Configuration file not found: ${filePath}`);
      }

      const fileContent = fs.readFileSync(filePath, 'utf8');
      const rawConfig = yaml.load(fileContent);

      // Validate and process configuration
      this.config = this.validate(rawConfig, { requireToken });

      logger.info('Configuration loaded successfully', {
        repos: this.config.repositories.length,
        schedule: this.config.schedule?.enabled
      });

      return this.config;
    } catch (error) {
      logger.error('Failed to load configuration', { error: error.message });
      throw error;
    }
  }

  validate(config, { requireToken = true } = {}) {
    // An empty file parses to undefined and a top-level list or scalar has no
    // keys, so fail with a readable message instead of a TypeError below
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Configuration validation failed:\nConfiguration file must contain a YAML mapping (e.g. "repositories:")');
    }

    const errors = [];

    // Validate GitHub token; a token that is set must be well-formed even when
    // the command does not need one
    const token = readGitHubToken();
    if (!token) {
      if (requireToken) errors.push('GITHUB_TOKEN environment variable is required');
    } else if (!GITHUB_TOKEN_PREFIXES.some(prefix => token.startsWith(prefix))) {
      errors.push(`GITHUB_TOKEN appears to be invalid format (must start with ${GITHUB_TOKEN_PREFIXES.join(', ')})`);
    }

    // Validate repositories
    if (!config.repositories || !Array.isArray(config.repositories)) {
      errors.push('Configuration must include a repositories array');
    } else if (config.repositories.length === 0) {
      errors.push('At least one repository must be configured');
    } else {
      // State is keyed by owner/repo (and GitHub names are case-insensitive), so
      // duplicate entries would share one daily counter and double-process the repo
      const seenRepos = new Map();
      config.repositories.forEach((repo, idx) => {
        // A bare "-" list item parses to null and would crash the checks below
        if (!repo || typeof repo !== 'object' || Array.isArray(repo)) {
          errors.push(`Repository ${idx}: must be a mapping with owner and repo`);
          return;
        }
        const owner = repoNameText(repo.owner);
        const name = repoNameText(repo.repo);
        if (isMissing(repo.owner)) {
          errors.push(`Repository ${idx}: owner is required`);
        } else if (owner === null || !/^[a-zA-Z0-9-]+$/.test(owner)) {
          errors.push(`Repository ${idx}: invalid owner format`);
        }
        // "." and ".." are not repository names and would resolve to another API path
        if (isMissing(repo.repo)) {
          errors.push(`Repository ${idx}: repo is required`);
        } else if (name === null || !/^[a-zA-Z0-9._-]+$/.test(name) || /^\.\.?$/.test(name)) {
          errors.push(`Repository ${idx}: invalid repo format`);
        }
        validateBooleanFlag(repo.enabled, `Repository ${idx}: enabled`, errors);
        if (owner !== null && name !== null) {
          const key = `${owner}/${name}`.toLowerCase();
          if (seenRepos.has(key)) {
            errors.push(`Repository ${idx}: duplicate of repository ${seenRepos.get(key)} (${repo.owner}/${repo.repo})`);
          } else {
            seenRepos.set(key, idx);
          }
        }
        if (repo.intervalMinutes !== undefined && repo.intervalMinutes !== null) {
          const { min, max } = repo.intervalMinutes;
          // The interval is rolled in whole steps from min, so fractional bounds
          // could land past max (1.5-2 rolls 1.5 or 2.5)
          if (!isPositiveInt(min) || !isPositiveInt(max)) {
            errors.push(`Repository ${idx}: intervalMinutes must have positive whole-number min and max`);
          } else if (min > max) {
            errors.push(`Repository ${idx}: intervalMinutes min cannot be greater than max`);
          }
        }
        // An invalid per-repo range would otherwise crash the run in randomInt
        // or be silently replaced with a target of 1
        if (repo.dailyTarget !== undefined && repo.dailyTarget !== null) {
          validateDailyTarget(repo.dailyTarget, `Repository ${idx}: dailyTarget`, errors);
        }
        // A zero or negative weight skews weighted selection toward the first repo
        if (repo.weight !== undefined && repo.weight !== null
          && (typeof repo.weight !== 'number' || !Number.isFinite(repo.weight) || repo.weight <= 0)) {
          errors.push(`Repository ${idx}: weight must be a positive number`);
        }
        validateLabels(repo.labels, `Repository ${idx}: labels`, errors);
        validateRepoPath(repo.path, `Repository ${idx}: path`, errors);
        validateTemplateText(repo.commitMessage, `Repository ${idx}: commitMessage`, errors);
        // An empty message falls back to the default one, but a whitespace-only
        // message is truthy and would be sent as is, so every daily commit would
        // carry a blank message (plain `git commit` refuses one outright)
        if (typeof repo.commitMessage === 'string' && repo.commitMessage !== '' && !repo.commitMessage.trim()) {
          errors.push(`Repository ${idx}: commitMessage must not be blank`);
        }
        // A YAML-unquoted branch such as `2024` reads as a number and is
        // stringified below; anything else is not a branch name
        if (repo.branch !== undefined && repo.branch !== null
          && !(typeof repo.branch === 'number' && Number.isFinite(repo.branch))
          && (typeof repo.branch !== 'string' || !repo.branch.trim())) {
          errors.push(`Repository ${idx}: branch must be a non-empty branch name`);
        } else if (typeof repo.branch === 'number' && Number.isFinite(repo.branch)
          && !(Number.isSafeInteger(repo.branch) && repo.branch >= 0)) {
          // YAML has already changed any other number: `branch: 1.10` reads
          // as 1.1 and `2.0` as 2, so every commit would target a branch
          // other than the one written in the config
          errors.push(`Repository ${idx}: branch must be quoted unless it is a whole number (YAML read it as ${repo.branch})`);
        }
        if (repo.testCommand !== undefined && repo.testCommand !== null
          && (typeof repo.testCommand !== 'string' || !repo.testCommand.trim())) {
          errors.push(`Repository ${idx}: testCommand must be a non-empty string`);
        } else if (typeof repo.testCommand === 'string' && repo.testCommand.includes('\0')) {
          // A YAML "\0" escape passes the check above, but no process can be
          // started with it, so every test gate for the repository would fail
          errors.push(`Repository ${idx}: testCommand must not contain a NUL character`);
        }
        if (repo.conflictFixer !== undefined && repo.conflictFixer !== null && typeof repo.conflictFixer !== 'boolean') {
          errors.push(`Repository ${idx}: conflictFixer must be true or false`);
        }
      });
    }

    // Used by fix-conflicts; validated up front so a bad value fails `validate`
    const conflictFixer = config.conflictFixer ?? {};
    if (typeof conflictFixer !== 'object' || Array.isArray(conflictFixer)) {
      errors.push('conflictFixer must be a mapping');
    } else {
      for (const field of ['testTimeoutMinutes', 'scanTimeoutSeconds', 'attemptTtlMinutes', 'retryCooldownMinutes']) {
        const value = conflictFixer[field];
        if (value !== undefined && value !== null && (!Number.isInteger(value) || value < 1)) {
          errors.push(`conflictFixer.${field} must be a positive whole number`);
        }
      }
      const { installDeps } = conflictFixer;
      if (installDeps !== undefined && installDeps !== null && typeof installDeps !== 'boolean') {
        errors.push('conflictFixer.installDeps must be true or false');
      }
      const validFixerModes = ['allowlist', 'denylist', 'all'];
      if (conflictFixer.mode !== undefined && conflictFixer.mode !== null && !validFixerModes.includes(conflictFixer.mode)) {
        errors.push(`conflictFixer.mode must be one of: ${validFixerModes.join(', ')}`);
      }
      const { sourceHunks } = conflictFixer;
      if (sourceHunks !== undefined && sourceHunks !== null && !SOURCE_HUNK_STRATEGIES.includes(sourceHunks)) {
        errors.push(`conflictFixer.sourceHunks must be one of: ${SOURCE_HUNK_STRATEGIES.join(', ')}`);
      }
      for (const field of ['allowlist', 'denylist']) {
        const list = conflictFixer[field];
        if (list === undefined || list === null) continue;
        if (!Array.isArray(list)) {
          errors.push(`conflictFixer.${field} must be a list of "owner/repo" strings`);
          continue;
        }
        list.forEach((entry, i) => {
          if (typeof entry !== 'string' || !/^[^\s/]+\/[^\s/]+$/.test(entry)) {
            errors.push(`conflictFixer.${field}[${i}] must be an "owner/repo" string`);
          }
        });
      }
    }

    validateBabysit(config.babysit, errors);
    validatePrMaint(config.prMaint, errors);

    if (config.contentTemplates !== undefined && !Array.isArray(config.contentTemplates)) {
      errors.push('contentTemplates must be an array');
    } else if (config.contentTemplates) {
      config.contentTemplates.forEach((template, idx) => {
        // A bare "-" list item parses to null and would crash issue generation
        if (template === null || template === undefined) {
          errors.push(`contentTemplates[${idx}] must be a mapping`);
        }
        validateContentTemplate(template, `contentTemplates[${idx}]`, errors);
        if (template && typeof template === 'object') {
          validateLabels(template.labels, `contentTemplates[${idx}].labels`, errors);
        }
      });
    }
    validateContentTemplate(config.contentTemplate, 'contentTemplate', errors);

    // A section written as a scalar or list (e.g. `schedule: "0 9 * * *"` or
    // `repositorySelection: random`) has none of the keys read below, so it
    // would pass and its settings would be silently ignored
    const sections = {
      general: config.general,
      randomization: config.randomization,
      'randomization.timeVariations': isMapping(config.randomization) ? config.randomization.timeVariations : undefined,
      repositorySelection: config.repositorySelection,
      schedule: config.schedule
    };
    for (const [label, value] of Object.entries(sections)) {
      if (value !== undefined && value !== null && !isMapping(value)) {
        errors.push(`${label} must be a mapping`);
      }
    }

    // Validate general settings
    const general = config.general || {};

    // An unknown mode, including false, 0 or "", must not silently enable commits.
    // Only an omitted or null mode uses the default.
    const validModes = ['commit', 'issue'];
    if (general.mode !== undefined && general.mode !== null && !validModes.includes(general.mode)) {
      errors.push(`general.mode must be one of: ${validModes.join(', ')}`);
    }

    validateBooleanFlag(general.dryRun, 'general.dryRun', errors);

    // Only omitted/null values use the fallback. Other falsy values are invalid
    // settings, not a request to silently run in UTC or the general timezone.
    for (const [label, timezone] of [
      ['general.timezone', general.timezone],
      ['schedule.timezone', config.schedule?.timezone]
    ]) {
      if (timezone !== undefined && timezone !== null && !isValidTimezone(timezone)) {
        errors.push(`${label} is not a valid IANA timezone: ${timezone}`);
      }
    }

    // Validate dailyTarget (can be number or range object)
    if (general.dailyTarget !== undefined && general.dailyTarget !== null) {
      validateDailyTarget(general.dailyTarget, 'dailyTarget', errors);
    }

    // Checked before the enabled branches below: a string such as "off" is
    // truthy, so it would switch randomization or the scheduler on
    validateBooleanFlag(config.randomization?.enabled, 'randomization.enabled', errors);
    validateBooleanFlag(config.randomization?.timeVariations?.enabled, 'randomization.timeVariations.enabled', errors);
    validateBooleanFlag(config.schedule?.enabled, 'schedule.enabled', errors);

    // Advanced issue mode draws ${randomBugTitle} and friends from these lists
    // whether or not randomization is enabled; a bare string would otherwise
    // yield a single random character as the title
    for (const key of TITLE_LIST_KEYS) {
      const list = config.randomization?.[key];
      if (list !== undefined && list !== null
        && (!Array.isArray(list) || !list.every(isNonEmptyString))) {
        errors.push(`randomization.${key} must be a list of non-empty strings`);
      }
    }

    // Validate randomization settings; a fractional or inverted range would
    // otherwise throw from randomInt partway through an issue-mode run
    if (config.randomization?.enabled === true) {
      const rand = config.randomization;
      if (rand.issueCount !== undefined && rand.issueCount !== null) {
        validateCountRange(rand.issueCount, 'randomization.issueCount', errors);
      }
      const timeVar = rand.timeVariations;
      if (timeVar?.enabled === true) {
        for (const period of ['hourly', 'daily', 'weekly']) {
          if (timeVar[period] !== undefined && timeVar[period] !== null) {
            validateCountRange(timeVar[period], `randomization.timeVariations.${period}`, errors);
          }
        }
      }
    }

    // Validate repository selection
    if (config.repositorySelection) {
      const validStrategies = ['random', 'weighted', 'round-robin', 'sequential'];
      // Only an omitted or null strategy uses the sequential default. Explicit
      // falsy values must not silently switch a configured selection to it.
      const { strategy } = config.repositorySelection;
      if (strategy !== undefined && strategy !== null && !validStrategies.includes(strategy)) {
        errors.push(`repositorySelection.strategy must be one of: ${validStrategies.join(', ')}`);
      }
      // A non-positive cap would otherwise drop repos (slice(0, -1)) or select none
      const { maxPerExecution } = config.repositorySelection;
      if (maxPerExecution !== undefined && maxPerExecution !== null
        && (!Number.isInteger(maxPerExecution) || maxPerExecution < 1)) {
        errors.push('repositorySelection.maxPerExecution must be a positive whole number or null');
      }
      validateBooleanFlag(config.repositorySelection.randomizeOrder, 'repositorySelection.randomizeOrder', errors);
    }

    // Validate schedule
    if (config.schedule?.enabled === true && !config.schedule.cron) {
      errors.push('Cron expression is required when schedule is enabled');
    } else if (config.schedule?.enabled === true && !cron.validate(config.schedule.cron)) {
      // Otherwise `validate` passes and the scheduler only throws once `start` runs
      errors.push(`schedule.cron is not a valid cron expression: ${config.schedule.cron}`);
    } else if (config.schedule?.enabled === true) {
      const cronError = cronFieldError(config.schedule.cron);
      if (cronError) errors.push(cronError);
    }

    if (errors.length > 0) {
      throw new Error(`Configuration validation failed:\n${errors.join('\n')}`);
    }

    // Normalize dailyTarget to consistent format
    const normalizeDailyTarget = (target) => {
      if (typeof target === 'number') {
        return { min: target, max: target };
      } else if (typeof target === 'object' && target.min && target.max) {
        return { min: target.min, max: target.max };
      }
      return { min: 1, max: 1 };
    };

    const generalTarget = general.dailyTarget || 1;
    const normalizedGeneralTarget = normalizeDailyTarget(generalTarget);

    // Set defaults
    return {
      general: {
        timezone: general.timezone || 'UTC',
        dailyTarget: normalizedGeneralTarget,
        mode: general.mode || 'commit',
        dryRun: general.dryRun || false
      },
      // Without its own issueCount, randomization would otherwise create one
      // issue a day per repo instead of following general.dailyTarget
      randomization: config.randomization ? {
        ...config.randomization,
        issueCount: config.randomization.issueCount ?? normalizedGeneralTarget
      } : {
        enabled: false,
        issueCount: normalizedGeneralTarget,
        timeVariations: {
          enabled: false,
          hourly: { min: 1, max: 3 },
          daily: { min: 5, max: 15 },
          weekly: { min: 20, max: 50 }
        }
      },
      repositorySelection: config.repositorySelection || {
        strategy: 'sequential',
        randomizeOrder: false,
        maxPerExecution: null
      },
      schedule: config.schedule || { enabled: false },
      repositories: config.repositories.map(repo => {
        const repoTarget = repo.dailyTarget || generalTarget;
        return {
          owner: repoNameText(repo.owner),
          repo: repoNameText(repo.repo),
          enabled: repo.enabled !== false,
          // Unset means the repository's default branch, resolved by GitHub.
          // Trimmed because validation only accepts a branch whose trimmed text
          // is non-empty: a quoted " main" would otherwise pass and then make
          // every commit target a branch that does not exist
          branch: repo.branch === undefined || repo.branch === null ? null : String(repo.branch).trim(),
          dailyTarget: normalizeDailyTarget(repoTarget),
          // A numeric folder name is kept as its string form; `|| default`
          // on the raw value would turn `path: 0` into daily-updates
          path: repo.path === undefined || repo.path === null
            ? 'daily-updates'
            : repoPathText(repo.path) || 'daily-updates',
          commitMessage: repo.commitMessage || 'docs: daily update ${date}',
          labels: repo.labels || ['automated'],
          weight: repo.weight || 1,
          // Consumed by AdvancedIssueHandler to space issues out across the day
          intervalMinutes: repo.intervalMinutes || null,
          // Consumed by fix-conflicts and babysit; overrides test command detection
          testCommand: repo.testCommand || null,
          // Per-repo fix-conflicts opt in/out; null defers to the lists
          conflictFixer: typeof repo.conflictFixer === 'boolean' ? repo.conflictFixer : null
        };
      }),
      conflictFixer: {
        testTimeoutMinutes: conflictFixer.testTimeoutMinutes ?? 15,
        installDeps: conflictFixer.installDeps ?? true,
        scanTimeoutSeconds: conflictFixer.scanTimeoutSeconds ?? 120,
        attemptTtlMinutes: conflictFixer.attemptTtlMinutes ?? 60,
        retryCooldownMinutes: conflictFixer.retryCooldownMinutes ?? 240,
        // Non-test conflict hunks: newer side wins and is pushed (push), or the
        // PR is left for review (claude is resolved by pr-maint, escalate by a human)
        sourceHunks: conflictFixer.sourceHunks ?? 'push',
        // Opt-in by default: an empty allowlist means nothing is fixed
        mode: conflictFixer.mode ?? 'allowlist',
        allowlist: conflictFixer.allowlist ?? [],
        denylist: conflictFixer.denylist ?? []
      },
      babysit: normalizeBabysit(config.babysit),
      prMaint: {
        ...PR_MAINT_DEFAULTS,
        ...(config.prMaint || {}),
        rateLimits: { ...PR_MAINT_DEFAULTS.rateLimits, ...(config.prMaint?.rateLimits || {}) },
        budgets: { ...PR_MAINT_DEFAULTS.budgets, ...(config.prMaint?.budgets || {}) }
      },
      contentTemplate: config.contentTemplate || DEFAULT_CONTENT_TEMPLATE,
      // Randomly picked per issue by AdvancedIssueHandler
      contentTemplates: config.contentTemplates || []
    };
  }

  get() {
    if (!this.config) {
      throw new Error('Configuration not loaded. Call load() first.');
    }
    return this.config;
  }

  getGitHubToken() {
    const token = readGitHubToken();
    if (!token) {
      throw new Error('GITHUB_TOKEN environment variable not set');
    }
    return token;
  }
}

export default new ConfigLoader();
