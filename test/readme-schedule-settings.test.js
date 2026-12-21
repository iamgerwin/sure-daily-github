import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../src/config/loader.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseRepo = { owner: 'me', repo: 'demo' };

// The "Default" cell of an option row in the README's Schedule Settings table
function scheduleDefault(option) {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const section = readme.split('### Schedule Settings')[1]?.split('\n### ')[0];
  assert.ok(section, 'README.md should have a Schedule Settings section');
  const row = section.split('\n').find(line => line.startsWith(`| \`${option}\` |`));
  assert.ok(row, `Schedule Settings should list \`${option}\``);
  return row.split('|')[3].trim();
}

// The table once claimed a "0 */6 * * *" default, but an enabled schedule
// without a cron expression is rejected at load; nothing fills one in
test('the README schedule.cron row has no default, as the loader requires one', () => {
  assert.throws(
    () => config.validate({ repositories: [baseRepo], schedule: { enabled: true } }),
    /Cron expression is required/
  );
  assert.equal(scheduleDefault('cron'), 'none');
});

// The table once said UTC, but an unset schedule.timezone fires the cron in
// general.timezone (the scheduler and the `start` banner both fall back to it)
test('the README schedule.timezone row defaults to general.timezone, as the scheduler does', () => {
  const source = fs.readFileSync(path.join(root, 'src/core/scheduler.js'), 'utf8');
  assert.match(source, /return cfg\?\.schedule\?\.timezone \|\| cfg\?\.general\?\.timezone \|\| 'UTC'/);
  assert.match(source, /timezone: scheduleTimezone\(config\)/);
  assert.equal(scheduleDefault('timezone'), '`general.timezone`');
});
