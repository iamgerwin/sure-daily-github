import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import yaml from 'js-yaml';

process.env.LOG_LEVEL = 'error';
const { unknownConfigKeys } = await import('../src/config/loader.js');

test('unknownConfigKeys lists unread keys in each checked section with a dotted path', () => {
  const found = unknownConfigKeys({
    reposities: [],
    general: { timezone: 'UTC', dailytarget: 2 },
    schedule: { enabled: true, cron: '0 9 * * *', tz: 'UTC' },
    repositorySelection: { Strategy: 'random' },
    repositories: [{ owner: 'a', repo: 'b' }, { owner: 'c', repo: 'd', commitMsg: 'x' }]
  });
  assert.deepEqual(found, [
    { key: 'reposities', suggestion: null },
    { key: 'general.dailytarget', suggestion: 'general.dailyTarget' },
    { key: 'schedule.tz', suggestion: null },
    { key: 'repositorySelection.Strategy', suggestion: 'repositorySelection.strategy' },
    { key: 'repositories[1].commitMsg', suggestion: null }
  ]);
});

test('unknownConfigKeys leaves free-form and passthrough sections alone', () => {
  assert.deepEqual(unknownConfigKeys({
    repositories: [{ owner: 'a', repo: 'b' }],
    babysit: { anything: true },
    prMaint: { anything: true },
    conflictFixer: { anything: true },
    randomization: { anything: true },
    contentTemplate: { anything: true },
    contentTemplates: [{ anything: true }]
  }), []);
});

test('unknownConfigKeys tolerates sections that are not mappings', () => {
  assert.deepEqual(unknownConfigKeys(null), []);
  assert.deepEqual(unknownConfigKeys([]), []);
  assert.deepEqual(unknownConfigKeys({ general: 'x', schedule: [], repositories: ['me/repo', null] }), []);
  assert.deepEqual(unknownConfigKeys({ repositories: 'me/repo' }), []);
});

test('the shipped example configs use only recognized keys', () => {
  for (const file of ['config/config.example.yaml', 'config/config.test-randomization.yaml']) {
    const raw = yaml.load(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
    assert.deepEqual(unknownConfigKeys(raw), [], file);
  }
});
