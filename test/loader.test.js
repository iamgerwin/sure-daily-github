import test from 'node:test';
import assert from 'node:assert/strict';
import yaml from 'js-yaml';
import config, { readGitHubToken, MAX_LABEL_NAME_LENGTH, MAX_ISSUE_TITLE_LENGTH, MAX_COUNT_RANGE_VALUE } from '../src/config/loader.js';

process.env.GITHUB_TOKEN = 'ghp_test';

const baseRepo = { owner: 'me', repo: 'demo' };

test('validate preserves per-repo intervalMinutes', () => {
  const cfg = config.validate({
    repositories: [{ ...baseRepo, intervalMinutes: { min: 60, max: 180 } }]
  });
  assert.deepEqual(cfg.repositories[0].intervalMinutes, { min: 60, max: 180 });
});

test('validate defaults intervalMinutes to null when not configured', () => {
  const cfg = config.validate({ repositories: [baseRepo] });
  assert.equal(cfg.repositories[0].intervalMinutes, null);
});

test('validate preserves contentTemplates', () => {
  const templates = [{ title: 'Bug: ${randomBugTitle}', body: 'b', labels: ['bug'] }];
  const cfg = config.validate({ repositories: [baseRepo], contentTemplates: templates });
  assert.deepEqual(cfg.contentTemplates, templates);
});

test('validate defaults contentTemplates to an empty array', () => {
  const cfg = config.validate({ repositories: [baseRepo] });
  assert.deepEqual(cfg.contentTemplates, []);
});

test('validate rejects invalid intervalMinutes', () => {
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, intervalMinutes: { min: 90, max: 30 } }] }),
    /intervalMinutes min cannot be greater than max/
  );
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, intervalMinutes: { min: 0, max: 30 } }] }),
    /intervalMinutes must have positive whole-number min and max/
  );
});

test('validate rejects fractional or non-numeric intervalMinutes', () => {
  for (const intervalMinutes of [{ min: 1.5, max: 2 }, { min: 30, max: 45.5 }, { min: '30', max: 60 }, 60]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, intervalMinutes }] }),
      /intervalMinutes must have positive whole-number min and max/,
      JSON.stringify(intervalMinutes)
    );
  }
});

test('validate accepts a fixed whole-number intervalMinutes', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, intervalMinutes: { min: 1, max: 1 } }] });
  assert.deepEqual(cfg.repositories[0].intervalMinutes, { min: 1, max: 1 });
});

test('validate rejects non-array contentTemplates', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplates: { title: 'x' } }),
    /contentTemplates must be an array/
  );
});

test('validate rejects an unknown general.mode instead of falling back to commit mode', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], general: { mode: 'issues' } }),
    /general\.mode must be one of: commit, issue/
  );
});

test('validate rejects falsy explicit modes parsed from YAML instead of enabling commits', () => {
  for (const value of ['false', '0', '""']) {
    const raw = yaml.load(`repositories:\n  - owner: me\n    repo: demo\ngeneral:\n  mode: ${value}\n`);
    assert.throws(
      () => config.validate(raw),
      /general\.mode must be one of: commit, issue/,
      `mode: ${value}`
    );
  }
});

test('validate keeps the commit default for omitted and null YAML modes', () => {
  for (const general of ['', 'general: {}', 'general:\n  mode:', 'general:\n  mode: null']) {
    const raw = yaml.load(`repositories:\n  - owner: me\n    repo: demo\n${general}\n`);
    assert.equal(config.validate(raw).general.mode, 'commit');
  }
});

test('validate accepts commit and issue modes and defaults to commit', () => {
  assert.equal(config.validate({ repositories: [baseRepo], general: { mode: 'issue' } }).general.mode, 'issue');
  assert.equal(config.validate({ repositories: [baseRepo], general: { mode: 'commit' } }).general.mode, 'commit');
  assert.equal(config.validate({ repositories: [baseRepo] }).general.mode, 'commit');
});

test('validate rejects invalid general and schedule timezones', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], general: { timezone: 'Asia/Manilla' } }),
    /general\.timezone is not a valid IANA timezone: Asia\/Manilla/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: '0 9 * * *', timezone: 'Mars/Base' } }),
    /schedule\.timezone is not a valid IANA timezone: Mars\/Base/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], general: { timezone: 8 } }),
    /general\.timezone is not a valid IANA timezone/
  );
});

test('validate rejects explicit falsy timezone values in both sections', () => {
  for (const section of ['general', 'schedule']) {
    for (const timezone of [false, 0, '']) {
      const input = yaml.load(`
repositories:
  - owner: me
    repo: demo
${section}:
  timezone: ${JSON.stringify(timezone)}
`);
      assert.throws(
        () => config.validate(input),
        new RegExp(`${section}\\.timezone is not a valid IANA timezone`),
        `${section}.timezone: ${JSON.stringify(timezone)}`
      );
    }
  }
});

test('validate preserves omitted and null timezone fallbacks', () => {
  for (const timezone of [undefined, null]) {
    const cfg = config.validate({
      repositories: [baseRepo],
      general: { timezone },
      schedule: { enabled: true, cron: '0 9 * * *', timezone }
    });
    assert.equal(cfg.general.timezone, 'UTC');
    assert.equal(cfg.schedule.timezone, timezone);
  }
  const cfg = config.validate({
    repositories: [baseRepo],
    general: { timezone: 'Asia/Manila' },
    schedule: { enabled: true, cron: '0 9 * * *', timezone: null }
  });
  assert.equal(cfg.general.timezone, 'Asia/Manila');
  assert.equal(cfg.schedule.timezone, null);
});

test('validate accepts valid timezones and defaults general.timezone to UTC', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    general: { timezone: 'Asia/Manila' },
    schedule: { enabled: true, cron: '0 9 * * *', timezone: 'America/New_York' }
  });
  assert.equal(cfg.general.timezone, 'Asia/Manila');
  assert.equal(cfg.schedule.timezone, 'America/New_York');
  assert.equal(config.validate({ repositories: [baseRepo] }).general.timezone, 'UTC');
});

test('validate rejects an empty or non-mapping config with a readable error', () => {
  for (const raw of [undefined, null, 'repositories', ['me/demo']]) {
    assert.throws(
      () => config.validate(raw),
      /Configuration file must contain a YAML mapping/
    );
  }
});

test('validate reports null or non-object repository entries instead of throwing a TypeError', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo, null, 'me/other'] }),
    (error) => {
      assert.match(error.message, /Repository 1: must be a mapping with owner and repo/);
      assert.match(error.message, /Repository 2: must be a mapping with owner and repo/);
      assert.doesNotMatch(error.message, /Repository 0/);
      return true;
    }
  );
});

