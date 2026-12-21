import test from 'node:test';
import assert from 'node:assert/strict';
import { REPLY_MARKER, summaryCommentBody } from '../src/core/babysitter.js';
import { MAX_ATTEMPTS } from '../src/utils/babysitter-ledger.js';

const human = { login: 'alice', type: 'User' };

function comment(id, extra = {}) {
  return { id, kind: 'issue_comment', author: 'alice', user: human, url: `https://example.test/${id}`, ...extra };
}

// The list items between the heading and the marker, one per summary entry
function items(body) {
  const lines = body.split('\n');
  const start = lines.indexOf('Babysit update for review feedback on this PR:') + 2;
  const end = lines.indexOf(REPLY_MARKER);
  return lines.slice(start, end).filter(line => line !== '');
}

test('summary keeps a failure with multi-line git stderr on one list item', () => {
  const stderr = [
    'remote: error: GH006: Protected branch update failed for refs/heads/feature.',
    '',
    '- remote: Changes must be made through a pull request.',
    '---',
    ' ! [remote rejected] feature -> feature (protected branch hook declined)'
  ].join('\n');
  const body = summaryCommentBody([
    { comment: comment('c1'), failed: true, error: `git push failed: ${stderr}` },
    { comment: comment('c2'), decision: { action: 'note', reasoning: 'Acknowledged.' } }
  ], null);

  const list = items(body);
  assert.equal(list.length, 2);
  assert.match(list[0], /^- \[comment\]\(https:\/\/example\.test\/c1\) by `alice`: \*\*failed\*\*: /);
  assert.ok(list[0].includes(`failed after ${MAX_ATTEMPTS} attempts (git push failed: remote: error: GH006`));
  assert.ok(list[0].includes('refs/heads/feature. - remote: Changes must be made through a pull request. --- ! [remote rejected]'));
  assert.match(list[1], /\*\*noted\*\*: Acknowledged\.$/);
  assert.ok(body.endsWith(`\n\n${REPLY_MARKER}`));
});

test('summary flattens CRLF and bare CR line breaks in triage reasoning', () => {
  const body = summaryCommentBody([
    { comment: comment('c1'), decision: { action: 'wontfix', reasoning: 'Intentional.\r\n\r\n# Not a heading\rStill the same item.' } }
  ], null);

  const list = items(body);
  assert.deepEqual(list, [
    "- [comment](https://example.test/c1) by `alice`: **won't fix**: Intentional. # Not a heading Still the same item."
  ]);
  assert.ok(!/\r/.test(body));
});

test('summary keeps a fix detail and its changed files on one list item', () => {
  const fix = { commitSha: 'abcdef1234567890', changedFiles: ['src/a.js', 'src/b.js'] };
  const body = summaryCommentBody([
    { comment: comment('c1', { kind: 'review' }), decision: { action: 'fix', reasoning: 'r', plan: 'Rename the helper.\r\nAnd update callers.' } }
  ], fix);

  assert.deepEqual(items(body), [
    '- [review](https://example.test/c1) by `alice`: **fixed**: Fixed in abcdef123456: Rename the helper. And update callers. Changed: `src/a.js`, `src/b.js`'
  ]);
});
