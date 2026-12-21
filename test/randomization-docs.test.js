import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import config from '../src/config/loader.js';
import { randomizationCountsIgnoredReason, usesAdvancedIssueHandler } from '../src/core/executor.js';

const DOC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../docs/RANDOMIZATION.md');

// The YAML blocks under "## Configuration Examples" are complete configs that
// users copy as they are
function configurationExamples() {
  const text = fs.readFileSync(DOC, 'utf8');
  const section = text.split('\n## Configuration Examples\n')[1].split('\n## ')[0];
  return [...section.matchAll(/^### (.+)\n[\s\S]*?```yaml\n([\s\S]*?)```/gm)]
    .map(([, title, body]) => ({ title, raw: yaml.load(body) }));
}

const matchesField = (field, value) => field.split(',').some(part => {
  if (part === '*') return true;
  const step = /^\*\/(\d+)$/.exec(part);
  if (step) return value % Number(step[1]) === 0;
  assert.match(part, /^\d+$/, `unsupported cron field part "${part}"`);
  return Number(part) === value;
});

// Runs a day of a cron that only restricts minutes and hours (the form the
// examples use); day, month and weekday fields must be "*"
function runsPerDay(expression) {
  const [minute, hour, ...days] = expression.trim().split(/\s+/);
  assert.deepEqual(days, ['*', '*', '*'], `unsupported cron "${expression}"`);
  let runs = 0;
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m++) {
      if (matchesField(hour, h) && matchesField(minute, m)) runs++;
    }
  }
  return runs;
}

test('runsPerDay counts minute and hour cron fields', () => {
  assert.equal(runsPerDay('*/30 * * * *'), 48);
  assert.equal(runsPerDay('0 */6 * * *'), 4);
  assert.equal(runsPerDay('0 9,17 * * *'), 2);
});

const examples = configurationExamples();

test('docs/RANDOMIZATION.md has configuration examples to check', () => {
  assert.ok(examples.length >= 3, JSON.stringify(examples.map(e => e.title)));
});

for (const { title, raw } of examples) {
  test(`RANDOMIZATION.md "${title}" validates and uses every setting it shows`, () => {
    process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'ghp_test';
    const cfg = config.validate(raw);

    // validate warns about these; an example should not need the warning
    assert.equal(randomizationCountsIgnoredReason(cfg), null);
    const strategy = cfg.repositorySelection?.strategy || 'sequential';
    if (strategy !== 'sequential') {
      assert.equal(raw.repositorySelection?.randomizeOrder, undefined, `randomizeOrder has no effect on ${strategy}`);
    }
  });

  // The advanced issue handler creates at most one issue per selected
  // repository per run, so an example whose schedule runs fewer times a day
  // than its targets need promises counts it can never reach
  test(`RANDOMIZATION.md "${title}" schedule can reach its daily targets`, (t) => {
    process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'ghp_test';
    const cfg = config.validate(raw);
    const repos = cfg.repositories.filter(r => r.enabled !== false);
    if (cfg.general.mode !== 'issue' || !usesAdvancedIssueHandler(repos) || !cfg.schedule?.cron) {
      t.skip('not an advanced issue-mode example with a schedule');
      return;
    }
    assert.ok(repos.every(r => !r.intervalMinutes), 'interval examples need their own reachability check');

    const runs = runsPerDay(cfg.schedule.cron);
    const perRun = Math.min(cfg.repositorySelection?.maxPerExecution || repos.length, repos.length);
    const maxTargets = repos.map(r => r.dailyTarget.max);
    assert.ok(runs >= Math.max(...maxTargets), `${runs} runs a day cannot reach a target of ${Math.max(...maxTargets)}`);
    const total = maxTargets.reduce((sum, max) => sum + max, 0);
    assert.ok(runs * perRun >= total, `${runs} runs x ${perRun} picks cannot reach ${total} issues a day`);
  });
}