test('validate leaves branch unset so the repository default branch is used', () => {
  const cfg = config.validate({ repositories: [baseRepo, { ...baseRepo, repo: 'other', branch: 'develop' }] });
  assert.equal(cfg.repositories[0].branch, null);
  assert.equal(cfg.repositories[1].branch, 'develop');
});

test('validate rejects an inverted per-repo dailyTarget range instead of crashing at run time', () => {
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, dailyTarget: { min: 5, max: 2 } }] }),
    /Repository 0: dailyTarget min cannot be greater than max/
  );
});

test('validate rejects incomplete or malformed per-repo dailyTarget values', () => {
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, dailyTarget: { min: 3 } }] }),
    /Repository 0: dailyTarget range must have min and max values/
  );
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, dailyTarget: { min: 1, max: 2.5 } }] }),
    /Repository 0: dailyTarget range must be whole numbers between 1 and 100/
  );
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, dailyTarget: 0 }] }),
    /Repository 0: dailyTarget must be a whole number between 1 and 100/
  );
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, dailyTarget: '3' }] }),
    /Repository 0: dailyTarget must be a number or a \{ min, max \} range/
  );
});

test('validate applies the same dailyTarget rules to general settings', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], general: { dailyTarget: { min: 0, max: 3 } } }),
    /dailyTarget range must be whole numbers between 1 and 100/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], general: { dailyTarget: 101 } }),
    /dailyTarget must be a whole number between 1 and 100/
  );
});

test('validate accepts and normalizes valid per-repo dailyTarget values', () => {
  const cfg = config.validate({
    repositories: [
      { ...baseRepo, dailyTarget: 4 },
      { ...baseRepo, repo: 'ranged', dailyTarget: { min: 2, max: 6 } },
      { ...baseRepo, repo: 'inherits' }
    ],
    general: { dailyTarget: { min: 1, max: 3 } }
  });
  assert.deepEqual(cfg.repositories.map(r => r.dailyTarget), [
    { min: 4, max: 4 },
    { min: 2, max: 6 },
    { min: 1, max: 3 }
  ]);
});

test('validate rejects a malformed schedule.cron instead of failing only when the scheduler starts', () => {
  for (const expression of ['0 0 * *x', '61 * * * *', 'every day', 123, ['0 0 * * *']]) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } }),
      /schedule\.cron is not a valid cron expression/,
      `${JSON.stringify(expression)} should be rejected`
    );
  }
});

test('validate accepts valid cron expressions and ignores cron when the schedule is disabled', () => {
  for (const expression of ['0 0 * * *', '*/15 9-17 * * 1-5', '0 0 */6 * * *']) {
    const cfg = config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } });
    assert.equal(cfg.schedule.cron, expression);
  }
  const cfg = config.validate({ repositories: [baseRepo], schedule: { enabled: false, cron: 'not a cron' } });
  assert.equal(cfg.schedule.enabled, false);
});

test('validate rejects a seconds field that fires more than once a minute', () => {
  for (const expression of ['* * * * * *', '*/10 * * * * *', '0,30 * * * * *', '0-5 * * * * *']) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } }),
      /schedule\.cron seconds field must be a single number/,
      `${JSON.stringify(expression)} should be rejected`
    );
  }
});

test('validate rejects cron fields past the sixth that node-cron would ignore', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: '0 0 9 * * * 2027' } }),
    /schedule\.cron has 7 fields/
  );
});

test('validate rejects day-of-week ranges that end on Sunday as 7 or sun', () => {
  for (const expression of ['0 9 * * 1-7', '0 9 * * mon-sun', '0 9 * * 5-7', '0 9 * * 0-7', '0 9 * * 7-7', '0 9 * * 1-7/2', '0 9 * * 3,Fri-Sunday', '0 0 9 * * 1-7']) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } }),
      /schedule\.cron day-of-week range "[^"]+" does not run as written.*"1-6,0"/,
      `${JSON.stringify(expression)} should be rejected`
    );
  }
});

test('validate rejects cron ranges written backwards and suggests the wrapped split', () => {
  const cases = [
    ['0 22-2 * * *', /schedule\.cron hour range "22-2" is written backwards: the scheduler runs it as 2-22.*"22-23,0-2"/],
    ['0 0 25-5 * *', /day-of-month range "25-5" .*"25-31,1-5"/],
    ['0 0 1 nov-feb *', /month range "nov-feb" .*runs it as 2-11.*"11-12,1-2"/],
    ['50-10 * * * *', /minute range "50-10" .*"50-59,0-10"/],
    ['0 9 * * 6-1', /day-of-week range "6-1" .*"6-6,0-1"/],
    ['0 0 9 * * 5-2', /day-of-week range "5-2" is written backwards/]
  ];
  for (const [expression, pattern] of cases) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } }),
      pattern,
      `${JSON.stringify(expression)} should be rejected`
    );
  }
});

test('validate accepts forward ranges, names, steps and Sunday as 0 or a lone 7', () => {
  for (const expression of ['0 9 * * 1-5', '0 9 * * 1-6,0', '0 9 * * 0-6', '0 9 * * sun-sat', '0 9 * * mon-fri', '0 9 * * 7', '0 9 * * 6,7',
    '0 9 * * Sun', '*/15 9-17 * * *', '0 0 1-15/2 jan-jun *', '0 8-8 * * *', '0 0 9 * * 1-5']) {
    const cfg = config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } });
    assert.equal(cfg.schedule.cron, expression);
  }
  // Only an enabled schedule is checked, as with the other cron rules
  const cfg = config.validate({ repositories: [baseRepo], schedule: { enabled: false, cron: '0 22-2 * * 1-7' } });
  assert.equal(cfg.schedule.enabled, false);
});

test('validate accepts a 6-field cron with a fixed second and ignores field shape when the schedule is disabled', () => {
  for (const expression of ['30 */15 * * * *', ' 0 9 * * * ', '0  9 * * 1-5']) {
    const cfg = config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: expression } });
    assert.equal(cfg.schedule.cron, expression);
  }
  const cfg = config.validate({ repositories: [baseRepo], schedule: { enabled: false, cron: '* * * * * *' } });
  assert.equal(cfg.schedule.enabled, false);
});

test('validate still reports a missing cron expression separately', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], schedule: { enabled: true } }),
    (error) => /Cron expression is required/.test(error.message) && !/not a valid cron/.test(error.message)
  );
});

test('validate rejects explicit invalid repository selection strategies', () => {
  for (const strategy of [false, 0, '', true, 1, 'shuffle', [], {}]) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], repositorySelection: { strategy } }),
      /repositorySelection.strategy must be one of: random, weighted, round-robin, sequential/,
      `strategy ${JSON.stringify(strategy)} should be rejected`
    );
  }
});

