import test from 'node:test';
import assert from 'node:assert/strict';
import { appendTail, runProcess } from '../src/utils/process.js';

const LONE_LOW_SURROGATE = /^[\uDC00-\uDFFF]/;

test('appendTail returns the whole output while it fits', () => {
  assert.equal(appendTail('abc', 'def', 6), 'abcdef');
  assert.equal(appendTail('', '😀', 2), '😀');
});

test('appendTail keeps only the last maxChars characters', () => {
  assert.equal(appendTail('abcdef', 'gh', 4), 'efgh');
});

test('appendTail drops the low half of a surrogate pair the cut splits', () => {
  // 'a😀b' is 4 UTF-16 units; the last 2 start inside the emoji
  const tail = appendTail('a😀', 'b', 2);
  assert.equal(tail, 'b');
  assert.doesNotMatch(tail, LONE_LOW_SURROGATE);
});

test('appendTail keeps a surrogate pair the cut does not split', () => {
  assert.equal(appendTail('xa😀', 'b', 3), '😀b');
  assert.equal(appendTail('ab😀', 'c', 3), '😀c');
});

test('runProcess keeps a truncated output tail free of a split surrogate pair', async () => {
  // 256 KiB tail limit (an even number of UTF-16 units): output that ends in
  // one ASCII character after a long run of emoji puts the cut inside an emoji
  const script = 'process.stdout.write("😀".repeat(140000) + "x")';
  const result = await runProcess(process.execPath, ['-e', script]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.length, 256 * 1024 - 1);
  assert.doesNotMatch(result.stdout, LONE_LOW_SURROGATE);
  assert.equal(result.stdout, `${'😀'.repeat((result.stdout.length - 1) / 2)}x`);
});
