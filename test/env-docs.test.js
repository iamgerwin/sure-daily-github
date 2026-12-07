import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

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

// The reverse direction: a variable offered in .env.example that no code reads
// is a setting that silently does nothing (e.g. a DEBUG=... line that never
// enabled debug output; LOG_LEVEL=debug does)
test('every variable in .env.example is read by src/', () => {
  const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const offered = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]);
  assert.ok(offered.length > 0, 'expected .env.example to offer at least one variable');

  const source = listFiles(path.join(root, 'src'), '.js')
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
  const unused = offered.filter(name => !new RegExp(`\\b${name}\\b`).test(source));
  assert.deepEqual(unused, []);
});