test('validate preserves supported repository selection strategies', () => {
  for (const strategy of ['random', 'weighted', 'round-robin', 'sequential']) {
    const cfg = config.validate({ repositories: [baseRepo], repositorySelection: { strategy } });
    assert.equal(cfg.repositorySelection.strategy, strategy);
  }
});

test('validate keeps omitted and null repository selection strategy defaults compatible', () => {
  for (const repositorySelection of [undefined, {}, { strategy: null }]) {
    const cfg = config.validate({ repositories: [baseRepo], repositorySelection });
    assert.equal(cfg.repositorySelection.strategy || 'sequential', 'sequential');
  }
});

test('validate rejects a non-positive or fractional maxPerExecution', () => {
  for (const maxPerExecution of [0, -1, 1.5, '2']) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], repositorySelection: { strategy: 'random', maxPerExecution } }),
      /repositorySelection.maxPerExecution must be a positive whole number or null/,
      `maxPerExecution ${JSON.stringify(maxPerExecution)} should be rejected`
    );
  }
});

test('validate accepts a positive or null maxPerExecution', () => {
  for (const maxPerExecution of [1, 3, null, undefined]) {
    const cfg = config.validate({ repositories: [baseRepo], repositorySelection: { strategy: 'random', maxPerExecution } });
    assert.equal(cfg.repositorySelection.maxPerExecution, maxPerExecution);
  }
});

test('validate rejects a non-positive or non-numeric repository weight', () => {
  for (const weight of [0, -5, '10', Infinity]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, weight }] }),
      /Repository 0: weight must be a positive number/,
      `weight ${String(weight)} should be rejected`
    );
  }
});

test('validate keeps positive weights and defaults a missing weight to 1', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, weight: 2.5 }, { owner: 'me', repo: 'other' }] });
  assert.equal(cfg.repositories[0].weight, 2.5);
  assert.equal(cfg.repositories[1].weight, 1);
});

test('validate rejects a repository path with "." or ".." segments instead of failing every commit', () => {
  for (const repoPath of ['./updates', '../outside', 'notes/../x', 'notes/.', '..']) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, path: repoPath }] }),
      /Repository 0: path must not contain "\." or "\.\." segments/,
      `path ${repoPath} should be rejected`
    );
  }
});

test('validate rejects a repository path that is not a string or number', () => {
  for (const repoPath of [['a'], { dir: 'a' }, true]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, path: repoPath }] }),
      /Repository 0: path must be a directory path string/
    );
  }
});

test('validate keeps valid repository paths and defaults a missing path', () => {
  const repos = ['notes/daily', 'daily-updates/', '/', '.github/notes', 2024].map((repoPath, i) => ({ owner: 'me', repo: `r${i}`, path: repoPath }));
  const cfg = config.validate({ repositories: [...repos, baseRepo] });
  assert.deepEqual(cfg.repositories.map(repo => repo.path), ['notes/daily', 'daily-updates/', '/', '.github/notes', '2024', 'daily-updates']);
});

test('validate keeps an unquoted path: 0 as folder "0" instead of the default folder', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, path: 0 }] });
  assert.equal(cfg.repositories[0].path, '0');
});

test('validate keeps a numeric path that YAML parsed from an unquoted whole number', () => {
  const raw = yaml.load('repositories:\n  - owner: me\n    repo: r\n    path: 2024\n');
  const cfg = config.validate(raw);
  assert.equal(cfg.repositories[0].path, '2024');
});

test('validate rejects a fractional, negative or non-finite numeric path that YAML would not keep as written', () => {
  for (const text of ['1.10', '1.5', '-1', '.inf', '.nan']) {
    const raw = yaml.load(`repositories:\n  - owner: me\n    repo: r\n    path: ${text}\n`);
    assert.throws(
      () => config.validate(raw),
      /Repository 0: path must be quoted unless it is a whole number \(YAML read it as /,
      `path ${text} should be rejected`
    );
  }
});

test('validate trims whitespace around a repository path so commits land in the intended folder', () => {
  const repos = [' daily-updates ', '\tnotes/daily\n', ' / '].map((repoPath, i) => ({ owner: 'me', repo: `r${i}`, path: repoPath }));
  const cfg = config.validate({ repositories: repos });
  assert.deepEqual(cfg.repositories.map(repo => repo.path), ['daily-updates', 'notes/daily', '/']);
});

test('validate rejects a whitespace-only repository path and checks "." segments after trimming', () => {
  for (const repoPath of [' ', '\t\n']) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, path: repoPath }] }),
      /Repository 0: path must not be blank/,
      `path ${JSON.stringify(repoPath)} should be rejected`
    );
  }
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, path: ' ./updates' }] }),
    /Repository 0: path must not contain "\." or "\.\." segments/
  );
});

test('validate rejects random title lists that are not lists of non-empty strings, even with randomization off', () => {
  for (const key of ['bugTitles', 'featureTitles', 'docTitles', 'perfTitles']) {
    for (const value of ['Login fails', ['ok', ''], ['ok', 3], { a: 'b' }]) {
      assert.throws(
        () => config.validate({ repositories: [baseRepo], randomization: { [key]: value } }),
        new RegExp(`randomization\\.${key} must be a list of non-empty strings`),
        `${key}: ${JSON.stringify(value)}`
      );
    }
  }
});

test('validate keeps valid or empty random title lists', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    randomization: { enabled: false, bugTitles: ['Login fails'], perfTitles: [] }
  });
  assert.deepEqual(cfg.randomization.bugTitles, ['Login fails']);
  assert.deepEqual(cfg.randomization.perfTitles, []);
});

test('validate rejects fractional or non-positive randomization.issueCount instead of crashing at run time', () => {
  for (const issueCount of [{ min: 1.5, max: 4 }, { min: 0, max: 4 }, { min: -2, max: 4 }, { min: '2', max: 4 }, 0, '']) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], randomization: { enabled: true, issueCount } }),
      /randomization\.issueCount must (be positive whole numbers|have min and max values)/
    );
  }
  assert.throws(
    () => config.validate({ repositories: [baseRepo], randomization: { enabled: true, issueCount: { min: 9, max: 3 } } }),
    /randomization\.issueCount min cannot be greater than max/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], randomization: { enabled: true, issueCount: { min: 3 } } }),
    /randomization\.issueCount must have min and max values/
  );
});

test('validate rejects invalid randomization.timeVariations ranges when enabled', () => {
  const withTimeVariations = (timeVariations) => ({
    repositories: [baseRepo],
    randomization: { enabled: true, timeVariations: { enabled: true, ...timeVariations } }
  });
  assert.throws(
    () => config.validate(withTimeVariations({ daily: { min: 30, max: 10 } })),
    /randomization\.timeVariations\.daily min cannot be greater than max/
  );
  assert.throws(
    () => config.validate(withTimeVariations({ hourly: { min: 1, max: 2.5 } })),
    /randomization\.timeVariations\.hourly must be positive whole numbers/
  );
  assert.throws(
    () => config.validate(withTimeVariations({ weekly: { min: 50 } })),
    /randomization\.timeVariations\.weekly must have min and max values/
  );
});

