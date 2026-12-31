import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function runCli(args, { cwd, env = {} }) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, LOG_LEVEL: 'error', GITHUB_TOKEN: 'ghp_test', ...env },
    encoding: 'utf8'
  });
}

test('init writes to CONFIG_PATH, not config/ under the working directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-cwd-'));
  const configFile = path.join(dir, 'nested', 'config.yaml');

  const result = runCli(['init'], { cwd, env: { CONFIG_PATH: configFile } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(configFile));
  assert.equal(fs.existsSync(path.join(cwd, 'config')), false);
  // Without --config, start reads the same default path, so npm start applies
  assert.match(result.stdout, /then: npm start\n/);

  // The other commands find it through the same path
  const validate = runCli(['validate'], { cwd, env: { CONFIG_PATH: configFile } });
  assert.equal(validate.status, 0, validate.stderr);
  assert.match(validate.stdout, /Configuration is valid/);
});

test('init --config writes there and refuses to overwrite an existing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const configFile = path.join(dir, 'custom.yaml');

  const first = runCli(['init', '--config', configFile], { cwd: dir });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, new RegExp(`run --dry-run --config ${configFile}`));
  // `npm start` would read the default config path, not the file just written
  assert.match(first.stdout, new RegExp(`then: node src/cli\\.js start --config ${configFile}\\n`));
  assert.doesNotMatch(first.stdout, /npm start/);

  fs.writeFileSync(configFile, 'keep: me\n');
  const second = runCli(['init', '--config', configFile], { cwd: dir });
  assert.equal(second.status, 1);
  assert.equal(fs.readFileSync(configFile, 'utf8'), 'keep: me\n');
});

test('init quotes a --config path with spaces in the commands it prints', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const configFile = path.join(dir, "my configs", "it's.yaml");

  const result = runCli(['init', '--config', configFile], { cwd: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(configFile));

  // Each printed command, pasted into a shell, must pass the file as one argument
  for (const prefix of ['3. Try it: node src/cli.js run --dry-run --config ', '4. To run on a schedule, set schedule.enabled: true, then: node src/cli.js start --config ']) {
    const line = result.stdout.split('\n').find(l => l.startsWith(prefix));
    assert.ok(line, `missing line starting with ${prefix}`);
    const echoed = spawnSync('sh', ['-c', `set -- ${line.slice(prefix.length)}; printf '%s\\n' "$#" "$1"`], { encoding: 'utf8' });
    assert.equal(echoed.status, 0, echoed.stderr);
    assert.equal(echoed.stdout, `1\n${configFile}\n`);
  }
});

test('init template uses the contentTemplate keys the handlers read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const configFile = path.join(dir, 'config.yaml');
  execFileSync(process.execPath, [cliPath, 'init', '--config', configFile], {
    env: { ...process.env, LOG_LEVEL: 'error' },
    encoding: 'utf8'
  });

  const written = yaml.load(fs.readFileSync(configFile, 'utf8'));
  assert.equal(written.contentTemplate.message, undefined);
  assert.equal(typeof written.contentTemplate.title, 'string');
  assert.match(written.contentTemplate.body, /\$\{date\}/);
  assert.match(written.repositories[0].commitMessage, /\$\{date\}/);
});

test('init template leaves branch unset so commits go to the repository default branch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const configFile = path.join(dir, 'config.yaml');
  execFileSync(process.execPath, [cliPath, 'init', '--config', configFile], {
    env: { ...process.env, LOG_LEVEL: 'error' },
    encoding: 'utf8'
  });

  // A hardcoded "main" fails every commit on a repository whose default is
  // "master" (or anything else); unset resolves to the default on GitHub
  const written = yaml.load(fs.readFileSync(configFile, 'utf8'));
  assert.equal('branch' in written.repositories[0], false);

  process.env.GITHUB_TOKEN ??= 'ghp_test';
  const { default: config } = await import('../src/config/loader.js');
  const cfg = config.validate(written);
  assert.equal(cfg.repositories[0].branch, null);
});

test('init template lists every placeholder the commit and issue handlers fill', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const configFile = path.join(dir, 'config.yaml');
  execFileSync(process.execPath, [cliPath, 'init', '--config', configFile], {
    env: { ...process.env, LOG_LEVEL: 'error' },
    encoding: 'utf8'
  });
  const text = fs.readFileSync(configFile, 'utf8');

  const { default: CommitHandler } = await import('../src/github/commit-handler.js');
  const { default: IssueHandler } = await import('../src/github/issue-handler.js');
  const commits = new CommitHandler(null);
  const issues = new IssueHandler(null);
  const now = new Date('2026-03-04T05:06:07Z');

  for (const name of ['date', 'time', 'timestamp', 'repo', 'owner']) {
    const placeholder = `\${${name}}`;
    // Each documented placeholder is one the handlers really replace
    assert.ok(!commits.generateCommitMessage(placeholder, 'r', 'UTC', now, 'o').includes(placeholder), name);
    assert.ok(!commits.generateContent({ body: placeholder }, 'UTC', now, 'r', 'o').includes(placeholder), name);
    assert.ok(!issues.generateIssueContent({ title: placeholder, body: placeholder }, 'UTC', now, 'r', 'o').body.includes(placeholder), name);

    // ...and the generated config names it for both the commit message and contentTemplate
    const commitLine = text.split('\n').find(line => line.trim().startsWith('commitMessage:'));
    const variablesLine = text.split('\n').find(line => line.includes('# Variables:'));
    assert.ok(commitLine.includes(placeholder), `commitMessage comment lacks ${placeholder}`);
    assert.ok(variablesLine.includes(placeholder), `contentTemplate comment lacks ${placeholder}`);
  }
});

test('init refuses a dangling symlink instead of writing through it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-outside-'));
  const target = path.join(outside, 'elsewhere.yaml');
  const configFile = path.join(dir, 'config.yaml');
  fs.symlinkSync(target, configFile);

  const result = runCli(['init', '--config', configFile], { cwd: dir });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /already exists/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.lstatSync(configFile).isSymbolicLink(), true);
});

test('init refuses a directory at the config path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-cli-init-'));
  const configFile = path.join(dir, 'config.yaml');
  fs.mkdirSync(configFile);

  const result = runCli(['init', '--config', configFile], { cwd: dir });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /already exists/);
});
