import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { shellQuote } from '../src/utils/shell-quote.js';

test('shellQuote leaves a plain path as it is', () => {
  assert.equal(shellQuote('/home/me/config/sdg.yaml'), '/home/me/config/sdg.yaml');
  assert.equal(shellQuote('config/my_config-v2.yaml'), 'config/my_config-v2.yaml');
});

test('shellQuote single-quotes a path with spaces or shell metacharacters', () => {
  assert.equal(shellQuote('/tmp/my configs/sdg.yaml'), "'/tmp/my configs/sdg.yaml'");
  assert.equal(shellQuote('/tmp/$HOME/a.yaml'), "'/tmp/$HOME/a.yaml'");
  assert.equal(shellQuote("/tmp/it's.yaml"), "'/tmp/it'\\''s.yaml'");
  assert.equal(shellQuote(''), "''");
});

test('a quoted value reads back as the same single word in a POSIX shell', { skip: process.platform === 'win32' }, () => {
  for (const value of ['/tmp/my configs/a b.yaml', "/tmp/it's.yaml", '/tmp/$(id)`x`;&|*?.yaml', '/tmp/tab\there.yaml', '-x', '']) {
    const result = spawnSync('sh', ['-c', `set -- ${shellQuote(value)}; printf '%s\\n' "$#" "$1"`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `1\n${value}\n`, value);
  }
});