test('validate rejects randomization counts too large for randomInt instead of crashing at run time', async () => {
  const randomizer = (await import('../src/utils/randomizer.js')).default;
  const tooLarge = { min: 1, max: MAX_COUNT_RANGE_VALUE + 1 };
  // The value the validator now rejects is one the run would crash on
  assert.throws(() => randomizer.getRandomCount(tooLarge), RangeError);

  assert.throws(
    () => config.validate({ repositories: [baseRepo], randomization: { enabled: true, issueCount: tooLarge } }),
    /randomization\.issueCount values must be at most 281474976710655/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], randomization: { enabled: true, issueCount: { min: 1e20, max: 1e20 } } }),
    /randomization\.issueCount values must be at most/
  );
  assert.throws(
    () => config.validate({
      repositories: [baseRepo],
      randomization: { enabled: true, timeVariations: { enabled: true, weekly: { min: 5, max: Number.MAX_SAFE_INTEGER } } }
    }),
    /randomization\.timeVariations\.weekly values must be at most/
  );

  // The largest accepted range still draws a count
  const largest = { min: 1, max: MAX_COUNT_RANGE_VALUE };
  assert.doesNotThrow(() => config.validate({ repositories: [baseRepo], randomization: { enabled: true, issueCount: largest } }));
  const count = randomizer.getRandomCount(largest);
  assert.ok(count >= 1 && count <= MAX_COUNT_RANGE_VALUE);
});

test('validate accepts valid randomization ranges and ignores disabled sections', () => {
  const randomization = {
    enabled: true,
    issueCount: { min: 12, max: 50 },
    timeVariations: { enabled: true, hourly: { min: 1, max: 5 }, daily: { min: 10, max: 10 }, weekly: { min: 50, max: 150 } }
  };
  assert.deepEqual(config.validate({ repositories: [baseRepo], randomization }).randomization, randomization);

  // Bad ranges in disabled sections are never used, so they are not rejected
  assert.doesNotThrow(() => config.validate({
    repositories: [baseRepo],
    randomization: { enabled: true, timeVariations: { enabled: false, daily: { min: 30, max: 10 } } }
  }));
  assert.doesNotThrow(() => config.validate({
    repositories: [baseRepo],
    randomization: { enabled: false, issueCount: { min: 1.5, max: 4 } }
  }));
});

test('validate defaults a missing randomization.issueCount to general.dailyTarget', () => {
  const ranged = config.validate({
    repositories: [baseRepo],
    general: { dailyTarget: { min: 3, max: 7 } },
    randomization: { enabled: true }
  });
  assert.deepEqual(ranged.randomization, { enabled: true, issueCount: { min: 3, max: 7 } });

  const fixed = config.validate({
    repositories: [baseRepo],
    general: { dailyTarget: 4 },
    randomization: { enabled: true, timeVariations: { enabled: false } }
  });
  assert.deepEqual(fixed.randomization.issueCount, { min: 4, max: 4 });

  const unset = config.validate({ repositories: [baseRepo], randomization: { enabled: true } });
  assert.deepEqual(unset.randomization.issueCount, { min: 1, max: 1 });

  // A configured issueCount is kept as-is
  const own = config.validate({
    repositories: [baseRepo],
    general: { dailyTarget: 4 },
    randomization: { enabled: true, issueCount: { min: 9, max: 12 } }
  });
  assert.deepEqual(own.randomization.issueCount, { min: 9, max: 12 });
});

test('validate rejects duplicate repositories, ignoring case', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo, { owner: 'other', repo: 'demo' }, { owner: 'Me', repo: 'Demo' }] }),
    /Repository 2: duplicate of repository 0 \(Me\/Demo\)/
  );
});

test('validate defaults the babysit block when it is absent', () => {
  const cfg = config.validate({ repositories: [baseRepo] });
  assert.deepEqual(cfg.babysit, {
    enabled: false,
    label: 'babysit',
    engine: 'opencode',
    model: 'openai/gpt-6.1-sol',
    ownPRsOnly: true,
    maxPrsPerRun: 5,
    testTimeoutMinutes: 15,
    engineTimeoutMinutes: 30
  });
  assert.equal(cfg.repositories[0].testCommand, null);
});

test('validate keeps configured babysit settings and fills in the rest', () => {
  const cfg = config.validate({
    repositories: [{ ...baseRepo, testCommand: 'npm ci && npm test' }],
    babysit: { enabled: true, label: 'watch-me', engine: 'claude', model: 'opus', ownPRsOnly: false, maxPrsPerRun: 2 }
  });
  assert.equal(cfg.babysit.enabled, true);
  assert.equal(cfg.babysit.label, 'watch-me');
  assert.equal(cfg.babysit.engine, 'claude');
  assert.equal(cfg.babysit.model, 'opus');
  assert.equal(cfg.babysit.ownPRsOnly, false);
  assert.equal(cfg.babysit.maxPrsPerRun, 2);
  assert.equal(cfg.babysit.testTimeoutMinutes, 15);
  assert.equal(cfg.repositories[0].testCommand, 'npm ci && npm test');
});

test('validate trims whitespace around babysit label and model', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    babysit: { label: '  please-babysit ', model: ' anthropic/opus\t' }
  });
  assert.equal(cfg.babysit.label, 'please-babysit');
  assert.equal(cfg.babysit.model, 'anthropic/opus');
});

test('validate rejects a babysit model that starts with a dash after trimming', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], babysit: { model: '  --dangerously-skip-permissions' } }),
    /babysit\.model must be a non-empty string not starting with "-"/
  );
});

test('validate accepts a babysit label at the GitHub length limit, counted in characters', () => {
  for (const label of ['x'.repeat(50), '🔥'.repeat(50), 'needs: babysit']) {
    const cfg = config.validate({ repositories: [baseRepo], babysit: { label } });
    assert.equal(cfg.babysit.label, label);
  }
});

