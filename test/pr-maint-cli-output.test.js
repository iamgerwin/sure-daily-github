import test from 'node:test';
import assert from 'node:assert/strict';
import { describePrMaintResult } from '../src/core/pr-maint.js';

const texts = (lines) => lines.map(line => line.text);
const GRAPHQL_ERROR = 'Request failed due to following response errors:\n - Could not resolve to a Repository\n - Something else went wrong';

test('a repository whose snapshot failed prints the multi-line GraphQL error on one stderr line', () => {
  const lines = describePrMaintResult({ owner: 'me', repo: 'app', success: false, error: GRAPHQL_ERROR, prs: [] });

  assert.deepEqual(lines, [{
    error: true,
    text: '❌ me/app: Request failed due to following response errors: - Could not resolve to a Repository - Something else went wrong'
  }]);
});

test('a skipped or paused repository prints one stdout line', () => {
  assert.deepEqual(describePrMaintResult({ owner: 'me', repo: 'app', skipped: true, reason: 'not in\nthe allowlist', prs: [] }), [
    { error: false, text: '⏭️  me/app: not in the allowlist' }
  ]);
  assert.deepEqual(describePrMaintResult({ owner: 'me', repo: 'app', paused: true, prs: [] }), [
    { error: false, text: '⏭️  me/app: paused by the dashboard issue' }
  ]);
});

test('pull request rows keep the existing layout for denied, planned and pending entries', () => {
  const lines = describePrMaintResult({
    owner: 'me',
    repo: 'app',
    dashboard: 'done',
    notOpen: 9,
    prs: [
      {
        number: 7,
        lifecycle: 'status/awaiting-ai-review',
        priority: 'high',
        changed: true,
        pending: [],
        outcomes: [
          { status: 'denied', detail: 'add label status/needs-human', rule: 'mode', reason: 'shadow mode only writes the dashboard issue' },
          { status: 'planned', detail: 'remove label status/babysit', rule: null, reason: null }
        ]
      },
      { number: 8, skip: 'draft', changed: false, pending: ['add label a', 'remove label b'], outcomes: [] }
    ]
  });

  assert.deepEqual(texts(lines), [
    '📋 me/app (dashboard done)',
    '   #9 is not an open pull request; no pull request was acted on',
    '   #7     status/awaiting-ai-review [high]',
    '      denied   add label status/needs-human (mode: shadow mode only writes the dashboard issue)',
    '      planned  remove label status/babysit',
    '   #8     skipped (draft) [unchanged]',
    '      pending  add label a; remove label b'
  ]);
  assert.ok(lines.every(line => !line.error));
});

test('a failed write shows its error as the reason, folded onto the row', () => {
  const lines = describePrMaintResult({
    owner: 'me',
    repo: 'app',
    dashboard: 'unchanged',
    prs: [{
      number: 7,
      lifecycle: null,
      changed: true,
      pending: [],
      outcomes: [
        { status: 'error', detail: 'add label status/babysit', rule: null, reason: GRAPHQL_ERROR },
        { status: 'denied', detail: 'comment sticky', rule: 'rate', reason: 'hourly cap\r\nreached' }
      ]
    }]
  });

  assert.deepEqual(texts(lines), [
    '📋 me/app (dashboard unchanged)',
    '   #7     none',
    '      error    add label status/babysit (Request failed due to following response errors: - Could not resolve to a Repository - Something else went wrong)',
    '      denied   comment sticky (rate: hourly cap reached)'
  ]);
  assert.ok(lines.every(line => !/[\r\n]/.test(line.text)));
});
