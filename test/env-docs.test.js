import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('state documentation explains both .env locations and their precedence', () => {
  const docs = fs.readFileSync(path.join(root, 'docs/STATE.md'), 'utf8');
  const overrides = docs.split('## Overriding State Path')[1]?.split('\n## ')[0];
  assert.ok(overrides, 'expected a state-path override section');
  assert.match(overrides, /working directory's `\.env` is read first/);
  assert.match(overrides, /install directory's `\.env` then fills any variable still unset/);
  assert.match(overrides, /already set in the environment takes precedence over both files/);
  assert.match(overrides, /`SDG_STATE_FILE` and `SDG_ISSUE_STATE_FILE`/);
  assert.match(overrides, /files are loaded before either state store reads its override/);
});

function listFiles(dir, ext) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full, ext);
    return entry.name.endsWith(ext) ? [full] : [];
  });
}

// Variables are read directly (process.env.NAME) or by name through
// ledgerFilePath('NAME', ...), which looks them up as process.env[envName]
const ENV_READS = [
  /process\.env\.([A-Z][A-Z0-9_]*)/g,
  /ledgerFilePath\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g
];

function envVarsReadBySource() {
  const names = new Set();
  for (const file of listFiles(path.join(root, 'src'), '.js')) {
    const source = fs.readFileSync(file, 'utf8');
    for (const pattern of ENV_READS) {
      for (const match of source.matchAll(pattern)) names.add(match[1]);
    }
  }
  return [...names].sort();
}

// A new indirect lookup would be invisible to the documentation check above,
// so any process.env[...] outside ledgerFilePath fails here until ENV_READS
// learns how to find the names it reads
test('every dynamic environment lookup in src/ is one ENV_READS covers', () => {
  const dynamic = listFiles(path.join(root, 'src'), '.js').flatMap(file =>
    [...fs.readFileSync(file, 'utf8').matchAll(/process\.env\[([^\]]+)\]/g)]
      .map(match => `${path.relative(root, file)}: process.env[${match[1]}]`)
  );
  assert.deepEqual(dynamic, ['src/utils/ledger-file.js: process.env[envName]']);
});

test('the documentation check sees the ledger overrides read through ledgerFilePath', () => {
  const vars = envVarsReadBySource();
  for (const name of ['SDG_BABYSITTER_STATE_FILE', 'SDG_CONFLICT_FIXER_STATE_FILE', 'SDG_PR_MAINT_STATE_FILE']) {
    assert.ok(vars.includes(name), `expected ${name} among the variables src/ reads`);
  }
});

// An override nobody can find is as good as none: every variable the code
// reads must be named in the README, a doc, or .env.example
test('every environment variable read by src/ is documented', () => {
  const docs = [
    path.join(root, 'README.md'),
    path.join(root, '.env.example'),
    ...listFiles(path.join(root, 'docs'), '.md')
  ].map(file => fs.readFileSync(file, 'utf8')).join('\n');

  const vars = envVarsReadBySource();
  assert.ok(vars.length > 0, 'expected src/ to read at least one environment variable');
  const undocumented = vars.filter(name => !new RegExp(`\\b${name}\\b`).test(docs));
  assert.deepEqual(undocumented, []);
});

// The scripts read some settings from the app's .env themselves, through
// dotenv_value NAME directly or app_path NAME (which falls back to it), so the
// health check and verify-status see what an install configured there
function envVarsReadFromDotenvByScripts() {
  const names = new Set();
  for (const file of listFiles(path.join(root, 'scripts'), '.sh')) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\b(?:dotenv_value|app_path)\s+([A-Z][A-Z0-9_]*)\b/g)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

// The reverse direction: a variable offered in .env.example that no code reads
// is a setting that silently does nothing (e.g. a DEBUG=... line that never
// enabled debug output; LOG_LEVEL=debug does). A variable only the scripts
// read from the app's .env counts as read.
test('every variable in .env.example is read by src/ or from .env by scripts/', () => {
  const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const offered = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]);
  assert.ok(offered.length > 0, 'expected .env.example to offer at least one variable');

  const source = listFiles(path.join(root, 'src'), '.js')
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
  const scriptReads = new Set(envVarsReadFromDotenvByScripts());
  const unused = offered.filter(name => !scriptReads.has(name) && !new RegExp(`\\b${name}\\b`).test(source));
  assert.deepEqual(unused, []);
});

// HEARTBEAT_MAX_AGE_MINUTES is read from the app's .env by the health check
// but by nothing in src/, so the src/ checks below never required it in the
// template an install copies, and the hang check stayed hard to find there
test('every variable the scripts read from the app .env is offered in .env.example', () => {
  const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const offered = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]));

  const read = envVarsReadFromDotenvByScripts();
  for (const name of ['HEARTBEAT_MAX_AGE_MINUTES', 'SDG_HEARTBEAT_FILE', 'CONFIG_PATH']) {
    assert.ok(read.includes(name), `expected ${name} among the variables scripts/ read from .env`);
  }
  assert.deepEqual(read.filter(name => !offered.has(name)), []);
});

// .env.example is the template an install copies into its .env: an override
// documented only in docs/ is easy to miss there, e.g. SDG_MAX_EXECUTION_MINUTES,
// without which a hung execution is never detected. Every variable src/ reads,
// directly or through ledgerFilePath(), must be offered (commented out is fine).
test('every environment variable read by src/ is offered in .env.example', () => {
  const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const offered = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]));

  const read = new Set(envVarsReadBySource());
  for (const file of listFiles(path.join(root, 'src'), '.js')) {
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/ledgerFilePath\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g)) {
      read.add(match[1]);
    }
  }
  assert.ok(read.has('SDG_BABYSITTER_STATE_FILE'), 'expected ledgerFilePath() overrides to be collected');

  const missing = [...read].filter(name => !offered.has(name)).sort();
  assert.deepEqual(missing, []);
});