test('validate rejects invalid babysit settings', () => {
  const cases = [
    [[], /babysit must be a mapping/],
    [{ enabled: 'yes' }, /babysit\.enabled must be true or false/],
    [{ ownPRsOnly: 1 }, /babysit\.ownPRsOnly must be true or false/],
    [{ label: '' }, /babysit\.label must be a non-empty string/],
    [{ label: 'babysit,urgent' }, /babysit\.label must be a single label name without commas/],
    [{ label: 'x'.repeat(51) }, /babysit\.label must be at most 50 characters/],
    [{ engine: 'gpt' }, /babysit\.engine must be one of: opencode, claude/],
    [{ model: '' }, /babysit\.model must be a non-empty string/],
    [{ model: '--dangerously-skip-permissions' }, /babysit\.model must be a non-empty string not starting with "-"/],
    [{ maxPrsPerRun: 0 }, /babysit\.maxPrsPerRun must be a positive whole number/],
    [{ testTimeoutMinutes: 1.5 }, /babysit\.testTimeoutMinutes must be a positive whole number/],
    [{ engineTimeoutMinutes: '30' }, /babysit\.engineTimeoutMinutes must be a positive whole number/]
  ];
  for (const [babysit, pattern] of cases) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], babysit }),
      pattern,
      `${JSON.stringify(babysit)} should be rejected`
    );
  }
});

test('validate defaults the prMaint block to disabled shadow mode for iamgerwin', () => {
  const cfg = config.validate({ repositories: [baseRepo] });
  assert.deepEqual(cfg.prMaint, {
    enabled: false,
    mode: 'shadow',
    authors: ['iamgerwin'],
    rateLimits: { writesPerPrPerTick: 20, writesPerHour: 200 },
    budgets: { claudeRunsPerPrPerDay: 6, claudeRunsPerDay: 40, pushesPerPrPerDay: 4, mergesPerDay: 3 }
  });
});

test('validate keeps configured prMaint settings and fills in nested defaults', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    prMaint: { enabled: true, mode: 'act', authors: ['someone', 'dependabot[bot]'], rateLimits: { writesPerHour: 50 }, budgets: { mergesPerDay: 1 } }
  });
  assert.equal(cfg.prMaint.enabled, true);
  assert.equal(cfg.prMaint.mode, 'act');
  assert.deepEqual(cfg.prMaint.authors, ['someone', 'dependabot[bot]']);
  assert.deepEqual(cfg.prMaint.rateLimits, { writesPerPrPerTick: 20, writesPerHour: 50 });
  assert.equal(cfg.prMaint.budgets.mergesPerDay, 1);
  assert.equal(cfg.prMaint.budgets.claudeRunsPerDay, 40);
});

test('validate rejects invalid prMaint settings', () => {
  const cases = [
    [[], /prMaint must be a mapping/],
    [{ enabled: 'yes' }, /prMaint\.enabled must be true or false/],
    [{ mode: 'yolo' }, /prMaint\.mode must be one of: shadow, act, autonomous/],
    [{ authors: [] }, /prMaint\.authors must be a non-empty list of GitHub logins/],
    [{ authors: 'iamgerwin' }, /prMaint\.authors must be a non-empty list of GitHub logins/],
    [{ authors: ['bad login'] }, /prMaint\.authors\[0\] must be a GitHub login/],
    [{ rateLimits: [] }, /prMaint\.rateLimits must be a mapping/],
    [{ rateLimits: { writesPerHour: 0 } }, /prMaint\.rateLimits\.writesPerHour must be a positive whole number/],
    [{ rateLimits: { writesPerDay: 5 } }, /prMaint\.rateLimits\.writesPerDay is not a known setting/],
    [{ budgets: { mergesPerDay: 1.5 } }, /prMaint\.budgets\.mergesPerDay must be a positive whole number/]
  ];
  for (const [prMaint, pattern] of cases) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], prMaint }),
      pattern,
      `${JSON.stringify(prMaint)} should be rejected`
    );
  }
});

test('validate rejects an empty or non-string repository testCommand', () => {
  for (const testCommand of ['', '  ', 42, ['npm', 'test']]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, testCommand }] }),
      /Repository 0: testCommand must be a non-empty string/
    );
  }
});

test('validate rejects a repository testCommand containing a NUL character', () => {
  // A double-quoted YAML "\0" escape yields one
  for (const testCommand of ['npm test\0', 'npm\0test']) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, testCommand }] }),
      /Repository 0: testCommand must not contain a NUL character/
    );
  }
});

test('validate accepts the same repo name under different owners', () => {
  const cfg = config.validate({ repositories: [baseRepo, { owner: 'other', repo: 'demo' }] });
  assert.equal(cfg.repositories.length, 2);
});

test('validate passes testCommand through and defaults conflictFixer', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, testCommand: 'npm run test:unit' }, { owner: 'me', repo: 'other' }] });
  assert.equal(cfg.repositories[0].testCommand, 'npm run test:unit');
  assert.equal(cfg.repositories[1].testCommand, null);
  assert.deepEqual(cfg.conflictFixer, {
    testTimeoutMinutes: 15,
    installDeps: true,
    scanTimeoutSeconds: 120,
    attemptTtlMinutes: 60,
    retryCooldownMinutes: 240,
    sourceHunks: 'push',
    mode: 'allowlist',
    allowlist: [],
    denylist: []
  });
});

test('validate keeps configured conflictFixer settings', () => {
  const settings = {
    testTimeoutMinutes: 30, installDeps: false, scanTimeoutSeconds: 45, attemptTtlMinutes: 10, retryCooldownMinutes: 20, sourceHunks: 'claude'
  };
  const cfg = config.validate({ repositories: [baseRepo], conflictFixer: settings });
  assert.deepEqual(cfg.conflictFixer, { ...settings, mode: 'allowlist', allowlist: [], denylist: [] });
});

test('validate rejects invalid conflictFixer and testCommand values', () => {
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, testCommand: '  ' }] }),
    /Repository 0: testCommand must be a non-empty string/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], conflictFixer: { testTimeoutMinutes: 0 } }),
    /conflictFixer.testTimeoutMinutes must be a positive whole number/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], conflictFixer: { installDeps: 'yes' } }),
    /conflictFixer.installDeps must be true or false/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], conflictFixer: ['x'] }),
    /conflictFixer must be a mapping/
  );
  for (const field of ['scanTimeoutSeconds', 'attemptTtlMinutes', 'retryCooldownMinutes']) {
    for (const value of [0, -5, 1.5, '60']) {
      assert.throws(
        () => config.validate({ repositories: [baseRepo], conflictFixer: { [field]: value } }),
        new RegExp(`conflictFixer.${field} must be a positive whole number`)
      );
    }
  }
});

test('validate accepts each sourceHunks strategy and rejects anything else', () => {
  for (const sourceHunks of ['push', 'claude', 'escalate']) {
    const cfg = config.validate({ repositories: [baseRepo], conflictFixer: { sourceHunks } });
    assert.equal(cfg.conflictFixer.sourceHunks, sourceHunks);
  }
  assert.equal(config.validate({ repositories: [baseRepo], conflictFixer: { sourceHunks: null } }).conflictFixer.sourceHunks, 'push');
  for (const sourceHunks of ['Push', 'newer', '', true, 1]) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], conflictFixer: { sourceHunks } }),
      /conflictFixer.sourceHunks must be one of: push, claude, escalate/
    );
  }
});

