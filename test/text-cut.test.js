import test from 'node:test';
import assert from 'node:assert/strict';
import { headChars, tailChars } from '../src/utils/text-cut.js';
import { buildTriagePrompt } from '../src/utils/review-engine.js';
import { normalizeComments } from '../src/core/babysitter.js';

const EMOJI = '\u{1F600}'; // two UTF-16 code units
const hasLoneSurrogate = (text) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

test('headChars returns text within the limit unchanged', () => {
  assert.equal(headChars('abc', 3), 'abc');
  assert.equal(headChars('', 0), '');
  assert.equal(headChars(`a${EMOJI}`, 3), `a${EMOJI}`);
});

test('headChars cuts at max when no pair straddles the cut', () => {
  assert.equal(headChars('abcdef', 4), 'abcd');
  assert.equal(headChars(`${EMOJI}bc`, 2), EMOJI);
  assert.equal(headChars('abc', 0), '');
});

test('headChars drops a high surrogate whose pair would be cut off', () => {
  assert.equal(headChars(`a${EMOJI}b`, 2), 'a');
  assert.equal(headChars(`${EMOJI}b`, 1), '');
});

test('tailChars returns text within the limit unchanged', () => {
  assert.equal(tailChars('abc', 3), 'abc');
  assert.equal(tailChars(`${EMOJI}a`, 3), `${EMOJI}a`);
});

test('tailChars keeps the last max code units when no pair straddles the cut', () => {
  assert.equal(tailChars('abcdef', 2), 'ef');
  assert.equal(tailChars(`ab${EMOJI}`, 2), EMOJI);
  assert.equal(tailChars('abc', 0), '');
});

test('tailChars drops a low surrogate whose pair would be cut off', () => {
  assert.equal(tailChars(`a${EMOJI}b`, 2), 'b');
  assert.equal(tailChars(`a${EMOJI}`, 1), '');
});

test('both cuts leave an already lone surrogate in the input alone', () => {
  assert.equal(headChars('a\ud83dbc', 2), 'a\ud83d');
  assert.equal(tailChars('ab\ude00c', 2), '\ude00c');
});

test('the triage prompt diff truncation keeps an emoji at the cut whole', () => {
  const diff = `${'a'.repeat(59999)}${EMOJI}tail`;
  const prompt = buildTriagePrompt({
    pr: { number: 1, title: 't', repoFullName: 'o/r', baseRef: 'master' },
    comments: [],
    diff,
    outputFile: '/tmp/out.json'
  });
  assert.ok(prompt.includes(`${'a'.repeat(59999)}\n... (truncated)`));
  assert.equal(hasLoneSurrogate(prompt), false);
});

test('a long review comment diff hunk keeps an emoji at the cut whole', () => {
  const hunk = `head${EMOJI}${'b'.repeat(1999)}`;
  const [comment] = normalizeComments({
    reviewComments: [{ id: 1, user: { login: 'rev' }, body: 'fix', path: 'a.js', line: 1, diff_hunk: hunk }]
  });
  assert.equal(comment.diffHunk, 'b'.repeat(1999));
  assert.equal(hasLoneSurrogate(comment.diffHunk), false);
  assert.equal(JSON.stringify(comment.diffHunk).includes('\\u'), false);
});
