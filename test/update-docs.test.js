import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

// The repository's default (and only long-lived) branch is master: an update
// step that pulls another branch fails with "couldn't find remote ref" and
// leaves the deployed copy on old code.
const DOCS = ['DEPLOYMENT.md', 'SETUP_COMPLETE.md', 'deployment/DEPLOYMENT.md', 'README.md'];

test('update instructions pull master, the default branch', () => {
  for (const doc of DOCS) {
    for (const [, branch] of read(doc).matchAll(/git pull origin (\S+)/g)) {
      assert.equal(branch, 'master', `${doc} pulls origin ${branch}`);
    }
  }
});