test('validate normalizes repo gating settings', () => {
  const cfg = config.validate({
    repositories: [{ ...baseRepo, conflictFixer: false }, { owner: 'me', repo: 'other' }],
    conflictFixer: { mode: 'denylist', allowlist: ['me/demo'], denylist: ['Me/Legacy.repo'] }
  });
  assert.equal(cfg.repositories[0].conflictFixer, false);
  assert.equal(cfg.repositories[1].conflictFixer, null);
  assert.equal(cfg.conflictFixer.mode, 'denylist');
  assert.deepEqual(cfg.conflictFixer.allowlist, ['me/demo']);
  assert.deepEqual(cfg.conflictFixer.denylist, ['Me/Legacy.repo']);
});

test('validate rejects invalid repo gating settings', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], conflictFixer: { mode: 'everything' } }),
    /conflictFixer.mode must be one of: allowlist, denylist, all/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], conflictFixer: { allowlist: 'me/demo' } }),
    /conflictFixer.allowlist must be a list of "owner\/repo" strings/
  );
  for (const entry of ['demo', 'me/', '/demo', 'me/de mo', 'me/demo/x', 42]) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], conflictFixer: { denylist: ['me/ok', entry] } }),
      /conflictFixer.denylist\[1\] must be an "owner\/repo" string/
    );
  }
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, conflictFixer: 'yes' }] }),
    /Repository 0: conflictFixer must be true or false/
  );
});

test('validate rejects repository labels that are not a list of names', () => {
  for (const labels of ['bug', ['bug', ''], ['bug', 3], { name: 'bug' }]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, labels }] }),
      /Repository 0: labels must be a list of non-empty label names/
    );
  }
});

test('validate rejects contentTemplates labels that are not a list of names', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplates: [{ title: 'a' }, { title: 'b', labels: 'bug' }] }),
    /contentTemplates\[1\]\.labels must be a list of non-empty label names/
  );
});

test('validate accepts label lists and defaults repository labels', () => {
  const cfg = config.validate({
    repositories: [{ ...baseRepo, labels: ['bug', 'help wanted'] }, { owner: 'me', repo: 'other' }],
    contentTemplates: [{ title: 'a', labels: ['feature'] }, { title: 'b' }]
  });
  assert.deepEqual(cfg.repositories[0].labels, ['bug', 'help wanted']);
  assert.deepEqual(cfg.repositories[1].labels, ['automated']);
  assert.deepEqual(cfg.contentTemplates[0].labels, ['feature']);
});

test('validate accepts every GitHub token prefix, including GitHub App tokens', (t) => {
  t.after(() => { process.env.GITHUB_TOKEN = 'ghp_test'; });
  for (const token of ['ghp_x', 'github_pat_x', 'gho_x', 'ghs_x', 'ghu_x']) {
    process.env.GITHUB_TOKEN = token;
    assert.doesNotThrow(() => config.validate({ repositories: [baseRepo] }), token);
  }
});

test('validate rejects a GITHUB_TOKEN with an unknown prefix', (t) => {
  t.after(() => { process.env.GITHUB_TOKEN = 'ghp_test'; });
  for (const token of ['ghr_x', 'token123', 'xghp_x']) {
    process.env.GITHUB_TOKEN = token;
    assert.throws(
      () => config.validate({ repositories: [baseRepo] }),
      /GITHUB_TOKEN appears to be invalid format \(must start with ghp_, github_pat_, gho_, ghs_, ghu_\)/
    );
  }
});

test('validate rejects on/off flags that YAML parsed as strings instead of booleans', () => {
  // js-yaml follows YAML 1.2, where `no` and `off` are plain strings
  const { enabled } = yaml.load('enabled: off');
  assert.equal(enabled, 'off');
  for (const value of [enabled, 'no', 'false', 0]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, enabled: value }] }),
      /Repository 0: enabled must be true or false/
    );
    assert.throws(
      () => config.validate({ repositories: [baseRepo], general: { dryRun: value } }),
      /general\.dryRun must be true or false/
    );
    assert.throws(
      () => config.validate({ repositories: [baseRepo], repositorySelection: { randomizeOrder: value } }),
      /repositorySelection\.randomizeOrder must be true or false/
    );
  }
});

test('validate keeps boolean and unset on/off flags', () => {
  const cfg = config.validate({
    repositories: [{ ...baseRepo, enabled: false }, { owner: 'me', repo: 'other', enabled: null }],
    general: { dryRun: true },
    repositorySelection: { randomizeOrder: false }
  });
  assert.equal(cfg.repositories[0].enabled, false);
  assert.equal(cfg.repositories[1].enabled, true);
  assert.equal(cfg.general.dryRun, true);
  assert.equal(config.validate({ repositories: [baseRepo] }).general.dryRun, false);
});

test('validate requires GITHUB_TOKEN unless the caller opts out with requireToken: false', (t) => {
  const saved = process.env.GITHUB_TOKEN;
  t.after(() => { process.env.GITHUB_TOKEN = saved; });
  delete process.env.GITHUB_TOKEN;

  assert.throws(() => config.validate({ repositories: [baseRepo] }), /GITHUB_TOKEN environment variable is required/);
  const cfg = config.validate({ repositories: [baseRepo] }, { requireToken: false });
  assert.equal(cfg.repositories[0].repo, 'demo');
});

test('validate still rejects a malformed GITHUB_TOKEN with requireToken: false', (t) => {
  const saved = process.env.GITHUB_TOKEN;
  t.after(() => { process.env.GITHUB_TOKEN = saved; });
  process.env.GITHUB_TOKEN = 'not-a-token';

  assert.throws(
    () => config.validate({ repositories: [baseRepo] }, { requireToken: false }),
    /GITHUB_TOKEN appears to be invalid format/
  );
});

test('validate accepts every API token type, including GitHub App and Actions tokens', (t) => {
  const saved = process.env.GITHUB_TOKEN;
  t.after(() => { process.env.GITHUB_TOKEN = saved; });

  for (const token of ['ghp_abc', 'github_pat_abc', 'gho_abc', 'ghs_abc', 'ghu_abc']) {
    process.env.GITHUB_TOKEN = token;
    assert.doesNotThrow(() => config.validate({ repositories: [baseRepo] }), token);
  }

  // A refresh token cannot call the API
  process.env.GITHUB_TOKEN = 'ghr_abc';
  assert.throws(
    () => config.validate({ repositories: [baseRepo] }),
    /GITHUB_TOKEN appears to be invalid format \(must start with ghp_, github_pat_, gho_, ghs_, ghu_\)/
  );
});

