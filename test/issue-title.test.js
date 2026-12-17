import test from 'node:test';
import assert from 'node:assert/strict';
import { fitIssueTitle } from '../src/utils/issue-title.js';
import { MAX_ISSUE_TITLE_LENGTH } from '../src/config/loader.js';

test('fitIssueTitle keeps a title at or under the limit unchanged', () => {
  assert.equal(fitIssueTitle('Daily Update'), 'Daily Update');
  const exact = 'x'.repeat(MAX_ISSUE_TITLE_LENGTH);
  assert.equal(fitIssueTitle(exact), exact);
});

test('fitIssueTitle cuts a longer title to the limit and ends it with an ellipsis', () => {
  const title = fitIssueTitle('a'.repeat(300));
  assert.equal([...title].length, MAX_ISSUE_TITLE_LENGTH);
  assert.equal(title, `${'a'.repeat(MAX_ISSUE_TITLE_LENGTH - 1)}…`);
});

test('fitIssueTitle counts code points and never splits an emoji', () => {
  const title = fitIssueTitle('🚀'.repeat(300));
  assert.equal([...title].length, MAX_ISSUE_TITLE_LENGTH);
  assert.equal(title, `${'🚀'.repeat(MAX_ISSUE_TITLE_LENGTH - 1)}…`);
  assert.equal(title.includes('�'), false);
});

test('fitIssueTitle drops trailing whitespace before the ellipsis', () => {
  const title = fitIssueTitle(`${'a'.repeat(250)}${' '.repeat(10)}tail`, 256);
  assert.equal(title, `${'a'.repeat(250)}…`);
});
