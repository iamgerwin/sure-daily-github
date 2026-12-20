import test from 'node:test';
import assert from 'node:assert/strict';
import { describeBabysitResult } from '../src/core/babysitter.js';

const texts = (lines) => lines.map(line => line.text);

test('a dry-run plan prints multi-line engine reasoning as one indented line', () => {
  const lines = describeBabysitResult({
    owner: 'me',
    repo: 'app',
    number: 7,
    planned: [
      { action: 'wontfix', id: 'c1', author: 'bob', reasoning: 'Intentional.\r\n\r\n- not a new entry\rstill c1  ' },
      { action: 'fix', id: 'c2', author: 'amy', reasoning: 'Rename the helper.' }
    ],
    undecided: ['c3']
  });

  assert.deepEqual(texts(lines), [
    '📝 me/app#7: 2 planned action(s)',
    '   wontfix c1 by bob: Intentional. - not a new entry still c1',
    '   fix     c2 by amy: Rename the helper.',
    '   ???     c3: no triage decision'
  ]);
  assert.ok(lines.every(line => !line.error));
  assert.ok(lines.every(line => !/[\r\n]/.test(line.text)));
});

test('a failed comment keeps multi-line git stderr on its own stderr line', () => {
  const lines = describeBabysitResult({
    owner: 'me',
    repo: 'app',
    number: 7,
    counts: { addressed: 1, deferred: 0, wontfix: 0, noted: 0, failed: 1 },
    commitSha: '0123456789abcdef0123',
    failures: [{ id: 'c4', error: 'git push failed: remote: rejected\n\n ! [remote rejected] HEAD -> feature\n' }]
  });

  assert.deepEqual(lines, [
    { error: false, text: '🔧 me/app#7: addressed 1, deferred 0, wontfix 0, noted 0, failed 1 (pushed 0123456789ab)' },
    { error: true, text: '   ❌ c4: git push failed: remote: rejected ! [remote rejected] HEAD -> feature' }
  ]);
});

test('a pull request error and skip reason print as one line each', () => {
  assert.deepEqual(describeBabysitResult({ owner: 'me', repo: 'app', number: 2, error: 'clone failed:\nfatal: repository not found\n' }), [
    { error: true, text: '❌ me/app#2: clone failed: fatal: repository not found' }
  ]);
  assert.deepEqual(describeBabysitResult({ owner: 'me', repo: 'app', skipped: true, reason: 'no labeled pull requests' }), [
    { error: false, text: '⏭️  me/app: no labeled pull requests' }
  ]);
});

test('a missing reasoning or failure text prints empty instead of undefined', () => {
  const planned = describeBabysitResult({ owner: 'me', repo: 'app', number: 1, planned: [{ action: 'noted', id: 'c5', author: 'eve' }] });
  assert.equal(planned[1].text, '   noted   c5 by eve: ');

  const failed = describeBabysitResult({
    owner: 'me',
    repo: 'app',
    number: 1,
    counts: { addressed: 0, deferred: 0, wontfix: 0, noted: 0, failed: 1 },
    failures: [{ id: 'c6' }]
  });
  assert.equal(failed[1].text, '   ❌ c6: ');
});