test('validate and getGitHubToken trim whitespace around GITHUB_TOKEN', (t) => {
  const saved = process.env.GITHUB_TOKEN;
  t.after(() => { process.env.GITHUB_TOKEN = saved; });

  for (const token of [' ghp_abc', 'ghp_abc\n', '\tghp_abc \r\n']) {
    process.env.GITHUB_TOKEN = token;
    assert.doesNotThrow(() => config.validate({ repositories: [baseRepo] }), JSON.stringify(token));
    assert.equal(config.getGitHubToken(), 'ghp_abc');
  }
});

test('a blank GITHUB_TOKEN counts as unset', (t) => {
  const saved = process.env.GITHUB_TOKEN;
  t.after(() => { process.env.GITHUB_TOKEN = saved; });
  process.env.GITHUB_TOKEN = '  \n';

  assert.throws(() => config.validate({ repositories: [baseRepo] }), /GITHUB_TOKEN environment variable is required/);
  assert.doesNotThrow(() => config.validate({ repositories: [baseRepo] }, { requireToken: false }));
  assert.throws(() => config.getGitHubToken(), /GITHUB_TOKEN environment variable not set/);
});

test('readGitHubToken returns the trimmed token or an empty string', () => {
  assert.equal(readGitHubToken({ GITHUB_TOKEN: ' ghp_abc\n' }), 'ghp_abc');
  assert.equal(readGitHubToken({ GITHUB_TOKEN: '   ' }), '');
  assert.equal(readGitHubToken({}), '');
});

test('validate rejects a repository commitMessage that is not a string instead of failing every commit', () => {
  for (const commitMessage of [2024, ['docs: a'], { text: 'docs: a' }, true]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, commitMessage }] }),
      /Repository 0: commitMessage must be a string/,
      `commitMessage ${JSON.stringify(commitMessage)} should be rejected`
    );
  }
});

test('validate rejects a whitespace-only repository commitMessage instead of committing with a blank message', () => {
  for (const commitMessage of ['   ', '\n', '\t \n']) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, commitMessage }] }),
      /Repository 0: commitMessage must not be blank/,
      `commitMessage ${JSON.stringify(commitMessage)} should be rejected`
    );
  }
});

test('validate still accepts an empty commitMessage, which falls back to the default', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, commitMessage: '' }, { owner: 'me', repo: 'other', commitMessage: ' chore: ${date} ' }] });
  assert.equal(cfg.repositories[0].commitMessage, 'docs: daily update ${date}');
  assert.equal(cfg.repositories[1].commitMessage, ' chore: ${date} ');
});

test('validate rejects string on/off flags for randomization and schedule', () => {
  for (const value of ['off', 'no', 'false', 0]) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], randomization: { enabled: value } }),
      /randomization\.enabled must be true or false/
    );
    assert.throws(
      () => config.validate({ repositories: [baseRepo], randomization: { enabled: true, timeVariations: { enabled: value } } }),
      /randomization\.timeVariations\.enabled must be true or false/
    );
    assert.throws(
      () => config.validate({ repositories: [baseRepo], schedule: { enabled: value, cron: '0 9 * * *' } }),
      /schedule\.enabled must be true or false/
    );
  }
});

test('validate keeps a string commitMessage and defaults a missing one', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, commitMessage: 'chore: ${repo} ${date}' }, { owner: 'me', repo: 'other' }] });
  assert.equal(cfg.repositories[0].commitMessage, 'chore: ${repo} ${date}');
  assert.equal(cfg.repositories[1].commitMessage, 'docs: daily update ${date}');
});

test('validate rejects a repository branch that is not a branch name', () => {
  for (const branch of ['', '  ', true, ['main'], { name: 'main' }, Infinity]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, branch }] }),
      /Repository 0: branch must be a non-empty branch name/,
      `branch ${String(branch)} should be rejected`
    );
  }
});

test('validate trims whitespace around a quoted branch name', () => {
  const cfg = config.validate(yaml.load('repositories:\n  - owner: me\n    repo: demo\n    branch: " develop\\t"\n'));
  assert.equal(cfg.repositories[0].branch, 'develop');
});

test('validate stringifies a branch that YAML read as a number', () => {
  const cfg = config.validate(yaml.load('repositories:\n  - owner: me\n    repo: demo\n    branch: 2024\n'));
  assert.equal(cfg.repositories[0].branch, '2024');
});

test('validate keeps a whole-number branch of 0 as its string form', () => {
  const cfg = config.validate(yaml.load('repositories:\n  - owner: me\n    repo: demo\n    branch: 0\n'));
  assert.equal(cfg.repositories[0].branch, '0');
});

test('validate rejects an unquoted branch YAML did not keep as written', () => {
  const cases = [
    ['1.10', 'YAML read it as 1.1'],
    ['1.5', 'YAML read it as 1.5'],
    ['-1', 'YAML read it as -1'],
    ['12345678901234567890', 'YAML read it as 12345678901234567000']
  ];
  for (const [text, read] of cases) {
    const parsed = yaml.load(`repositories:\n  - owner: me\n    repo: demo\n    branch: ${text}\n`);
    assert.throws(
      () => config.validate(parsed),
      (error) => error.message.includes(`Repository 0: branch must be quoted unless it is a whole number (${read})`),
      `branch ${text} should be rejected`
    );
  }
});

test('validate accepts the same branch when it is quoted', () => {
  const cfg = config.validate(yaml.load('repositories:\n  - owner: me\n    repo: demo\n    branch: "1.10"\n'));
  assert.equal(cfg.repositories[0].branch, '1.10');
});

test('validate rejects contentTemplate title or body that is not a string', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplate: { title: 2024, body: 'b' } }),
    /contentTemplate\.title must be a string/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplate: { body: ['line'] } }),
    /contentTemplate\.body must be a string/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplate: 'Daily Update' }),
    /contentTemplate must be a mapping/
  );
});

test('validate rejects contentTemplates entries with non-string text or no mapping', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplates: [{ title: 'a' }, { title: 'b', body: { text: 'x' } }] }),
    /contentTemplates\[1\]\.body must be a string/
  );
  assert.throws(
    () => config.validate(yaml.load('repositories:\n  - owner: me\n    repo: demo\ncontentTemplates:\n  - title: a\n  -\n')),
    /contentTemplates\[1\] must be a mapping/
  );
});

test('validate rejects a whitespace-only template title that GitHub would refuse', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplate: { title: '   ', body: 'b' } }),
    /contentTemplate\.title must not be blank/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplates: [{ title: 'a' }, { title: '\n\t' }] }),
    /contentTemplates\[1\]\.title must not be blank/
  );
});

test('validate rejects a template title longer than GitHub allows', () => {
  const long = 'x'.repeat(MAX_ISSUE_TITLE_LENGTH + 1);
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplate: { title: long, body: 'b' } }),
    /contentTemplate\.title must be at most 256 characters, not counting placeholders \(has 257\)/
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplates: [{ title: 'a' }, { title: `${long} \${date}` }] }),
    /contentTemplates\[1\]\.title must be at most 256 characters/
  );
});

