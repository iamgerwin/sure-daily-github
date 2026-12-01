import test from 'node:test';
import assert from 'node:assert/strict';
import { keepTail } from '../src/utils/process.js';

test('keepTail returns text within the limit unchanged', () => {
  assert.equal(keepTail('abc', 3), 'abc');
  assert.equal(keepTail('', 3), '');
});

test('keepTail keeps the last characters of longer text', () => {
  assert.equal(keepTail('abcdef', 3), 'def');
});

test('keepTail drops the low half of a surrogate pair the cut splits', () => {
  // '😀' is two UTF-16 code units; a 3-unit tail of 'a😀b' starts inside it
  const tail = keepTail('a😀😀b', 4);
  assert.equal(tail, '😀b');
  assert.equal(tail.isWellFormed(), true);
});

test('keepTail keeps a surrogate pair the cut does not split', () => {
  assert.equal(keepTail('a😀b', 3), '😀b');
});
