import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fitIssueTitle,
  fitIssueBody,
  graphemeBoundary,
  MAX_ISSUE_TITLE_CHARS,
  MAX_ISSUE_BODY_CHARS
} from '../src/github/issue-limits.js';

test('fitIssueTitle leaves a title at or under the limit unchanged', () => {
  assert.equal(fitIssueTitle('Daily Update - 2026-11-25'), 'Daily Update - 2026-11-25');
  const exact = 'x'.repeat(MAX_ISSUE_TITLE_CHARS);
  assert.equal(fitIssueTitle(exact), exact);
});

test('fitIssueTitle cuts an oversized title to the limit with an ellipsis', () => {
  const title = fitIssueTitle('t'.repeat(MAX_ISSUE_TITLE_CHARS + 50));
  assert.equal(title.length, MAX_ISSUE_TITLE_CHARS);
  assert.ok(title.endsWith('...'));
  assert.ok(title.startsWith('ttt'));
});

test('fitIssueTitle does not leave half of a surrogate pair at the cut', () => {
  // The emoji straddles the cut point (253 code units kept before the ellipsis)
  const title = fitIssueTitle(`${'a'.repeat(252)}😀${'b'.repeat(20)}`);
  assert.ok(title.length <= MAX_ISSUE_TITLE_CHARS);
  assert.equal(title, `${'a'.repeat(252)}...`);
  assert.doesNotMatch(title, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('fitIssueTitle counts UTF-16 code units, so astral characters fit either way GitHub counts', () => {
  // 256 emoji are 256 code points but 512 UTF-16 units. Counting units is the
  // conservative reading of the limit: the result fits whether GitHub counts
  // code points or UTF-16 units.
  const title = fitIssueTitle('😀'.repeat(MAX_ISSUE_TITLE_CHARS));
  assert.ok(title.length <= MAX_ISSUE_TITLE_CHARS);
  assert.ok([...title].length <= MAX_ISSUE_TITLE_CHARS);
  assert.equal(title, '😀'.repeat((MAX_ISSUE_TITLE_CHARS - 3) >> 1) + '...');
});

test('fitIssueTitle does not split a grapheme cluster at the cut', () => {
  const family = '👨‍👩‍👧'; // ZWJ sequence, 8 UTF-16 units
  const flag = '🇯🇵'; // regional-indicator pair, 4 units
  const accented = 'e\u0301'; // letter plus combining acute, 2 units

  // Each cluster starts 1 unit before the 253-unit cut point
  for (const cluster of [family, flag, accented]) {
    const title = fitIssueTitle(`${'a'.repeat(252)}${cluster}${'b'.repeat(20)}`);
    assert.equal(title, `${'a'.repeat(252)}...`, `cut through ${JSON.stringify(cluster)}`);
  }

  // A cluster that ends exactly at the cut point is kept whole
  const kept = fitIssueTitle(`${'a'.repeat(253 - family.length)}${family}${'b'.repeat(20)}`);
  assert.equal(kept, `${'a'.repeat(253 - family.length)}${family}...`);
});

test('fitIssueTitle cuts a degenerate long grapheme cluster instead of dropping the whole title', () => {
  // One base letter followed by 400 combining marks is a single grapheme
  // cluster starting at index 0; backing off to its start would leave '...'
  const zalgo = `x${'\u0301'.repeat(400)}`;
  const title = fitIssueTitle(zalgo);
  assert.equal(title.length, MAX_ISSUE_TITLE_CHARS);
  assert.equal(title, `x${'\u0301'.repeat(252)}...`);

  // Same after a short prefix: the prefix and part of the run are kept
  const prefixed = fitIssueTitle(`Bug: ${zalgo}`);
  assert.equal(prefixed, `Bug: x${'\u0301'.repeat(247)}...`);
});

test('fitIssueTitle still backs off over a realistic long emoji cluster', () => {
  // Family with skin tones: 19 UTF-16 units, within the back-off allowance
  const family = '👨🏻‍👩🏻‍👧🏻‍👦🏻';
  assert.equal(family.length, 19);
  const title = fitIssueTitle(`${'a'.repeat(250)}${family}${'b'.repeat(20)}`);
  assert.equal(title, `${'a'.repeat(250)}...`);
});

test('graphemeBoundary backs off at most MAX_GRAPHEME_BACKOFF units, even for a legitimate long cluster', () => {
  // A ZWJ chain of eight skin-toned people is one 39-unit grapheme cluster
  const chain = Array(8).fill('👨🏻').join('\u200d');
  assert.equal(chain.length, 39);
  const cut = 253;

  // Cluster starts exactly 32 units before the cut: kept whole by backing off
  const within = `${'a'.repeat(cut - 32)}${chain}${'b'.repeat(20)}`;
  assert.equal(graphemeBoundary(within, cut), cut - 32);

  // Cluster starts 33 units back: accepted trade-off, cut on a code-point
  // boundary (here before a surrogate pair, so one unit short of the limit)
  const beyond = `${'a'.repeat(cut - 33)}${chain}${'b'.repeat(20)}`;
  assert.equal(graphemeBoundary(beyond, cut), cut - 1);
  const title = fitIssueTitle(beyond);
  assert.ok(title.length <= MAX_ISSUE_TITLE_CHARS);
  assert.ok(title.startsWith(`${'a'.repeat(cut - 33)}👨🏻\u200d`));
  assert.ok(title.endsWith('...'));
  // The partial cluster is still well-formed: no lone surrogate
  assert.ok(title.isWellFormed());
});

test('graphemeBoundary without Intl.Segmenter does not split a surrogate pair', () => {
  const text = `ab😀cd`; // the emoji occupies units 2 and 3
  // A cut between the two halves backs off to before the emoji
  assert.equal(graphemeBoundary(text, 3, null), 2);
  // Cuts on either side of the pair are kept as they are
  assert.equal(graphemeBoundary(text, 2, null), 2);
  assert.equal(graphemeBoundary(text, 4, null), 4);
  // Limit 0 and limits at or past the end
  assert.equal(graphemeBoundary(text, 0, null), 0);
  assert.equal(graphemeBoundary(text, text.length, null), text.length);
  assert.equal(graphemeBoundary(text, 99, null), text.length);
  // A leading emoji cut in half leaves nothing rather than a lone surrogate
  assert.equal(graphemeBoundary('😀x', 1, null), 0);
});

test('graphemeBoundary without Intl.Segmenter cuts combining marks per code point', () => {
  // Without a segmenter only surrogate pairs are protected
  assert.equal(graphemeBoundary('ae\u0301z', 2, null), 2);
});

test('fitIssueBody cuts an oversized body with a truncation note', () => {
  const body = fitIssueBody('line\n'.repeat(MAX_ISSUE_BODY_CHARS));
  assert.ok(body.length <= MAX_ISSUE_BODY_CHARS);
  assert.match(body, /truncated to fit GitHub's issue size limit\)$/);
  assert.ok(body.startsWith('line\nline\n'));
});

test('fitIssueBody leaves a body at the limit unchanged', () => {
  const body = 'b'.repeat(MAX_ISSUE_BODY_CHARS);
  assert.equal(fitIssueBody(body), body);
});

test('non-string values pass through untouched', () => {
  assert.equal(fitIssueTitle(undefined), undefined);
  assert.equal(fitIssueBody(null), null);
});
