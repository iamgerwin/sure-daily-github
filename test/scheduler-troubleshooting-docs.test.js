import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../src/config/loader.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseRepo = { owner: 'me', repo: 'demo' };

function section(heading) {
  const doc = fs.readFileSync(path.join(root, 'docs/SCHEDULER.md'), 'utf8');
  const text = doc.split(`### ${heading}`)[1]?.split('\n### ')[0];
  assert.ok(text, `docs/SCHEDULER.md should have a "${heading}" section`);
  return text;
}

function timezoneErrors(timezone) {
  try {
    config.validate({ general: { timezone }, repositories: [baseRepo] }, { requireToken: false });
    return null;
  } catch (error) {
    return error.message;
  }
}

// The section once told users to pick a name from /usr/share/zoneinfo, which
// holds entries Node's built-in timezone data (what validation uses) rejects
test('the timezone troubleshooting examples are rejected the way the docs say', () => {
  const text = section('Timezone Issues');
  assert.doesNotMatch(text, /ls \/usr\/share\/zoneinfo/);

  const rejected = text.match(/for example ([^)]+)\)/)?.[1].match(/`([^`]+)`/g)?.map(name => name.slice(1, -1));
  assert.ok(rejected?.length, 'the section should name zoneinfo entries that are rejected');
  for (const name of rejected) {
    const message = timezoneErrors(name);
    assert.ok(message, `${name} should fail validation`);
    assert.ok(message.includes(`general.timezone is not a valid IANA timezone: ${name}`), message);
  }
  assert.ok(text.includes('`general.timezone is not a valid IANA timezone: <name>`'));
});

test('the timezone one-liner accepts the name it shows and rejects an unknown one', () => {
  const text = section('Timezone Issues');
  const name = text.match(/toLocaleString\("en-US", \{ timeZone: "([^"]+)" \}\)/)?.[1];
  assert.ok(name, 'the section should show a Node.js timezone check');
  assert.equal(timezoneErrors(name), null);
  assert.doesNotThrow(() => new Date().toLocaleString('en-US', { timeZone: name }));
  assert.throws(
    () => new Date().toLocaleString('en-US', { timeZone: 'posix/Asia/Manila' }),
    /^RangeError: Invalid time zone specified/
  );
});

// state.json alone misses advanced issue mode, which counts in issue-state.json
test('the no-issues troubleshooting points to status and names both state files', () => {
  const text = section('No Issues/Commits Created');
  assert.match(text, /node src\/cli\.js status/);
  for (const name of ['data/state.json', 'data/issue-state.json', 'SDG_STATE_FILE', 'SDG_ISSUE_STATE_FILE']) {
    assert.ok(text.includes(`\`${name}\``), `the section should name ${name}`);
  }
  assert.doesNotMatch(text, /cat data\/state\.json/);
});
