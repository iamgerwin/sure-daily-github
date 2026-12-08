import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadEnv, APP_ENV_FILE } from '../src/config/env.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-env-'));
  const cwd = path.join(dir, 'cwd');
  const app = path.join(dir, 'app');
  fs.mkdirSync(cwd);
  fs.mkdirSync(app);
  return { dir, cwd, appEnvFile: path.join(app, '.env') };
}

test('APP_ENV_FILE is the .env in the install directory', () => {
  assert.equal(APP_ENV_FILE, path.join(root, '.env'));
});

test('loads the install directory .env when the working directory has none', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\n');

  const env = {};
  loadEnv({ cwd, appEnvFile, processEnv: env });

  assert.equal(env.GITHUB_TOKEN, 'ghp_from_app');
});

test('the working directory .env wins and the install directory .env fills the gaps', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, '.env'), 'GITHUB_TOKEN=ghp_from_cwd\n');
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\nLOG_LEVEL=debug\n');

  const env = {};
  loadEnv({ cwd, appEnvFile, processEnv: env });

  assert.equal(env.GITHUB_TOKEN, 'ghp_from_cwd');
  assert.equal(env.LOG_LEVEL, 'debug');
});

test('variables already in the environment are never overridden', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, '.env'), 'GITHUB_TOKEN=ghp_from_cwd\n');
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\n');

  const env = { GITHUB_TOKEN: 'ghp_from_service' };
  loadEnv({ cwd, appEnvFile, processEnv: env });

  assert.equal(env.GITHUB_TOKEN, 'ghp_from_service');
});

test('reads one file once when the working directory is the install directory', (t) => {
  const { dir, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\n');

  const env = {};
  const files = loadEnv({ cwd: path.dirname(appEnvFile), appEnvFile, processEnv: env });

  assert.deepEqual(files, [appEnvFile]);
  assert.equal(env.GITHUB_TOKEN, 'ghp_from_app');
});

test('a missing .env in both places loads nothing and does not throw', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const env = {};
  assert.doesNotThrow(() => loadEnv({ cwd, appEnvFile, processEnv: env }));
  assert.deepEqual(env, {});
});

test('an unreadable working directory .env falls back to the install file and recovers after repair', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwdEnvFile = path.join(cwd, '.env');
  // A directory fails readFileSync even when the tests run as root.
  fs.mkdirSync(cwdEnvFile);
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\nLOG_LEVEL=debug\n');

  const env = {};
  assert.doesNotThrow(() => loadEnv({ cwd, appEnvFile, processEnv: env }));
  assert.deepEqual(env, { GITHUB_TOKEN: 'ghp_from_app', LOG_LEVEL: 'debug' });

  fs.rmdirSync(cwdEnvFile);
  fs.writeFileSync(cwdEnvFile, 'GITHUB_TOKEN=ghp_from_repaired_cwd\n');
  const freshEnv = {};
  loadEnv({ cwd, appEnvFile, processEnv: freshEnv });
  assert.deepEqual(freshEnv, { GITHUB_TOKEN: 'ghp_from_repaired_cwd', LOG_LEVEL: 'debug' });

  // Reloading must not overwrite values already populated in this environment.
  loadEnv({ cwd, appEnvFile, processEnv: env });
  assert.deepEqual(env, { GITHUB_TOKEN: 'ghp_from_app', LOG_LEVEL: 'debug' });
});

test('an unreadable install .env preserves working directory values and fills gaps after repair', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, '.env'), 'GITHUB_TOKEN=ghp_from_cwd\n');
  fs.mkdirSync(appEnvFile);

  const env = { SDG_STATE_FILE: 'service-state.json' };
  assert.doesNotThrow(() => loadEnv({ cwd, appEnvFile, processEnv: env }));
  assert.deepEqual(env, { SDG_STATE_FILE: 'service-state.json', GITHUB_TOKEN: 'ghp_from_cwd' });

  fs.rmdirSync(appEnvFile);
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\nLOG_LEVEL=debug\nSDG_STATE_FILE=app-state.json\n');
  loadEnv({ cwd, appEnvFile, processEnv: env });
  assert.deepEqual(env, {
    SDG_STATE_FILE: 'service-state.json',
    GITHUB_TOKEN: 'ghp_from_cwd',
    LOG_LEVEL: 'debug'
  });
});

test('explicitly empty environment values are not filled from either .env file', (t) => {
  const { dir, cwd, appEnvFile } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, '.env'), 'GITHUB_TOKEN=ghp_from_cwd\nLOG_LEVEL=\n');
  fs.writeFileSync(appEnvFile, 'GITHUB_TOKEN=ghp_from_app\nLOG_LEVEL=debug\nSDG_STATE_FILE=app-state.json\n');

  const env = { GITHUB_TOKEN: '' };
  loadEnv({ cwd, appEnvFile, processEnv: env });
  assert.deepEqual(env, { GITHUB_TOKEN: '', LOG_LEVEL: '', SDG_STATE_FILE: 'app-state.json' });
});
