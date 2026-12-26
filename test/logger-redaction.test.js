import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Logger, redactLogText, LOG_REDACTED } from '../src/utils/logger.js';

const CLASSIC = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
const FINE_GRAINED = `github_pat_${'11ABCDEFG0'.repeat(3)}_xyz`;
const ANTHROPIC = `sk-ant-api03-${'k9_Z-'.repeat(6)}`;

function captureConsole(fn) {
  const original = { log: console.log, error: console.error };
  const lines = [];
  console.log = (line) => lines.push(line);
  console.error = (line) => lines.push(line);
  try {
    fn();
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
  return lines;
}

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('redactLogText replaces GitHub and Anthropic token shapes', () => {
  const text = `classic ${CLASSIC} fine ${FINE_GRAINED} key ${ANTHROPIC} server ghs_${'x'.repeat(36)}`;
  const redacted = redactLogText(text, {});
  assert.equal(redacted, `classic ${LOG_REDACTED} fine ${LOG_REDACTED} key ${LOG_REDACTED} server ${LOG_REDACTED}`);
});

test('redactLogText leaves bare prefixes and short identifiers readable', () => {
  const text = 'using ghs_token, ghp_short and sk-ant- in config';
  assert.equal(redactLogText(text, {}), text);
});

test('redactLogText replaces every copy of the configured GITHUB_TOKEN, whatever its format', () => {
  const legacy = '0123456789abcdef0123456789abcdef01234567';
  const text = `Authorization: token ${legacy}; again ${legacy}`;
  assert.equal(
    redactLogText(text, { GITHUB_TOKEN: ` ${legacy}\n` }),
    `Authorization: token ${LOG_REDACTED}; again ${LOG_REDACTED}`
  );
});

test('redactLogText ignores a blank or implausibly short GITHUB_TOKEN', () => {
  const text = 'abc and some other text';
  assert.equal(redactLogText(text, { GITHUB_TOKEN: '' }), text);
  assert.equal(redactLogText(text, { GITHUB_TOKEN: '   ' }), text);
  assert.equal(redactLogText(text, { GITHUB_TOKEN: 'abc' }), text);
});

test('a token in the message or nested meta never reaches the console or the log file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-logger-redact-'));
  const configured = 'configured-token-value-1234';
  try {
    const lines = withEnv({ GITHUB_TOKEN: configured, LOG_LEVEL: 'info', LOG_RETENTION_DAYS: undefined }, () =>
      captureConsole(() => {
        const fileLogger = new Logger({ logDir: dir, color: false });
        fileLogger.warn(`Babysit test gate failed with ${CLASSIC}`, {
          output: `line 1\nexport KEY=${ANTHROPIC}\nusing ${configured}`,
          nested: { error: { message: `bad credentials ${FINE_GRAINED}` } }
        });
      })
    );

    const [file] = fs.readdirSync(dir);
    const written = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const output of [lines.join('\n'), written]) {
      for (const secret of [CLASSIC, ANTHROPIC, FINE_GRAINED, configured]) {
        assert.ok(!output.includes(secret), `leaked ${secret}`);
      }
      assert.match(output, /Babysit test gate failed with \[redacted\]/);
      assert.match(output, /export KEY=\[redacted\]/);
      assert.match(output, /bad credentials \[redacted\]/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lines without secrets are written unchanged', () => {
  const logger = new Logger({ logDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-logger-redact-')), color: false });
  try {
    const now = new Date('2026-12-26T00:00:00Z');
    const line = withEnv({ GITHUB_TOKEN: undefined }, () =>
      logger.format('info', 'Daily commit created', { owner: 'o', repo: 'r', sha: 'abc123' }, now)
    );
    assert.equal(line, '[2026-12-26T00:00:00.000Z] [INFO] Daily commit created {"owner":"o","repo":"r","sha":"abc123"}');
  } finally {
    fs.rmSync(logger.logDir, { recursive: true, force: true });
  }
});