test('validate accepts a template title at the limit, counting characters and not placeholders', () => {
  const atLimit = 'x'.repeat(MAX_ISSUE_TITLE_LENGTH);
  const emoji = '🚀'.repeat(MAX_ISSUE_TITLE_LENGTH);
  // Placeholders may render shorter than their names (${repo} as "a"), so
  // only the fixed text is held to the limit
  const withPlaceholders = `${'x'.repeat(MAX_ISSUE_TITLE_LENGTH - 1)} \${repo}\${date}`;
  const cfg = config.validate({
    repositories: [baseRepo],
    contentTemplate: { title: atLimit, body: 'b' },
    contentTemplates: [{ title: emoji }, { title: withPlaceholders }]
  });
  assert.equal(cfg.contentTemplate.title, atLimit);
  assert.equal(cfg.contentTemplates[1].title, withPlaceholders);
});

test('validate still accepts an empty template title, which falls back to the default', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    contentTemplate: { title: '', body: 'b' },
    contentTemplates: [{ title: '', body: 'x' }, { title: ' Bug ${date} ' }]
  });
  assert.equal(cfg.contentTemplate.title, '');
  assert.equal(cfg.contentTemplates[1].title, ' Bug ${date} ');
});

test('validate accepts string templates and keeps the default contentTemplate', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    contentTemplates: [{ title: 'Bug ${date}', body: null }]
  });
  assert.deepEqual(cfg.contentTemplate, { title: 'Daily Update', body: 'Progress update for ${date}' });
  assert.equal(cfg.contentTemplates[0].title, 'Bug ${date}');
});

test('validate keeps boolean and unset randomization and schedule flags', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    randomization: { enabled: true, issueCount: { min: 1, max: 3 }, timeVariations: { enabled: false } },
    schedule: { enabled: false }
  });
  assert.equal(cfg.randomization.enabled, true);
  assert.equal(cfg.randomization.timeVariations.enabled, false);
  assert.equal(cfg.schedule.enabled, false);
  assert.equal(config.validate({ repositories: [baseRepo], schedule: { enabled: null } }).schedule.enabled, null);
  assert.equal(config.validate({ repositories: [baseRepo], schedule: { enabled: true, cron: '0 9 * * *' } }).schedule.enabled, true);
});

test('validate stringifies an owner and repo that YAML read as numbers', () => {
  const cfg = config.validate(yaml.load('repositories:\n  - owner: 1234\n    repo: 2024\n'));
  assert.equal(cfg.repositories[0].owner, '1234');
  assert.equal(cfg.repositories[0].repo, '2024');
});

test('validate catches a duplicate repository written once as a number', () => {
  assert.throws(
    () => config.validate(yaml.load('repositories:\n  - owner: me\n    repo: 2024\n  - owner: me\n    repo: "2024"\n')),
    /Repository 1: duplicate of repository 0 \(me\/2024\)/
  );
});

test('validate rejects an owner or repo that is not a name', () => {
  for (const owner of [['me'], { name: 'me' }, true, -1, 1.5]) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, owner }] }),
      /Repository 0: invalid owner format/,
      `owner ${JSON.stringify(owner)} should be rejected`
    );
  }
  for (const repo of [['demo'], { name: 'demo' }, true, -1, 1.5, '.', '..']) {
    assert.throws(
      () => config.validate({ repositories: [{ ...baseRepo, repo }] }),
      /Repository 0: invalid repo format/,
      `repo ${JSON.stringify(repo)} should be rejected`
    );
  }
});

test('validate still requires owner and repo', () => {
  for (const value of [undefined, null, '']) {
    assert.throws(() => config.validate({ repositories: [{ owner: value, repo: 'demo' }] }), /Repository 0: owner is required/);
    assert.throws(() => config.validate({ repositories: [{ owner: 'me', repo: value }] }), /Repository 0: repo is required/);
  }
});

test('validate accepts repo names with dots that are not . or ..', () => {
  const cfg = config.validate({ repositories: [{ ...baseRepo, repo: '.github' }, { ...baseRepo, repo: 'a..b' }] });
  assert.deepEqual(cfg.repositories.map(r => r.repo), ['.github', 'a..b']);
});

test('validate rejects top-level sections written as a scalar or list', () => {
  const cases = [
    [{ general: 'issue' }, /general must be a mapping/],
    [{ randomization: true }, /randomization must be a mapping/],
    [{ randomization: { enabled: true, timeVariations: 'daily' } }, /randomization\.timeVariations must be a mapping/],
    [{ repositorySelection: 'random' }, /repositorySelection must be a mapping/],
    [{ schedule: '0 9 * * *' }, /schedule must be a mapping/],
    [{ schedule: ['0 9 * * *'] }, /schedule must be a mapping/]
  ];
  for (const [section, pattern] of cases) {
    assert.throws(
      () => config.validate({ repositories: [baseRepo], ...section }),
      pattern,
      `${JSON.stringify(section)} should be rejected`
    );
  }
});

test('validate accepts mapping or unset top-level sections', () => {
  const cfg = config.validate({
    repositories: [baseRepo],
    general: null,
    randomization: { enabled: false, timeVariations: null },
    repositorySelection: { strategy: 'random' },
    schedule: { enabled: false }
  });
  assert.equal(cfg.general.mode, 'commit');
  assert.equal(cfg.repositorySelection.strategy, 'random');
  assert.equal(cfg.schedule.enabled, false);
});

test('validate rejects label names longer than GitHub allows', () => {
  const long = 'x'.repeat(MAX_LABEL_NAME_LENGTH + 1);
  assert.throws(
    () => config.validate({ repositories: [{ ...baseRepo, labels: ['bug', long] }] }),
    new RegExp(`Repository 0: labels must be at most 50 characters each \\(too long: "${long}"\\)`)
  );
  assert.throws(
    () => config.validate({ repositories: [baseRepo], contentTemplates: [{ title: 'a', labels: [long] }] }),
    /contentTemplates\[0\]\.labels must be at most 50 characters each/
  );
});

test('validate accepts label names at the GitHub length limit', () => {
  const atLimit = 'x'.repeat(MAX_LABEL_NAME_LENGTH);
  // Characters, not UTF-16 units: 50 emoji are 100 code units but 50 characters
  const emoji = '🚀'.repeat(MAX_LABEL_NAME_LENGTH);
  // Surrounding whitespace is not part of the name GitHub stores
  const padded = ` ${atLimit} `;
  const cfg = config.validate({ repositories: [{ ...baseRepo, labels: [atLimit, emoji, padded] }] });
  assert.deepEqual(cfg.repositories[0].labels, [atLimit, emoji, padded]);
});
