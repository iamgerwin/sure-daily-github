import test from 'node:test';
import assert from 'node:assert/strict';

import { getTemplateDateParts, formatNextIssueTime } from '../src/utils/template-date.js';

// 2026-10-14T23:30:05Z is already Oct 15 in Asia/Manila (UTC+8)
const now = new Date('2026-10-14T23:30:05Z');

test('date and time follow the configured timezone', () => {
  assert.deepEqual(getTemplateDateParts('Asia/Manila', now), {
    date: '2026-10-15',
    time: '07:30:05',
    timestamp: '2026-10-14T23:30:05.000Z'
  });
});

test('defaults to UTC', () => {
  const parts = getTemplateDateParts(undefined, now);
  assert.equal(parts.date, '2026-10-14');
  assert.equal(parts.time, '23:30:05');
});

test('midnight renders as 00, not 24', () => {
  const parts = getTemplateDateParts('UTC', new Date('2026-10-15T00:00:00Z'));
  assert.equal(parts.date, '2026-10-15');
  assert.equal(parts.time, '00:00:00');
});

test('negative offsets roll back to the previous local day', () => {
  const parts = getTemplateDateParts('America/Los_Angeles', new Date('2026-10-15T03:00:00Z'));
  assert.equal(parts.date, '2026-10-14');
  assert.equal(parts.time, '20:00:00');
});

test('template time skips the missing spring-forward hour while timestamp stays UTC', () => {
  assert.deepEqual(getTemplateDateParts('America/New_York', new Date('2026-03-08T06:59:59Z')), {
    date: '2026-03-08',
    time: '01:59:59',
    timestamp: '2026-03-08T06:59:59.000Z'
  });
  assert.deepEqual(getTemplateDateParts('America/New_York', new Date('2026-03-08T07:00:00Z')), {
    date: '2026-03-08',
    time: '03:00:00',
    timestamp: '2026-03-08T07:00:00.000Z'
  });
});

test('the repeated fall-back template time retains distinct UTC timestamps', () => {
  const first = getTemplateDateParts('America/New_York', new Date('2026-11-01T05:30:00Z'));
  const second = getTemplateDateParts('America/New_York', new Date('2026-11-01T06:30:00Z'));
  assert.deepEqual(first, {
    date: '2026-11-01',
    time: '01:30:00',
    timestamp: '2026-11-01T05:30:00.000Z'
  });
  assert.deepEqual(second, {
    date: '2026-11-01',
    time: '01:30:00',
    timestamp: '2026-11-01T06:30:00.000Z'
  });
});

test('fractional-hour timezones carry template dates into the next local year', () => {
  const instant = new Date('2026-12-31T18:20:00Z');
  for (const [timezone, time] of [['Asia/Kolkata', '23:50:00'], ['Asia/Kathmandu', '00:05:00']]) {
    assert.deepEqual(getTemplateDateParts(timezone, instant), {
      date: timezone === 'Asia/Kolkata' ? '2026-12-31' : '2027-01-01',
      time,
      timestamp: '2026-12-31T18:20:00.000Z'
    });
  }
});

test('next issue time on the same local day is HH:MM only', () => {
  // 01:00 and 07:30 on Oct 15 in Asia/Manila
  assert.equal(formatNextIssueTime('Asia/Manila', new Date('2026-10-14T23:30:05Z'), new Date('2026-10-14T17:00:00Z')), '07:30');
});

test('next issue time on a later local day carries its date', () => {
  // 23:30 on Oct 14 UTC, next issue at 02:00 on Oct 15
  assert.equal(formatNextIssueTime('UTC', new Date('2026-10-15T02:00:00Z'), new Date('2026-10-14T23:30:00Z')), '2026-10-15 02:00');
});

test('next issue day is compared in the configured timezone, not UTC', () => {
  // Both instants fall on Oct 15 in Asia/Manila although they straddle UTC midnight
  assert.equal(formatNextIssueTime('Asia/Manila', new Date('2026-10-15T01:00:00Z'), new Date('2026-10-14T23:00:00Z')), '09:00');
  // ...and on different days there, though both are Oct 14 in UTC
  assert.equal(formatNextIssueTime('Asia/Manila', new Date('2026-10-14T17:00:00Z'), new Date('2026-10-14T15:00:00Z')), '2026-10-15 01:00');
});

test('next issue time stays on the same local day across both DST transitions', () => {
  // Spring skips an hour; fall moves the wall clock backwards. Neither changes the day.
  assert.equal(formatNextIssueTime('America/New_York',
    new Date('2026-03-08T07:00:00Z'), new Date('2026-03-08T06:59:59Z')), '03:00');
  assert.equal(formatNextIssueTime('America/New_York',
    new Date('2026-11-01T06:00:00Z'), new Date('2026-11-01T05:59:59Z')), '01:00');
});

test('next issue date crosses the local year at a quarter-hour offset before UTC does', () => {
  assert.equal(formatNextIssueTime('Asia/Kathmandu',
    new Date('2026-12-31T18:20:00Z'), new Date('2026-12-31T18:10:00Z')), '2027-01-01 00:05');
});
