import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { scrubEnv } from '../src/utils/git.js';
import { detectTestCommand, runTestCommand, killActiveTests, tailLines, describeStepFailure, MAKE_TEST_COMMAND } from '../src/utils/test-detector.js';

function repoDir(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-detect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

const pkg = (scripts) => JSON.stringify({ name: 'x', scripts });

test('detectTestCommand prefers the configured testCommand', (t) => {
  const dir = repoDir(t, { 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(dir, { testCommand: 'make check' }), { install: null, test: 'make check' });
});

test('detectTestCommand still installs dependencies for a configured testCommand', (t) => {
  const locked = repoDir(t, { 'package.json': pkg({ test: 'node --test' }), 'package-lock.json': '{}' });
  const repo = { testCommand: 'npm run test:unit' };
  assert.deepEqual(detectTestCommand(locked, repo, { installDeps: true }), { install: 'npm ci', test: 'npm run test:unit' });
  assert.deepEqual(detectTestCommand(locked, repo, { installDeps: false }), { install: null, test: 'npm run test:unit' });

  const unlocked = repoDir(t, { 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(unlocked, repo, { installDeps: true }), { install: null, test: 'npm run test:unit' });
});

test('detectTestCommand uses npm test, installing only when a lockfile exists', (t) => {
  const plain = repoDir(t, { 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(plain), { install: null, test: 'npm test' });

  const locked = repoDir(t, { 'package.json': pkg({ test: 'node --test' }), 'package-lock.json': '{}' });
  assert.deepEqual(detectTestCommand(locked), { install: 'npm ci', test: 'npm test' });
  assert.deepEqual(detectTestCommand(locked, {}, { installDeps: false }), { install: null, test: 'npm test' });
});

test('detectTestCommand installs from an npm-shrinkwrap.json without a package-lock.json', (t) => {
  const shrinkwrapped = repoDir(t, { 'package.json': pkg({ test: 'node --test' }), 'npm-shrinkwrap.json': '{}' });
  assert.deepEqual(detectTestCommand(shrinkwrapped), { install: 'npm ci', test: 'npm test' });
  assert.deepEqual(detectTestCommand(shrinkwrapped, {}, { installDeps: false }), { install: null, test: 'npm test' });
  assert.deepEqual(
    detectTestCommand(shrinkwrapped, { testCommand: 'npm run test:unit' }),
    { install: 'npm ci', test: 'npm run test:unit' }
  );
});

test('detectTestCommand installs pnpm and yarn dependencies from their lockfiles', (t) => {
  const pnpm = repoDir(t, { 'package.json': pkg({ test: 'vitest run' }), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" });
  assert.deepEqual(detectTestCommand(pnpm), { install: 'pnpm install --frozen-lockfile', test: 'npm test' });
  assert.deepEqual(detectTestCommand(pnpm, {}, { installDeps: false }), { install: null, test: 'npm test' });

  const yarn = repoDir(t, { 'package.json': pkg({ test: 'jest' }), 'yarn.lock': '# yarn lockfile v1\n' });
  assert.deepEqual(detectTestCommand(yarn), { install: 'yarn install --frozen-lockfile', test: 'yarn test' });
  assert.deepEqual(
    detectTestCommand(yarn, { testCommand: 'yarn test:unit' }),
    { install: 'yarn install --frozen-lockfile', test: 'yarn test:unit' }
  );
});

test('detectTestCommand installs bun dependencies from a text or binary lockfile', (t) => {
  for (const lockfile of ['bun.lock', 'bun.lockb']) {
    const bun = repoDir(t, { 'package.json': pkg({ test: 'bun test' }), [lockfile]: '' });
    assert.deepEqual(detectTestCommand(bun), { install: 'bun install --frozen-lockfile', test: 'npm test' }, lockfile);
    assert.deepEqual(detectTestCommand(bun, {}, { installDeps: false }), { install: null, test: 'npm test' }, lockfile);
    assert.deepEqual(
      detectTestCommand(bun, { testCommand: 'bun test --bail' }),
      { install: 'bun install --frozen-lockfile', test: 'bun test --bail' },
      lockfile
    );
  }
});

test('detectTestCommand runs npm install without writing a lockfile when dependencies are declared but none is committed', (t) => {
  const install = 'npm install --no-package-lock --no-audit --no-fund';
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const unlocked = repoDir(t, {
      'package.json': JSON.stringify({ name: 'x', scripts: { test: 'mocha' }, [field]: { mocha: '^10.0.0' } })
    });
    assert.deepEqual(detectTestCommand(unlocked), { install, test: 'npm test' }, field);
    assert.deepEqual(detectTestCommand(unlocked, {}, { installDeps: false }), { install: null, test: 'npm test' }, field);
    assert.deepEqual(detectTestCommand(unlocked, { testCommand: 'npx mocha' }), { install, test: 'npx mocha' }, field);
  }

  const empty = repoDir(t, {
    'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test' }, dependencies: {}, devDependencies: {} })
  });
  assert.deepEqual(detectTestCommand(empty), { install: null, test: 'npm test' });

  const locked = repoDir(t, {
    'package.json': JSON.stringify({ name: 'x', scripts: { test: 'jest' }, devDependencies: { jest: '^29.0.0' } }),
    'yarn.lock': ''
  });
  assert.deepEqual(detectTestCommand(locked), { install: 'yarn install --frozen-lockfile', test: 'yarn test' });

  const makeOnly = repoDir(t, {
    'package.json': JSON.stringify({ name: 'x', devDependencies: { prettier: '^3.0.0' } }),
    Makefile: 'test:\n\techo ok\n'
  });
  assert.deepEqual(detectTestCommand(makeOnly), { install: null, test: MAKE_TEST_COMMAND });
});

test('detectTestCommand prefers npm when a repo ships several lockfiles', (t) => {
  const mixed = repoDir(t, {
    'package.json': pkg({ test: 'node --test' }),
    'package-lock.json': '{}',
    'pnpm-lock.yaml': '',
    'yarn.lock': ''
  });
  assert.deepEqual(detectTestCommand(mixed), { install: 'npm ci', test: 'npm test' });

  const pnpmAndYarn = repoDir(t, { 'package.json': pkg({ test: 'node --test' }), 'pnpm-lock.yaml': '', 'yarn.lock': '' });
  assert.equal(detectTestCommand(pnpmAndYarn).install, 'pnpm install --frozen-lockfile');

  const yarnAndBun = repoDir(t, { 'package.json': pkg({ test: 'node --test' }), 'yarn.lock': '', 'bun.lock': '' });
  assert.equal(detectTestCommand(yarnAndBun).install, 'yarn install --frozen-lockfile');
});

test('detectTestCommand runs the test script through yarn only when yarn.lock picks the install', (t) => {
  // Yarn Plug'n'Play leaves no node_modules/.bin, so `npm test` cannot find jest
  const yarn = repoDir(t, { 'package.json': pkg({ test: 'jest' }), 'yarn.lock': '', '.pnp.cjs': '' });
  assert.deepEqual(detectTestCommand(yarn), { install: 'yarn install --frozen-lockfile', test: 'yarn test' });
  // A zero-install repo commits its PnP files, so it still needs yarn without an install
  assert.deepEqual(detectTestCommand(yarn, {}, { installDeps: false }), { install: null, test: 'yarn test' });
  // A configured testCommand is still used as is
  assert.equal(detectTestCommand(yarn, { testCommand: 'npm run ci' }).test, 'npm run ci');

  // A lockfile ahead of yarn.lock decides both the install and the runner
  const npmAndYarn = repoDir(t, { 'package.json': pkg({ test: 'jest' }), 'package-lock.json': '{}', 'yarn.lock': '' });
  assert.deepEqual(detectTestCommand(npmAndYarn), { install: 'npm ci', test: 'npm test' });
  const pnpmAndYarn = repoDir(t, { 'package.json': pkg({ test: 'jest' }), 'pnpm-lock.yaml': '', 'yarn.lock': '' });
  assert.deepEqual(detectTestCommand(pnpmAndYarn), { install: 'pnpm install --frozen-lockfile', test: 'npm test' });

  // No package.json test script: yarn.lock does not stop make test from being picked
  const makeOnly = repoDir(t, { 'yarn.lock': '', Makefile: 'test:\n\t./run\n' });
  assert.deepEqual(detectTestCommand(makeOnly), { install: null, test: MAKE_TEST_COMMAND });
});

test('detectTestCommand does not install for a Makefile-only repo with a lockfile', (t) => {
  const dir = repoDir(t, { 'yarn.lock': '', Makefile: 'test:\n\t./run\n' });
  assert.deepEqual(detectTestCommand(dir), { install: null, test: MAKE_TEST_COMMAND });
});

test('detectTestCommand reads a package.json that starts with a byte order mark, as npm does', (t) => {
  const scripted = repoDir(t, { 'package.json': `﻿${pkg({ test: 'node --test' })}` });
  assert.deepEqual(detectTestCommand(scripted), { install: null, test: 'npm test' });

  // The dependency check reads the same file, so an unlocked repo still installs
  const unlocked = repoDir(t, {
    'package.json': `﻿${JSON.stringify({ name: 'x', dependencies: { a: '1' } })}`
  });
  assert.deepEqual(detectTestCommand(unlocked, { testCommand: 'make check' }), {
    install: 'npm install --no-package-lock --no-audit --no-fund',
    test: 'make check'
  });
});

// docs/CONFLICT_FIXER.md tells a repo whose make test needs its JavaScript
// dependencies to configure testCommand: make test; that must get the install
// a detected make test target does not
test('a configured make test gets the lockfile install a detected one skips', (t) => {
  const dir = repoDir(t, { 'package-lock.json': '{}', Makefile: 'test:\n\tnpx jest\n' });
  assert.deepEqual(detectTestCommand(dir), { install: null, test: MAKE_TEST_COMMAND });
  assert.deepEqual(detectTestCommand(dir, { testCommand: 'make test' }), { install: 'npm ci', test: 'make test' });
  assert.deepEqual(detectTestCommand(dir, { testCommand: 'make test' }, { installDeps: false }), { install: null, test: 'make test' });
});

test('docs/CONFLICT_FIXER.md says which detected test commands run without an install', () => {
  const doc = fs.readFileSync(new URL('../docs/CONFLICT_FIXER.md', import.meta.url), 'utf8');
  assert.match(doc, /A detected `make test`, `go test \.\/\.\.\.` or `cargo test` runs without an install step/);
  assert.match(doc, /should set `testCommand: make test`/);
  assert.doesNotMatch(doc, /Go and Cargo fetch their own dependencies, so no install step runs for them\)/);
});

test('detectTestCommand ignores the npm init stub test script', (t) => {
  const dir = repoDir(t, { 'package.json': pkg({ test: 'echo "Error: no test specified" && exit 1' }) });
  assert.equal(detectTestCommand(dir), null);
});

test('detectTestCommand falls back to a Makefile test target', (t) => {
  const dir = repoDir(t, { 'package.json': '{not json', Makefile: 'build:\n\tcc x.c\n\ntest: build\n\t./run\n' });
  assert.deepEqual(detectTestCommand(dir), { install: null, test: MAKE_TEST_COMMAND });
});

test('detectTestCommand finds test in a multi-target or double-colon rule', (t) => {
  for (const rule of ['unit test: build', 'test lint:', 'test::', 'test :']) {
    const dir = repoDir(t, { Makefile: `build:\n\tcc x.c\n\n${rule}\n\t./run\n` });
    assert.deepEqual(detectTestCommand(dir), { install: null, test: MAKE_TEST_COMMAND }, rule);
  }
});

test('detectTestCommand ignores test variables, prerequisites, and similar names', (t) => {
  for (const line of ['test := 1', 'test ::= 1', 'test:=1', 'test-unit:', 'mytest:', '.PHONY: test', '# test:', 'all:\n\ttest: x']) {
    const dir = repoDir(t, { Makefile: `${line}\n` });
    assert.equal(detectTestCommand(dir), null, line);
  }
});

test('detectTestCommand reads only the makefile that make itself would use', (t) => {
  const shadowed = repoDir(t, { GNUmakefile: 'build:\n\tcc x.c\n', Makefile: 'test:\n\t./run\n' });
  assert.equal(detectTestCommand(shadowed), null);

  const gnu = repoDir(t, { GNUmakefile: 'test:\n\t./run\n', Makefile: 'build:\n\tcc x.c\n' });
  assert.deepEqual(detectTestCommand(gnu), { install: null, test: MAKE_TEST_COMMAND });
});

const hasMake = (() => {
  try {
    return execFileSync('make', ['--version'], { stdio: 'pipe' }).toString().startsWith('GNU Make');
  } catch (_) {
    return false;
  }
})();

test('the detected make command runs a non-phony test rule when a test directory exists', { skip: !hasMake && 'GNU make not installed' }, async (t) => {
  // Without .PHONY, plain `make test` sees the test/ directory, reports it up
  // to date and exits 0 without running the failing recipe
  const dir = repoDir(t, { Makefile: 'test:\n\t@echo ran; exit 3\n' });
  fs.mkdirSync(path.join(dir, 'test'));

  const plain = await runTestCommand('make test', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(plain.code, 0, 'precondition: plain make skips the recipe');
  assert.doesNotMatch(plain.output, /ran/);

  const { test: command } = detectTestCommand(dir);
  const failing = await runTestCommand(command, { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.notEqual(failing.code, 0);
  assert.match(failing.output, /ran/);

  // Prerequisites are still built first
  fs.writeFileSync(path.join(dir, 'Makefile'), 'build:\n\t@echo built\n\ntest: build\n\t@echo tested\n');
  const withPrereq = await runTestCommand(command, { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(withPrereq.code, 0);
  assert.equal(withPrereq.output, 'built\ntested\n');

  // A makefile that already declares the target phony still passes
  fs.writeFileSync(path.join(dir, 'Makefile'), '.PHONY: test\ntest:\n\t@echo ok\n');
  const passing = await runTestCommand(command, { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(passing.code, 0);
  assert.equal(passing.output, 'ok\n');
});

test('detectTestCommand treats an unreadable first makefile as no make test target', (t) => {
  // make stops on a GNUmakefile directory, so the Makefile behind it is unreachable
  const shadowed = repoDir(t, { Makefile: 'test:\n\t./run\n' });
  fs.mkdirSync(path.join(shadowed, 'GNUmakefile'));
  assert.equal(detectTestCommand(shadowed), null);

  // Detection still falls through to the toolchain manifest
  const go = repoDir(t, { 'go.mod': 'module x\n' });
  fs.mkdirSync(path.join(go, 'Makefile'));
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  // Still preferred over make: an npm test script is unaffected
  const npm = repoDir(t, { 'package.json': pkg({ test: 'node --test' }) });
  fs.mkdirSync(path.join(npm, 'makefile'));
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });
});

test('detectTestCommand runs go test for a Go module and cargo test for a Cargo package', (t) => {
  const go = repoDir(t, { 'go.mod': 'module example.com/x\n\ngo 1.22\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  const cargo = repoDir(t, { 'Cargo.toml': '[package]\nname = "x"\n' });
  assert.deepEqual(detectTestCommand(cargo), { install: null, test: 'cargo test' });
});

test('detectTestCommand runs swift test for a Swift package', (t) => {
  const swift = repoDir(t, { 'Package.swift': '// swift-tools-version:5.9\nimport PackageDescription\n' });
  assert.deepEqual(detectTestCommand(swift), { install: null, test: 'swift test' });
  // No dependency install runs for it, even with installDeps on
  assert.deepEqual(detectTestCommand(swift, {}, { installDeps: true }), { install: null, test: 'swift test' });

  // testCommand, npm test and make test still win over the manifest
  assert.deepEqual(detectTestCommand(swift, { testCommand: 'swift test --parallel' }), { install: null, test: 'swift test --parallel' });
  const npm = repoDir(t, { 'Package.swift': '', 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });
  const make = repoDir(t, { 'Package.swift': '', Makefile: 'test:\n\tswift test --enable-code-coverage\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  // A lowercase package.swift is not the manifest SwiftPM reads
  const lower = repoDir(t, { 'package.swift': '' });
  if (!fs.existsSync(path.join(lower, 'Package.swift'))) assert.equal(detectTestCommand(lower), null);
});

test('detectTestCommand prefers testCommand, npm test and make test over Go and Cargo', (t) => {
  const configured = repoDir(t, { 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(configured, { testCommand: 'go test -short ./...' }), { install: null, test: 'go test -short ./...' });

  const npm = repoDir(t, { 'go.mod': 'module x\n', 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'Cargo.toml': '[package]\n', Makefile: 'test:\n\tcargo test --all\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  // A makefile without a test rule does not hide the manifest
  const noRule = repoDir(t, { 'go.mod': 'module x\n', Makefile: 'build:\n\tgo build\n' });
  assert.deepEqual(detectTestCommand(noRule), { install: null, test: 'go test ./...' });
});

const composer = (scripts, extra = {}) => JSON.stringify({ name: 'x/y', ...extra, ...(scripts === undefined ? {} : { scripts }) });
const COMPOSER = { install: 'composer install --no-interaction --no-progress', test: 'composer run-script --timeout=0 test' };

test('detectTestCommand runs a composer test script after installing Composer dependencies', (t) => {
  const laravel = repoDir(t, {
    'composer.json': composer({ test: ['@php artisan config:clear --ansi', '@php artisan test'] }),
    'composer.lock': '{}'
  });
  assert.deepEqual(detectTestCommand(laravel), COMPOSER);
  assert.deepEqual(detectTestCommand(laravel, {}, { installDeps: false }), { install: null, test: COMPOSER.test });

  // A single-command script, and no lockfile: Composer still installs
  const plain = repoDir(t, { 'composer.json': composer({ test: 'phpunit' }) });
  assert.deepEqual(detectTestCommand(plain), COMPOSER);
});

test('detectTestCommand installs only Composer dependencies for a composer test, even beside an npm lockfile', (t) => {
  // A Laravel app ships a package.json (Vite) without a test script
  const dir = repoDir(t, {
    'composer.json': composer({ test: '@php artisan test' }),
    'package.json': pkg({ build: 'vite build' }),
    'package-lock.json': '{}'
  });
  assert.deepEqual(detectTestCommand(dir), COMPOSER);
});

test('detectTestCommand ignores a composer.json without a usable test script', (t) => {
  assert.equal(detectTestCommand(repoDir(t, { 'composer.json': composer(undefined, { require: { php: '^8.2' } }) })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'composer.json': composer({ test: '  ' }) })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'composer.json': composer({ test: [] }) })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'composer.json': composer({ test: 42 }) })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'composer.json': '{ not json' })), null);
  // Falls through to the native manifests
  assert.deepEqual(
    detectTestCommand(repoDir(t, { 'composer.json': composer({ lint: 'pint' }), 'go.mod': 'module x\n' })),
    { install: null, test: 'go test ./...' }
  );
});

test('detectTestCommand prefers testCommand, npm test and make test over a composer test, and composer over Go and Cargo', (t) => {
  const files = { 'composer.json': composer({ test: 'phpunit' }) };

  // A configured command keeps the npm-only install it always had
  const configured = repoDir(t, { ...files, 'package-lock.json': '{}' });
  assert.deepEqual(detectTestCommand(configured, { testCommand: 'vendor/bin/pest' }), { install: 'npm ci', test: 'vendor/bin/pest' });

  const npm = repoDir(t, { ...files, 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { ...files, Makefile: 'test:\n\tcomposer test\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const native = repoDir(t, { ...files, 'go.mod': 'module x\n', 'Cargo.toml': '[package]\n' });
  assert.deepEqual(detectTestCommand(native), COMPOSER);
});

test('detectTestCommand runs Maven and Gradle builds, preferring a committed wrapper', (t) => {
  const maven = repoDir(t, { 'pom.xml': '<project/>\n' });
  assert.deepEqual(detectTestCommand(maven), { install: null, test: 'mvn -B test' });

  const mavenWrapper = repoDir(t, { 'pom.xml': '<project/>\n', mvnw: '#!/bin/sh\n' });
  assert.deepEqual(detectTestCommand(mavenWrapper), { install: null, test: 'sh ./mvnw -B test' });

  for (const manifest of ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']) {
    const gradle = repoDir(t, { [manifest]: '\n' });
    assert.deepEqual(detectTestCommand(gradle), { install: null, test: 'gradle test' }, manifest);
  }

  const gradleWrapper = repoDir(t, { 'build.gradle.kts': '\n', gradlew: '#!/bin/sh\n' });
  assert.deepEqual(detectTestCommand(gradleWrapper), { install: null, test: 'sh ./gradlew test' });
});

test('detectTestCommand ignores a wrapper path that is not a regular file', (t) => {
  const dir = repoDir(t, { 'build.gradle': '\n' });
  fs.mkdirSync(path.join(dir, 'gradlew'));
  assert.deepEqual(detectTestCommand(dir), { install: null, test: 'gradle test' });
});

test('detectTestCommand prefers npm test, make test, Go and Cargo over Maven and Gradle', (t) => {
  const npm = repoDir(t, { 'pom.xml': '<project/>\n', 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'build.gradle': '\n', gradlew: '#!/bin/sh\n', Makefile: 'test:\n\t./gradlew check\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { 'go.mod': 'module x\n', 'pom.xml': '<project/>\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  // A Maven pom wins over Gradle files that sit next to it
  const both = repoDir(t, { 'pom.xml': '<project/>\n', 'build.gradle': '\n' });
  assert.deepEqual(detectTestCommand(both), { install: null, test: 'mvn -B test' });

  // The JVM build resolves its own dependencies, so a package.json without a
  // test script adds no npm install, as for Go and Cargo
  const withPkg = repoDir(t, { 'pom.xml': '<project/>\n', 'package.json': JSON.stringify({ devDependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg), { install: null, test: 'mvn -B test' });
});

test('detectTestCommand runs deno test for a Deno project', (t) => {
  const json = repoDir(t, { 'deno.json': JSON.stringify({ imports: {} }) });
  assert.deepEqual(detectTestCommand(json), { install: null, test: 'deno test' });

  const jsonc = repoDir(t, { 'deno.jsonc': '{\n  // formatter settings\n  "fmt": { "indentWidth": 2 }\n}\n' });
  assert.deepEqual(detectTestCommand(jsonc), { install: null, test: 'deno test' });
});

test('detectTestCommand runs a Deno test task when the config defines one', (t) => {
  const string = repoDir(t, { 'deno.json': JSON.stringify({ tasks: { test: 'deno test --allow-read' } }) });
  assert.deepEqual(detectTestCommand(string), { install: null, test: 'deno task test' });

  // Deno 2 object form, with a command or only dependencies
  const object = repoDir(t, { 'deno.jsonc': JSON.stringify({ tasks: { test: { command: 'deno test -A', dependencies: ['build'] } } }) });
  assert.deepEqual(detectTestCommand(object), { install: null, test: 'deno task test' });

  // deno.json wins over deno.jsonc, as Deno reads it first
  const both = repoDir(t, {
    'deno.json': JSON.stringify({ tasks: { lint: 'deno lint' } }),
    'deno.jsonc': JSON.stringify({ tasks: { test: 'deno test -A' } })
  });
  assert.deepEqual(detectTestCommand(both), { install: null, test: 'deno test' });
});

test('detectTestCommand falls back to deno test when the Deno test task is unusable', (t) => {
  for (const tasks of [{ test: '' }, { test: '   ' }, { test: ['deno', 'test'] }, { test: null }, { build: 'deno compile' }]) {
    const dir = repoDir(t, { 'deno.json': JSON.stringify({ tasks }) });
    assert.deepEqual(detectTestCommand(dir), { install: null, test: 'deno test' }, JSON.stringify(tasks));
  }

  // Comments make the config unreadable as JSON; it is still a Deno project
  const commented = repoDir(t, { 'deno.json': '{\n  // run with -A\n  "tasks": { "test": "deno test -A" }\n}\n' });
  assert.deepEqual(detectTestCommand(commented), { install: null, test: 'deno test' });
});

test('detectTestCommand prefers npm test, make test, Go, Cargo, Maven and Gradle over Deno', (t) => {
  const deno = { 'deno.json': JSON.stringify({ tasks: { test: 'deno test' } }) };

  const npm = repoDir(t, { ...deno, 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { ...deno, Makefile: 'test:\n\tdeno test -A\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { ...deno, 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  // Maven and Gradle were detected before Deno, so a JVM build keeps its runner
  const maven = repoDir(t, { ...deno, 'pom.xml': '<project/>\n' });
  assert.deepEqual(detectTestCommand(maven), { install: null, test: 'mvn -B test' });

  const configured = repoDir(t, deno);
  assert.deepEqual(detectTestCommand(configured, { testCommand: 'deno test --coverage' }), { install: null, test: 'deno test --coverage' });

  // A package.json with dependencies but no test script still installs nothing for Deno
  const withDeps = repoDir(t, { ...deno, 'package.json': JSON.stringify({ name: 'x', dependencies: { a: '1' } }) });
  assert.deepEqual(detectTestCommand(withDeps), { install: null, test: 'deno task test' });
});

test('detectTestCommand runs dotnet test for a lone solution or .NET project at the root', (t) => {
  for (const file of ['App.sln', 'App.slnx', 'App.csproj', 'App.fsproj', 'App.vbproj']) {
    const dir = repoDir(t, { [file]: '<Project />\n' });
    assert.deepEqual(detectTestCommand(dir), { install: null, test: 'dotnet test' }, file);
  }

  // Projects in subdirectories do not count against the root solution
  const nested = repoDir(t, { 'App.sln': '' });
  fs.mkdirSync(path.join(nested, 'tests'));
  fs.writeFileSync(path.join(nested, 'tests', 'App.Tests.csproj'), '<Project />\n');
  assert.deepEqual(detectTestCommand(nested), { install: null, test: 'dotnet test' });

  // dotnet restores packages itself, even with installDeps on
  const withPkg = repoDir(t, { 'App.csproj': '', 'package.json': JSON.stringify({ dependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg, {}, { installDeps: true }), { install: null, test: 'dotnet test' });
});

test('detectTestCommand skips dotnet when MSBuild would refuse to pick a project', (t) => {
  // dotnet test stops with MSB1011 when the folder holds more than one
  assert.equal(detectTestCommand(repoDir(t, { 'A.sln': '', 'B.sln': '' })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'App.sln': '', 'Lib.csproj': '' })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'A.csproj': '', 'B.fsproj': '' })), null);
  // Any *.*proj counts toward that, even one dotnet cannot test
  assert.equal(detectTestCommand(repoDir(t, { 'App.csproj': '', 'Db.sqlproj': '' })), null);

  // A lone project dotnet test cannot run is not a suite
  assert.equal(detectTestCommand(repoDir(t, { 'Native.vcxproj': '' })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'Db.sqlproj': '' })), null);

  // Only regular files count: a directory named like a solution is not one
  const dirNamed = repoDir(t);
  fs.mkdirSync(path.join(dirNamed, 'App.sln'));
  assert.equal(detectTestCommand(dirNamed), null);
});

test('detectTestCommand prefers testCommand, npm test, make test, Go and Cargo over dotnet', (t) => {
  const configured = repoDir(t, { 'App.sln': '' });
  assert.deepEqual(
    detectTestCommand(configured, { testCommand: 'dotnet test --filter Unit' }),
    { install: null, test: 'dotnet test --filter Unit' }
  );

  const npm = repoDir(t, { 'App.sln': '', 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'App.sln': '', Makefile: 'test:\n\tdotnet test -c Release\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { 'App.csproj': '', 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });
});

const ZIG_BUILD = [
  'const std = @import("std");',
  'pub fn build(b: *std.Build) void {',
  '    const tests = b.addTest(.{ .root_source_file = b.path("src/main.zig") });',
  '    const test_step = b.step("test", "Run unit tests");',
  '    test_step.dependOn(&b.addRunArtifact(tests).step);',
  '}',
  ''
].join('\n');

test('detectTestCommand runs zig build test for a build.zig with a test step', (t) => {
  const zig = repoDir(t, { 'build.zig': ZIG_BUILD });
  assert.deepEqual(detectTestCommand(zig), { install: null, test: 'zig build test' });

  // The step name may be on its own line, as zig fmt wraps long calls
  const wrapped = repoDir(t, { 'build.zig': 'const s = b.step(\n    "test",\n    "Run tests",\n);\n' });
  assert.deepEqual(detectTestCommand(wrapped), { install: null, test: 'zig build test' });

  // zig build fetches build.zig.zon packages itself, even with installDeps on
  const withPkg = repoDir(t, { 'build.zig': ZIG_BUILD, 'package.json': JSON.stringify({ dependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg, {}, { installDeps: true }), { install: null, test: 'zig build test' });

  // A configured testCommand still wins
  assert.deepEqual(
    detectTestCommand(zig, { testCommand: 'zig build test -Doptimize=ReleaseSafe' }),
    { install: null, test: 'zig build test -Doptimize=ReleaseSafe' }
  );
});

test('detectTestCommand skips a build.zig without a test step', (t) => {
  // zig build test fails with "no step named 'test'" for these
  const noStep = 'pub fn build(b: *std.Build) void {\n    _ = b.step("run", "Run the app");\n}\n';
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': noStep })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': '' })), null);

  // A commented-out step is not registered
  const commented = 'pub fn build(b: *std.Build) void {\n    // const t = b.step("test", "Run tests");\n}\n';
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': commented })), null);

  // Another step's description mentioning "test" is not a test step
  const described = '_ = b.step("check", "Compile the test binaries");\n';
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': described })), null);

  // Only a regular file at the root counts
  const dirNamed = repoDir(t);
  fs.mkdirSync(path.join(dirNamed, 'build.zig'));
  assert.equal(detectTestCommand(dirNamed), null);
  const nested = repoDir(t);
  fs.mkdirSync(path.join(nested, 'lib'));
  fs.writeFileSync(path.join(nested, 'lib', 'build.zig'), ZIG_BUILD);
  assert.equal(detectTestCommand(nested), null);
});

test('detectTestCommand prefers npm test, make test, Go and dotnet over zig', (t) => {
  const npm = repoDir(t, { 'build.zig': ZIG_BUILD, 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'build.zig': ZIG_BUILD, Makefile: 'test:\n\tzig build test --summary all\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { 'build.zig': ZIG_BUILD, 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  const dotnet = repoDir(t, { 'build.zig': ZIG_BUILD, 'App.csproj': '' });
  assert.deepEqual(detectTestCommand(dotnet), { install: null, test: 'dotnet test' });
});

test('detectTestCommand returns null without a runnable suite', (t) => {
  assert.equal(detectTestCommand(repoDir(t, { Makefile: 'build:\n\tcc x.c\n' })), null);
  assert.equal(detectTestCommand(repoDir(t)), null);
});

test('detectTestCommand skips a makefile or package.json that is not a regular file', (t) => {
  const dirs = repoDir(t, { 'go.mod': 'module x\n' });
  fs.mkdirSync(path.join(dirs, 'Makefile'));
  fs.mkdirSync(path.join(dirs, 'package.json'));
  assert.deepEqual(detectTestCommand(dirs), { install: null, test: 'go test ./...' });

  // A symlink to a regular file is still read
  const linked = repoDir(t, { 'real.mk': 'test:\n\techo ok\n' });
  fs.symlinkSync('real.mk', path.join(linked, 'Makefile'));
  assert.deepEqual(detectTestCommand(linked), { install: null, test: MAKE_TEST_COMMAND });
});

test('detectTestCommand does not block on a FIFO or device planted as a makefile or package.json', (t) => {
  if (process.platform === 'win32') return t.skip('no FIFOs or /dev/zero on Windows');
  const dir = repoDir(t, { 'Cargo.toml': '[package]\n' });
  fs.symlinkSync('/dev/zero', path.join(dir, 'Makefile'));
  const fifo = path.join(dir, 'package.json');
  const made = spawnSync('mkfifo', [fifo]);
  if (made.status !== 0) return t.skip('mkfifo unavailable');
  // Opening the FIFO or reading /dev/zero would hang (or exhaust memory) here
  assert.deepEqual(detectTestCommand(dir), { install: null, test: 'cargo test' });

  // The Deno config is read for its tasks the same way
  const deno = repoDir(t);
  fs.symlinkSync('/dev/zero', path.join(deno, 'deno.json'));
  assert.deepEqual(detectTestCommand(deno), { install: null, test: 'deno test' });
});

test('runTestCommand reports exit code and output', async (t) => {
  const dir = repoDir(t);
  const ok = await runTestCommand('echo hello', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(ok, { code: 0, signal: null, timedOut: false, output: 'hello\n' });

  const failed = await runTestCommand('echo boom >&2; exit 3', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(failed.code, 3);
  assert.equal(failed.signal, null);
  assert.equal(failed.output, 'boom\n');
});

for (const stream of ['stdout', 'stderr']) {
  test(`runTestCommand bounds ${stream} output while preserving failure diagnostics`, async (t) => {
    const dir = repoDir(t);
    const limit = 64 * 1024;
    const diagnostic = '\nFAIL: final diagnostic\n';

    for (const length of [limit - 1, limit, limit + 32768]) {
      // An ASCII payload gives an exact character count. Waiting for normal
      // exit lets Node drain the pipe even when it exceeds a single read.
      const script = `process.${stream}.write("x".repeat(${length - diagnostic.length}) + ${JSON.stringify(diagnostic)}); process.exitCode = 7;`;
      const result = await runTestCommand(`"${process.execPath}" -e '${script}'`, {
        cwd: dir,
        env: process.env,
        timeoutMs: 10000
      });

      assert.equal(result.code, 7, `payload length ${length}`);
      assert.equal(result.timedOut, false, `payload length ${length}`);
      assert.equal(
        result.output,
        'x'.repeat(Math.min(length, limit) - diagnostic.length) + diagnostic,
        `payload length ${length} keeps the complete output or its bounded tail`
      );
    }
  });
}
test('runTestCommand reports the signal that killed the command', async (t) => {
  // The shell kills itself the way the OOM killer would end a test runner
  const result = await runTestCommand('echo partial; kill -9 $$', { cwd: repoDir(t), env: process.env, timeoutMs: 10000 });
  assert.deepEqual(result, { code: null, signal: 'SIGKILL', timedOut: false, output: 'partial\n' });
});

test('describeStepFailure names the killing signal only when there was one', () => {
  assert.equal(describeStepFailure('tests', 'npm test', { code: 1, signal: null }), 'tests failed (npm test)');
  assert.equal(describeStepFailure('tests', 'npm test', { code: null, signal: 'SIGKILL' }), 'tests failed (npm test): killed by SIGKILL');
  assert.equal(describeStepFailure('dependency install', 'npm ci', { code: null, signal: 'SIGSEGV' }), 'dependency install failed (npm ci): killed by SIGSEGV');
  // A stubbed runner without a signal field keeps the plain reason
  assert.equal(describeStepFailure('tests', 'make test', { code: 2 }), 'tests failed (make test)');
});

test('runTestCommand resolves a launch spawn refuses up front instead of rejecting', async (t) => {
  const dir = repoDir(t);
  const badCommand = await runTestCommand('echo a\0b', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(badCommand.code, null);
  assert.equal(badCommand.timedOut, false);
  assert.match(badCommand.output, /null bytes/);

  const badEnv = await runTestCommand('echo hi', { cwd: dir, env: { PATH: process.env.PATH, BAD: 'x\0y' }, timeoutMs: 10000 });
  assert.equal(badEnv.code, null);
  assert.match(badEnv.output, /null bytes/);

  // A later command still runs normally
  const ok = await runTestCommand('echo hello', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(ok, { code: 0, signal: null, timedOut: false, output: 'hello\n' });
});

test('runTestCommand kills a command that exceeds the timeout', async (t) => {
  const result = await runTestCommand('sleep 30', { cwd: repoDir(t), env: process.env, timeoutMs: 100 });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.code, 0);
});

test('runTestCommand runs inside the requested checkout even when its path contains spaces', async (t) => {
  const dir = path.join(repoDir(t), 'checkout with spaces');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'marker.txt'), 'checkout marker');
  fs.writeFileSync(path.join(dir, 'inspect.cjs'), `
    const fs = require('node:fs');
    process.stdout.write(JSON.stringify({
      cwd: process.cwd(),
      marker: fs.readFileSync('marker.txt', 'utf8')
    }));
  `);

  const result = await runTestCommand(`"${process.execPath}" inspect.cjs`, {
    cwd: dir, env: process.env, timeoutMs: 10000
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.timedOut, false);
  assert.deepEqual(JSON.parse(result.output), {
    cwd: fs.realpathSync(dir),
    marker: 'checkout marker'
  });
});

test('runTestCommand does not inherit credentials excluded from the supplied environment', async (t) => {
  // Use a fake parent credential so this catches accidental inheritance even
  // on machines where no real credentials are configured.
  const key = 'SDG_TEST_PARENT_SECRET';
  const previous = process.env[key];
  process.env[key] = 'parent-only-test-value';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const dir = repoDir(t, {
    'inspect.cjs': `
      process.stdout.write(JSON.stringify({
        secret: process.env.SDG_TEST_PARENT_SECRET ?? null,
        token: process.env.GITHUB_TOKEN ?? null,
        cloud: process.env.AWS_SECRET_ACCESS_KEY ?? null,
        gitConfig: process.env.GIT_CONFIG_COUNT ?? null,
        ci: process.env.CI ?? null,
        lang: process.env.LANG ?? null
      }));
    `
  });
  const env = {
    ...scrubEnv({
      ...process.env,
      GITHUB_TOKEN: 'fake-token',
      AWS_SECRET_ACCESS_KEY: 'fake-cloud-secret',
      GIT_CONFIG_COUNT: '1',
      LANG: 'C'
    }),
    CI: 'true'
  };
  const result = await runTestCommand(`"${process.execPath}" inspect.cjs`, {
    cwd: dir, env, timeoutMs: 10000
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.timedOut, false);
  assert.deepEqual(JSON.parse(result.output), {
    secret: null, token: null, cloud: null, gitConfig: null, ci: 'true', lang: 'C'
  });
});

test('runTestCommand does not kill a command when the timeout exceeds the timer limit', async (t) => {
  // 25 days in ms overflows a 32-bit timer delay, which Node turns into 1ms
  const result = await runTestCommand('sleep 0.3; echo done', { cwd: repoDir(t), env: process.env, timeoutMs: 25 * 24 * 60 * 60 * 1000 });
  assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' });
});

test('runTestCommand runs without a time limit when the timeout is missing, zero or invalid', async (t) => {
  // setTimeout turns a NaN, zero or negative delay into 1ms, which would kill
  // the command before it finished and report a timeout
  for (const timeoutMs of [undefined, 0, -1, NaN, 'abc']) {
    const result = await runTestCommand('sleep 0.2; echo done', { cwd: repoDir(t), env: process.env, timeoutMs });
    assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' }, `timeoutMs: ${String(timeoutMs)}`);
  }
});

test('runTestCommand keeps a multibyte character split across two writes intact', async (t) => {
  // "✓" is e2 9c 93; the pause makes the two halves arrive as separate chunks
  const script = 'process.stdout.write(Buffer.from([0xe2, 0x9c])); setTimeout(() => process.stdout.write(Buffer.from([0x93, 0x0a])), 100)';
  const result = await runTestCommand(`"${process.execPath}" -e "${script}"`, { cwd: repoDir(t), env: process.env, timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.equal(result.output, '✓\n');
});

test('runTestCommand returns when the command exits even if a background child holds its output open', async (t) => {
  const started = Date.now();
  const result = await runTestCommand('sleep 30 & echo done', { cwd: repoDir(t), env: process.env, timeoutMs: 20000 });
  assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' });
  assert.ok(Date.now() - started < 10000, 'resolved without waiting for the background child');
});

test('runTestCommand kills processes the command left running after it exits', async (t) => {
  const dir = repoDir(t);
  const marker = path.join(dir, 'leftover-ran');
  const result = await runTestCommand(`(sleep 1; touch "${marker}") >/dev/null 2>&1 & echo done`, { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' });
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(marker), false);
});

// The conflict fixer and babysitter call killActiveTests from their signal
// handlers; a test gate it missed would outlive the interrupted run
test('killActiveTests stops a running test command and everything in its process group', async (t) => {
  const dir = repoDir(t);
  const marker = path.join(dir, 'grandchild-ran');
  const started = Date.now();
  const running = runTestCommand(`(sleep 1; touch "${marker}") >/dev/null 2>&1 & sleep 30`, { cwd: dir, env: process.env, timeoutMs: 60000 });
  await new Promise(resolve => setTimeout(resolve, 200));

  killActiveTests();
  const result = await running;

  assert.equal(result.code, null, 'killed by a signal, not a normal exit');
  assert.equal(result.timedOut, false, 'an interrupt is not reported as a timeout');
  assert.ok(Date.now() - started < 10000, 'resolved without waiting for the command or its timeout');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(marker), false, 'the backgrounded grandchild was killed with the group');
});

test('killActiveTests leaves no finished command registered, so later commands run normally', async (t) => {
  const dir = repoDir(t);
  const first = await runTestCommand('echo first', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(first, { code: 0, signal: null, timedOut: false, output: 'first\n' });

  // Nothing is running: a no-op that must not throw or affect what follows
  killActiveTests();

  const second = await runTestCommand('echo second', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(second, { code: 0, signal: null, timedOut: false, output: 'second\n' });
});

test('killActiveTests stops every command running at once', async (t) => {
  const dir = repoDir(t);
  const started = Date.now();
  const runs = [
    runTestCommand('sleep 30', { cwd: dir, env: process.env, timeoutMs: 60000 }),
    runTestCommand('sleep 30', { cwd: dir, env: process.env, timeoutMs: 60000 })
  ];
  await new Promise(resolve => setTimeout(resolve, 200));

  killActiveTests();
  const results = await Promise.all(runs);

  for (const result of results) {
    assert.equal(result.code, null);
    assert.equal(result.timedOut, false);
  }
  assert.ok(Date.now() - started < 10000, 'both resolved without waiting for their timeout');
});

test('tailLines keeps the last lines of output', () => {
  assert.equal(tailLines('a\nb\nc\n', 2), 'b\nc');
});

test('runTestCommand trims long output to its tail without splitting a surrogate pair', async (t) => {
  // 32768 two-unit emoji plus one char is 65537 units; a plain 64 KiB tail
  // would start with the low half of the first emoji
  const script = "process.stdout.write('\\u{1F600}'.repeat(32768) + 'x')";
  const result = await runTestCommand(`"${process.execPath}" -e "${script}"`, { cwd: repoDir(t), env: process.env, timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.equal(result.output.isWellFormed(), true);
  assert.equal(result.output, '\u{1F600}'.repeat(32767) + 'x');
});

test('tailLines keeps only the final redraw of a carriage-return progress line', () => {
  const progress = Array.from({ length: 500 }, (_, i) => `progress ${i}/499`).join('\r');
  const output = `FAIL test/a.test.js\nexpected 1 to equal 2\n${progress}\r\ndone\r\n`;
  assert.equal(tailLines(output, 3), 'expected 1 to equal 2\nprogress 499/499\ndone');
});

test('tailLines treats CRLF line endings as plain newlines', () => {
  assert.equal(tailLines('a\r\nb\r\nc\r\n', 2), 'b\nc');
});

test('tailLines keeps the visible text when a redraw ends with a bare carriage return', () => {
  assert.equal(tailLines('loading\rready\r\nnext', 2), 'ready\nnext');
  assert.equal(tailLines('spinner\r', 1), 'spinner');
});

test('tailLines keeps blank lines between output lines', () => {
  assert.equal(tailLines('a\n\nb', 3), 'a\n\nb');
  assert.equal(tailLines(undefined), '');
});

const withJust = {};
const JUST = { install: null, test: 'just test' };

test('detectTestCommand runs just test for a justfile test recipe', (t) => {
  const recipes = [
    'test:\n    cargo test\n',
    '@test:\n    cargo test\n',
    'build:\n    cargo build\n\ntest: build\n    cargo test\n',
    'build opt="":\n    cargo build\n\nlint:\n    cargo clippy\n\ntest: build && lint\n    cargo test\n',
    'fetch:\n    true\nbuild: fetch\n    cargo build\ntest: build\n    cargo test\n',
    '# Run the suite\n[group("ci")]\ntest filter="" *args: build # all tests\n    cargo test {{filter}} {{args}}\nbuild:\n    true\n',
    'test $RUST_BACKTRACE = "1" target=(arch()):\n    cargo test\n',
    'check:\n    cargo test\n\nalias test := check\n',
    'alias test := check\ncheck *args: build\n    cargo test\nbuild:\n    true\n',
    'set shell := ["bash", "-c"]\nexport RUST_LOG := "debug"\ntest:\n    cargo test\n',
    'test:\r\n    cargo test\r\n'
  ];
  for (const justfile of recipes) {
    assert.deepEqual(detectTestCommand(repoDir(t, { justfile }), {}, withJust), JUST, justfile);
  }

  // The name is matched in any case, and .justfile counts too
  assert.deepEqual(detectTestCommand(repoDir(t, { Justfile: 'test:\n    go test ./...\n' }), {}, withJust), JUST);
  assert.deepEqual(detectTestCommand(repoDir(t, { '.justfile': 'test:\n    go test ./...\n' }), {}, withJust), JUST);

  // just manages its own dependencies, even with installDeps on
  const withPkg = repoDir(t, { justfile: 'test:\n    npx vitest\n', 'package.json': JSON.stringify({ dependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg, {}, { ...withJust, installDeps: true }), JUST);
});

test('detectTestCommand skips a justfile without a test recipe just test can run', (t) => {
  const skipped = [
    '',
    'build:\n    cargo build\n',
    // A required parameter fails `just test` with "got 0 arguments"
    'test target:\n    cargo test {{target}}\n',
    'test +files:\n    cargo test {{files}}\n',
    'test filter="" target:\n    cargo test\n',
    // An alias runs its target with no arguments, and must point at a recipe
    'check target:\n    cargo test {{target}}\n\nalias test := check\n',
    'alias test := check\n',
    'alias test := tools::check\nmod tools\n',
    // just rejects an alias that shares its name with a recipe
    'alias test := check\ncheck:\n    true\ntest:\n    true\n',
    // Dependencies run with no arguments too, transitively
    'build target:\n    cargo build {{target}}\n\ntest: build\n    cargo test\n',
    'build +targets:\n    cargo build\n\ntest: && build\n    cargo test\n',
    'fetch url:\n    curl {{url}}\nbuild: fetch\n    cargo build\ntest: build\n    cargo test\n',
    'check: build\n    true\nbuild target:\n    true\nalias test := check\n',
    // A missing dependency, a cycle, or one given arguments cannot be verified
    'test: build\n    cargo test\n',
    'a: b\n    true\nb: a\n    true\ntest: a\n    true\n',
    'build target:\n    true\ntest: (build "x")\n    cargo test\n',
    // Variable assignments, other recipes, indented body lines and comments
    'test := "unit"\n',
    'tests:\n    cargo test\n',
    '_test:\n    cargo test\n',
    'ci:\n    test: not a header\n',
    '# test:\n',
    'alias t := test-all\ntest-all:\n    cargo test\n'
  ];
  for (const justfile of skipped) {
    assert.equal(detectTestCommand(repoDir(t, { justfile }), {}, withJust), null, justfile);
  }

  // just stops with "Multiple candidate justfiles" when there is more than one
  const twoFiles = repoDir(t, { justfile: 'test:\n    true\n', '.justfile': 'test:\n    true\n' });
  assert.equal(detectTestCommand(twoFiles, {}, withJust), null);

  // Only a regular file at the root counts
  const dirNamed = repoDir(t);
  fs.mkdirSync(path.join(dirNamed, 'justfile'));
  assert.equal(detectTestCommand(dirNamed, {}, withJust), null);
  const nested = repoDir(t);
  fs.mkdirSync(path.join(nested, 'lib'));
  fs.writeFileSync(path.join(nested, 'lib', 'justfile'), 'test:\n    true\n');
  assert.equal(detectTestCommand(nested, {}, withJust), null);
});

test('detectTestCommand prefers npm test, make test, Go and Cargo over Maven and Gradle', (t) => {
  const npm = repoDir(t, { 'pom.xml': '<project/>\n', 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'build.gradle': '\n', gradlew: '#!/bin/sh\n', Makefile: 'test:\n\t./gradlew check\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { 'go.mod': 'module x\n', 'pom.xml': '<project/>\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  // A Maven pom wins over Gradle files that sit next to it
  const both = repoDir(t, { 'pom.xml': '<project/>\n', 'build.gradle': '\n' });
  assert.deepEqual(detectTestCommand(both), { install: null, test: 'mvn -B test' });

  // The JVM build resolves its own dependencies, so a package.json without a
  // test script adds no npm install, as for Go and Cargo
  const withPkg = repoDir(t, { 'pom.xml': '<project/>\n', 'package.json': JSON.stringify({ devDependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg), { install: null, test: 'mvn -B test' });
});

test('detectTestCommand runs deno test for a Deno project', (t) => {
  const json = repoDir(t, { 'deno.json': JSON.stringify({ imports: {} }) });
  assert.deepEqual(detectTestCommand(json), { install: null, test: 'deno test' });

  const jsonc = repoDir(t, { 'deno.jsonc': '{\n  // formatter settings\n  "fmt": { "indentWidth": 2 }\n}\n' });
  assert.deepEqual(detectTestCommand(jsonc), { install: null, test: 'deno test' });
});

test('detectTestCommand runs a Deno test task when the config defines one', (t) => {
  const string = repoDir(t, { 'deno.json': JSON.stringify({ tasks: { test: 'deno test --allow-read' } }) });
  assert.deepEqual(detectTestCommand(string), { install: null, test: 'deno task test' });

  // Deno 2 object form, with a command or only dependencies
  const object = repoDir(t, { 'deno.jsonc': JSON.stringify({ tasks: { test: { command: 'deno test -A', dependencies: ['build'] } } }) });
  assert.deepEqual(detectTestCommand(object), { install: null, test: 'deno task test' });

  // deno.json wins over deno.jsonc, as Deno reads it first
  const both = repoDir(t, {
    'deno.json': JSON.stringify({ tasks: { lint: 'deno lint' } }),
    'deno.jsonc': JSON.stringify({ tasks: { test: 'deno test -A' } })
  });
  assert.deepEqual(detectTestCommand(both), { install: null, test: 'deno test' });
});

test('detectTestCommand falls back to deno test when the Deno test task is unusable', (t) => {
  for (const tasks of [{ test: '' }, { test: '   ' }, { test: ['deno', 'test'] }, { test: null }, { build: 'deno compile' }]) {
    const dir = repoDir(t, { 'deno.json': JSON.stringify({ tasks }) });
    assert.deepEqual(detectTestCommand(dir), { install: null, test: 'deno test' }, JSON.stringify(tasks));
  }

  // Comments make the config unreadable as JSON; it is still a Deno project
  const commented = repoDir(t, { 'deno.json': '{\n  // run with -A\n  "tasks": { "test": "deno test -A" }\n}\n' });
  assert.deepEqual(detectTestCommand(commented), { install: null, test: 'deno test' });
});

test('detectTestCommand prefers npm test, make test, Go, Cargo, Maven and Gradle over Deno', (t) => {
  const deno = { 'deno.json': JSON.stringify({ tasks: { test: 'deno test' } }) };

  const npm = repoDir(t, { ...deno, 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { ...deno, Makefile: 'test:\n\tdeno test -A\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { ...deno, 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  // Maven and Gradle were detected before Deno, so a JVM build keeps its runner
  const maven = repoDir(t, { ...deno, 'pom.xml': '<project/>\n' });
  assert.deepEqual(detectTestCommand(maven), { install: null, test: 'mvn -B test' });

  const configured = repoDir(t, deno);
  assert.deepEqual(detectTestCommand(configured, { testCommand: 'deno test --coverage' }), { install: null, test: 'deno test --coverage' });

  // A package.json with dependencies but no test script still installs nothing for Deno
  const withDeps = repoDir(t, { ...deno, 'package.json': JSON.stringify({ name: 'x', dependencies: { a: '1' } }) });
  assert.deepEqual(detectTestCommand(withDeps), { install: null, test: 'deno task test' });
});

test('detectTestCommand runs dotnet test for a lone solution or .NET project at the root', (t) => {
  for (const file of ['App.sln', 'App.slnx', 'App.csproj', 'App.fsproj', 'App.vbproj']) {
    const dir = repoDir(t, { [file]: '<Project />\n' });
    assert.deepEqual(detectTestCommand(dir), { install: null, test: 'dotnet test' }, file);
  }

  // Projects in subdirectories do not count against the root solution
  const nested = repoDir(t, { 'App.sln': '' });
  fs.mkdirSync(path.join(nested, 'tests'));
  fs.writeFileSync(path.join(nested, 'tests', 'App.Tests.csproj'), '<Project />\n');
  assert.deepEqual(detectTestCommand(nested), { install: null, test: 'dotnet test' });

  // dotnet restores packages itself, even with installDeps on
  const withPkg = repoDir(t, { 'App.csproj': '', 'package.json': JSON.stringify({ dependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg, {}, { installDeps: true }), { install: null, test: 'dotnet test' });
});

test('detectTestCommand skips dotnet when MSBuild would refuse to pick a project', (t) => {
  // dotnet test stops with MSB1011 when the folder holds more than one
  assert.equal(detectTestCommand(repoDir(t, { 'A.sln': '', 'B.sln': '' })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'App.sln': '', 'Lib.csproj': '' })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'A.csproj': '', 'B.fsproj': '' })), null);
  // Any *.*proj counts toward that, even one dotnet cannot test
  assert.equal(detectTestCommand(repoDir(t, { 'App.csproj': '', 'Db.sqlproj': '' })), null);

  // A lone project dotnet test cannot run is not a suite
  assert.equal(detectTestCommand(repoDir(t, { 'Native.vcxproj': '' })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'Db.sqlproj': '' })), null);

  // Only regular files count: a directory named like a solution is not one
  const dirNamed = repoDir(t);
  fs.mkdirSync(path.join(dirNamed, 'App.sln'));
  assert.equal(detectTestCommand(dirNamed), null);
});

test('detectTestCommand prefers testCommand, npm test, make test, Go and Cargo over dotnet', (t) => {
  const configured = repoDir(t, { 'App.sln': '' });
  assert.deepEqual(
    detectTestCommand(configured, { testCommand: 'dotnet test --filter Unit' }),
    { install: null, test: 'dotnet test --filter Unit' }
  );

  const npm = repoDir(t, { 'App.sln': '', 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'App.sln': '', Makefile: 'test:\n\tdotnet test -c Release\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { 'App.csproj': '', 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });
});

const ZIG_BUILD = [
  'const std = @import("std");',
  'pub fn build(b: *std.Build) void {',
  '    const tests = b.addTest(.{ .root_source_file = b.path("src/main.zig") });',
  '    const test_step = b.step("test", "Run unit tests");',
  '    test_step.dependOn(&b.addRunArtifact(tests).step);',
  '}',
  ''
].join('\n');

test('detectTestCommand runs zig build test for a build.zig with a test step', (t) => {
  const zig = repoDir(t, { 'build.zig': ZIG_BUILD });
  assert.deepEqual(detectTestCommand(zig), { install: null, test: 'zig build test' });

  // The step name may be on its own line, as zig fmt wraps long calls
  const wrapped = repoDir(t, { 'build.zig': 'const s = b.step(\n    "test",\n    "Run tests",\n);\n' });
  assert.deepEqual(detectTestCommand(wrapped), { install: null, test: 'zig build test' });

  // zig build fetches build.zig.zon packages itself, even with installDeps on
  const withPkg = repoDir(t, { 'build.zig': ZIG_BUILD, 'package.json': JSON.stringify({ dependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg, {}, { installDeps: true }), { install: null, test: 'zig build test' });

  // A configured testCommand still wins
  assert.deepEqual(
    detectTestCommand(zig, { testCommand: 'zig build test -Doptimize=ReleaseSafe' }),
    { install: null, test: 'zig build test -Doptimize=ReleaseSafe' }
  );
});

test('detectTestCommand skips a build.zig without a test step', (t) => {
  // zig build test fails with "no step named 'test'" for these
  const noStep = 'pub fn build(b: *std.Build) void {\n    _ = b.step("run", "Run the app");\n}\n';
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': noStep })), null);
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': '' })), null);

  // A commented-out step is not registered
  const commented = 'pub fn build(b: *std.Build) void {\n    // const t = b.step("test", "Run tests");\n}\n';
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': commented })), null);

  // Another step's description mentioning "test" is not a test step
  const described = '_ = b.step("check", "Compile the test binaries");\n';
  assert.equal(detectTestCommand(repoDir(t, { 'build.zig': described })), null);

  // Only a regular file at the root counts
  const dirNamed = repoDir(t);
  fs.mkdirSync(path.join(dirNamed, 'build.zig'));
  assert.equal(detectTestCommand(dirNamed), null);
  const nested = repoDir(t);
  fs.mkdirSync(path.join(nested, 'lib'));
  fs.writeFileSync(path.join(nested, 'lib', 'build.zig'), ZIG_BUILD);
  assert.equal(detectTestCommand(nested), null);
});

test('detectTestCommand prefers npm test, make test, Go and dotnet over zig', (t) => {
  const npm = repoDir(t, { 'build.zig': ZIG_BUILD, 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm), { install: null, test: 'npm test' });

  const make = repoDir(t, { 'build.zig': ZIG_BUILD, Makefile: 'test:\n\tzig build test --summary all\n' });
  assert.deepEqual(detectTestCommand(make), { install: null, test: MAKE_TEST_COMMAND });

  const go = repoDir(t, { 'build.zig': ZIG_BUILD, 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go), { install: null, test: 'go test ./...' });

  const dotnet = repoDir(t, { 'build.zig': ZIG_BUILD, 'App.csproj': '' });
  assert.deepEqual(detectTestCommand(dotnet), { install: null, test: 'dotnet test' });
});

test('detectTestCommand returns null without a runnable suite', (t) => {
  assert.equal(detectTestCommand(repoDir(t, { Makefile: 'build:\n\tcc x.c\n' })), null);
  assert.equal(detectTestCommand(repoDir(t)), null);
});

test('detectTestCommand skips a makefile or package.json that is not a regular file', (t) => {
  const dirs = repoDir(t, { 'go.mod': 'module x\n' });
  fs.mkdirSync(path.join(dirs, 'Makefile'));
  fs.mkdirSync(path.join(dirs, 'package.json'));
  assert.deepEqual(detectTestCommand(dirs), { install: null, test: 'go test ./...' });

  // A symlink to a regular file is still read
  const linked = repoDir(t, { 'real.mk': 'test:\n\techo ok\n' });
  fs.symlinkSync('real.mk', path.join(linked, 'Makefile'));
  assert.deepEqual(detectTestCommand(linked), { install: null, test: MAKE_TEST_COMMAND });
});

test('detectTestCommand does not block on a FIFO or device planted as a makefile or package.json', (t) => {
  if (process.platform === 'win32') return t.skip('no FIFOs or /dev/zero on Windows');
  const dir = repoDir(t, { 'Cargo.toml': '[package]\n' });
  fs.symlinkSync('/dev/zero', path.join(dir, 'Makefile'));
  const fifo = path.join(dir, 'package.json');
  const made = spawnSync('mkfifo', [fifo]);
  if (made.status !== 0) return t.skip('mkfifo unavailable');
  // Opening the FIFO or reading /dev/zero would hang (or exhaust memory) here
  assert.deepEqual(detectTestCommand(dir), { install: null, test: 'cargo test' });

  // The Deno config is read for its tasks the same way
  const deno = repoDir(t);
  fs.symlinkSync('/dev/zero', path.join(deno, 'deno.json'));
  assert.deepEqual(detectTestCommand(deno), { install: null, test: 'deno test' });
});

test('runTestCommand reports exit code and output', async (t) => {
  const dir = repoDir(t);
  const ok = await runTestCommand('echo hello', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(ok, { code: 0, signal: null, timedOut: false, output: 'hello\n' });

  const failed = await runTestCommand('echo boom >&2; exit 3', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(failed.code, 3);
  assert.equal(failed.signal, null);
  assert.equal(failed.output, 'boom\n');
});

for (const stream of ['stdout', 'stderr']) {
  test(`runTestCommand bounds ${stream} output while preserving failure diagnostics`, async (t) => {
    const dir = repoDir(t);
    const limit = 64 * 1024;
    const diagnostic = '\nFAIL: final diagnostic\n';

    for (const length of [limit - 1, limit, limit + 32768]) {
      // An ASCII payload gives an exact character count. Waiting for normal
      // exit lets Node drain the pipe even when it exceeds a single read.
      const script = `process.${stream}.write("x".repeat(${length - diagnostic.length}) + ${JSON.stringify(diagnostic)}); process.exitCode = 7;`;
      const result = await runTestCommand(`"${process.execPath}" -e '${script}'`, {
        cwd: dir,
        env: process.env,
        timeoutMs: 10000
      });

      assert.equal(result.code, 7, `payload length ${length}`);
      assert.equal(result.timedOut, false, `payload length ${length}`);
      assert.equal(
        result.output,
        'x'.repeat(Math.min(length, limit) - diagnostic.length) + diagnostic,
        `payload length ${length} keeps the complete output or its bounded tail`
      );
    }
  });
}
test('runTestCommand reports the signal that killed the command', async (t) => {
  // The shell kills itself the way the OOM killer would end a test runner
  const result = await runTestCommand('echo partial; kill -9 $$', { cwd: repoDir(t), env: process.env, timeoutMs: 10000 });
  assert.deepEqual(result, { code: null, signal: 'SIGKILL', timedOut: false, output: 'partial\n' });
});

test('describeStepFailure names the killing signal only when there was one', () => {
  assert.equal(describeStepFailure('tests', 'npm test', { code: 1, signal: null }), 'tests failed (npm test)');
  assert.equal(describeStepFailure('tests', 'npm test', { code: null, signal: 'SIGKILL' }), 'tests failed (npm test): killed by SIGKILL');
  assert.equal(describeStepFailure('dependency install', 'npm ci', { code: null, signal: 'SIGSEGV' }), 'dependency install failed (npm ci): killed by SIGSEGV');
  // A stubbed runner without a signal field keeps the plain reason
  assert.equal(describeStepFailure('tests', 'make test', { code: 2 }), 'tests failed (make test)');
});

test('runTestCommand resolves a launch spawn refuses up front instead of rejecting', async (t) => {
  const dir = repoDir(t);
  const badCommand = await runTestCommand('echo a\0b', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.equal(badCommand.code, null);
  assert.equal(badCommand.timedOut, false);
  assert.match(badCommand.output, /null bytes/);

  const badEnv = await runTestCommand('echo hi', { cwd: dir, env: { PATH: process.env.PATH, BAD: 'x\0y' }, timeoutMs: 10000 });
  assert.equal(badEnv.code, null);
  assert.match(badEnv.output, /null bytes/);

  // A later command still runs normally
  const ok = await runTestCommand('echo hello', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(ok, { code: 0, signal: null, timedOut: false, output: 'hello\n' });
});

test('runTestCommand kills a command that exceeds the timeout', async (t) => {
  const result = await runTestCommand('sleep 30', { cwd: repoDir(t), env: process.env, timeoutMs: 100 });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.code, 0);
});

test('runTestCommand runs inside the requested checkout even when its path contains spaces', async (t) => {
  const dir = path.join(repoDir(t), 'checkout with spaces');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'marker.txt'), 'checkout marker');
  fs.writeFileSync(path.join(dir, 'inspect.cjs'), `
    const fs = require('node:fs');
    process.stdout.write(JSON.stringify({
      cwd: process.cwd(),
      marker: fs.readFileSync('marker.txt', 'utf8')
    }));
  `);

  const result = await runTestCommand(`"${process.execPath}" inspect.cjs`, {
    cwd: dir, env: process.env, timeoutMs: 10000
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.timedOut, false);
  assert.deepEqual(JSON.parse(result.output), {
    cwd: fs.realpathSync(dir),
    marker: 'checkout marker'
  });
});

test('runTestCommand does not inherit credentials excluded from the supplied environment', async (t) => {
  // Use a fake parent credential so this catches accidental inheritance even
  // on machines where no real credentials are configured.
  const key = 'SDG_TEST_PARENT_SECRET';
  const previous = process.env[key];
  process.env[key] = 'parent-only-test-value';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const dir = repoDir(t, {
    'inspect.cjs': `
      process.stdout.write(JSON.stringify({
        secret: process.env.SDG_TEST_PARENT_SECRET ?? null,
        token: process.env.GITHUB_TOKEN ?? null,
        cloud: process.env.AWS_SECRET_ACCESS_KEY ?? null,
        gitConfig: process.env.GIT_CONFIG_COUNT ?? null,
        ci: process.env.CI ?? null,
        lang: process.env.LANG ?? null
      }));
    `
  });
  const env = {
    ...scrubEnv({
      ...process.env,
      GITHUB_TOKEN: 'fake-token',
      AWS_SECRET_ACCESS_KEY: 'fake-cloud-secret',
      GIT_CONFIG_COUNT: '1',
      LANG: 'C'
    }),
    CI: 'true'
  };
  const result = await runTestCommand(`"${process.execPath}" inspect.cjs`, {
    cwd: dir, env, timeoutMs: 10000
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.timedOut, false);
  assert.deepEqual(JSON.parse(result.output), {
    secret: null, token: null, cloud: null, gitConfig: null, ci: 'true', lang: 'C'
  });
});

test('runTestCommand does not kill a command when the timeout exceeds the timer limit', async (t) => {
  // 25 days in ms overflows a 32-bit timer delay, which Node turns into 1ms
  const result = await runTestCommand('sleep 0.3; echo done', { cwd: repoDir(t), env: process.env, timeoutMs: 25 * 24 * 60 * 60 * 1000 });
  assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' });
});

test('runTestCommand runs without a time limit when the timeout is missing, zero or invalid', async (t) => {
  // setTimeout turns a NaN, zero or negative delay into 1ms, which would kill
  // the command before it finished and report a timeout
  for (const timeoutMs of [undefined, 0, -1, NaN, 'abc']) {
    const result = await runTestCommand('sleep 0.2; echo done', { cwd: repoDir(t), env: process.env, timeoutMs });
    assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' }, `timeoutMs: ${String(timeoutMs)}`);
  }
});

test('runTestCommand keeps a multibyte character split across two writes intact', async (t) => {
  // "✓" is e2 9c 93; the pause makes the two halves arrive as separate chunks
  const script = 'process.stdout.write(Buffer.from([0xe2, 0x9c])); setTimeout(() => process.stdout.write(Buffer.from([0x93, 0x0a])), 100)';
  const result = await runTestCommand(`"${process.execPath}" -e "${script}"`, { cwd: repoDir(t), env: process.env, timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.equal(result.output, '✓\n');
});

test('runTestCommand returns when the command exits even if a background child holds its output open', async (t) => {
  const started = Date.now();
  const result = await runTestCommand('sleep 30 & echo done', { cwd: repoDir(t), env: process.env, timeoutMs: 20000 });
  assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' });
  assert.ok(Date.now() - started < 10000, 'resolved without waiting for the background child');
});

test('runTestCommand kills processes the command left running after it exits', async (t) => {
  const dir = repoDir(t);
  const marker = path.join(dir, 'leftover-ran');
  const result = await runTestCommand(`(sleep 1; touch "${marker}") >/dev/null 2>&1 & echo done`, { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(result, { code: 0, signal: null, timedOut: false, output: 'done\n' });
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(marker), false);
});

// The conflict fixer and babysitter call killActiveTests from their signal
// handlers; a test gate it missed would outlive the interrupted run
test('killActiveTests stops a running test command and everything in its process group', async (t) => {
  const dir = repoDir(t);
  const marker = path.join(dir, 'grandchild-ran');
  const started = Date.now();
  const running = runTestCommand(`(sleep 1; touch "${marker}") >/dev/null 2>&1 & sleep 30`, { cwd: dir, env: process.env, timeoutMs: 60000 });
  await new Promise(resolve => setTimeout(resolve, 200));

  killActiveTests();
  const result = await running;

  assert.equal(result.code, null, 'killed by a signal, not a normal exit');
  assert.equal(result.timedOut, false, 'an interrupt is not reported as a timeout');
  assert.ok(Date.now() - started < 10000, 'resolved without waiting for the command or its timeout');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(marker), false, 'the backgrounded grandchild was killed with the group');
});

test('killActiveTests leaves no finished command registered, so later commands run normally', async (t) => {
  const dir = repoDir(t);
  const first = await runTestCommand('echo first', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(first, { code: 0, signal: null, timedOut: false, output: 'first\n' });

  // Nothing is running: a no-op that must not throw or affect what follows
  killActiveTests();

  const second = await runTestCommand('echo second', { cwd: dir, env: process.env, timeoutMs: 10000 });
  assert.deepEqual(second, { code: 0, signal: null, timedOut: false, output: 'second\n' });
});

test('killActiveTests stops every command running at once', async (t) => {
  const dir = repoDir(t);
  const started = Date.now();
  const runs = [
    runTestCommand('sleep 30', { cwd: dir, env: process.env, timeoutMs: 60000 }),
    runTestCommand('sleep 30', { cwd: dir, env: process.env, timeoutMs: 60000 })
  ];
  await new Promise(resolve => setTimeout(resolve, 200));

  killActiveTests();
  const results = await Promise.all(runs);

  for (const result of results) {
    assert.equal(result.code, null);
    assert.equal(result.timedOut, false);
  }
  assert.ok(Date.now() - started < 10000, 'both resolved without waiting for their timeout');
});

test('tailLines keeps the last lines of output', () => {
  assert.equal(tailLines('a\nb\nc\n', 2), 'b\nc');
});

test('runTestCommand trims long output to its tail without splitting a surrogate pair', async (t) => {
  // 32768 two-unit emoji plus one char is 65537 units; a plain 64 KiB tail
  // would start with the low half of the first emoji
  const script = "process.stdout.write('\\u{1F600}'.repeat(32768) + 'x')";
  const result = await runTestCommand(`"${process.execPath}" -e "${script}"`, { cwd: repoDir(t), env: process.env, timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.equal(result.output.isWellFormed(), true);
  assert.equal(result.output, '\u{1F600}'.repeat(32767) + 'x');
});

test('tailLines keeps only the final redraw of a carriage-return progress line', () => {
  const progress = Array.from({ length: 500 }, (_, i) => `progress ${i}/499`).join('\r');
  const output = `FAIL test/a.test.js\nexpected 1 to equal 2\n${progress}\r\ndone\r\n`;
  assert.equal(tailLines(output, 3), 'expected 1 to equal 2\nprogress 499/499\ndone');
});

test('tailLines treats CRLF line endings as plain newlines', () => {
  assert.equal(tailLines('a\r\nb\r\nc\r\n', 2), 'b\nc');
});

test('tailLines keeps the visible text when a redraw ends with a bare carriage return', () => {
  assert.equal(tailLines('loading\rready\r\nnext', 2), 'ready\nnext');
  assert.equal(tailLines('spinner\r', 1), 'spinner');
});

test('tailLines keeps blank lines between output lines', () => {
  assert.equal(tailLines('a\n\nb', 3), 'a\n\nb');
  assert.equal(tailLines(undefined), '');
});

const withJust = {};
const JUST = { install: null, test: 'just test' };

test('detectTestCommand runs just test for a justfile test recipe', (t) => {
  const recipes = [
    'test:\n    cargo test\n',
    '@test:\n    cargo test\n',
    'build:\n    cargo build\n\ntest: build\n    cargo test\n',
    'build opt="":\n    cargo build\n\nlint:\n    cargo clippy\n\ntest: build && lint\n    cargo test\n',
    'fetch:\n    true\nbuild: fetch\n    cargo build\ntest: build\n    cargo test\n',
    '# Run the suite\n[group("ci")]\ntest filter="" *args: build # all tests\n    cargo test {{filter}} {{args}}\nbuild:\n    true\n',
    'test $RUST_BACKTRACE = "1" target=(arch()):\n    cargo test\n',
    'check:\n    cargo test\n\nalias test := check\n',
    'alias test := check\ncheck *args: build\n    cargo test\nbuild:\n    true\n',
    'set shell := ["bash", "-c"]\nexport RUST_LOG := "debug"\ntest:\n    cargo test\n',
    'test:\r\n    cargo test\r\n'
  ];
  for (const justfile of recipes) {
    assert.deepEqual(detectTestCommand(repoDir(t, { justfile }), {}, withJust), JUST, justfile);
  }

  // The name is matched in any case, and .justfile counts too
  assert.deepEqual(detectTestCommand(repoDir(t, { Justfile: 'test:\n    go test ./...\n' }), {}, withJust), JUST);
  assert.deepEqual(detectTestCommand(repoDir(t, { '.justfile': 'test:\n    go test ./...\n' }), {}, withJust), JUST);

  // just manages its own dependencies, even with installDeps on
  const withPkg = repoDir(t, { justfile: 'test:\n    npx vitest\n', 'package.json': JSON.stringify({ dependencies: { x: '1' } }) });
  assert.deepEqual(detectTestCommand(withPkg, {}, { ...withJust, installDeps: true }), JUST);
});

test('detectTestCommand skips a justfile without a test recipe just test can run', (t) => {
  const skipped = [
    '',
    'build:\n    cargo build\n',
    // A required parameter fails `just test` with "got 0 arguments"
    'test target:\n    cargo test {{target}}\n',
    'test +files:\n    cargo test {{files}}\n',
    'test filter="" target:\n    cargo test\n',
    // An alias runs its target with no arguments, and must point at a recipe
    'check target:\n    cargo test {{target}}\n\nalias test := check\n',
    'alias test := check\n',
    'alias test := tools::check\nmod tools\n',
    // just rejects an alias that shares its name with a recipe
    'alias test := check\ncheck:\n    true\ntest:\n    true\n',
    // Dependencies run with no arguments too, transitively
    'build target:\n    cargo build {{target}}\n\ntest: build\n    cargo test\n',
    'build +targets:\n    cargo build\n\ntest: && build\n    cargo test\n',
    'fetch url:\n    curl {{url}}\nbuild: fetch\n    cargo build\ntest: build\n    cargo test\n',
    'check: build\n    true\nbuild target:\n    true\nalias test := check\n',
    // A missing dependency, a cycle, or one given arguments cannot be verified
    'test: build\n    cargo test\n',
    'a: b\n    true\nb: a\n    true\ntest: a\n    true\n',
    'build target:\n    true\ntest: (build "x")\n    cargo test\n',
    // Variable assignments, other recipes, indented body lines and comments
    'test := "unit"\n',
    'tests:\n    cargo test\n',
    '_test:\n    cargo test\n',
    'ci:\n    test: not a header\n',
    '# test:\n',
    'alias t := test-all\ntest-all:\n    cargo test\n'
  ];
  for (const justfile of skipped) {
    assert.equal(detectTestCommand(repoDir(t, { justfile }), {}, withJust), null, justfile);
  }

  // just stops with "Multiple candidate justfiles" when there is more than one
  const twoFiles = repoDir(t, { justfile: 'test:\n    true\n', '.justfile': 'test:\n    true\n' });
  assert.equal(detectTestCommand(twoFiles, {}, withJust), null);

  // Only a regular file at the root counts
  const dirNamed = repoDir(t);
  fs.mkdirSync(path.join(dirNamed, 'justfile'));
  assert.equal(detectTestCommand(dirNamed, {}, withJust), null);
  const nested = repoDir(t);
  fs.mkdirSync(path.join(nested, 'lib'));
  fs.writeFileSync(path.join(nested, 'lib', 'justfile'), 'test:\n    true\n');
  assert.equal(detectTestCommand(nested, {}, withJust), null);
});

test('detectTestCommand falls back to the toolchain command when just is not on PATH', (t) => {
  const justfile = 'test:\n    cargo test --all-features\n';
  const cargo = repoDir(t, { justfile, 'Cargo.toml': '[package]\nname = "x"\n' });
  assert.deepEqual(detectTestCommand(cargo, {}, withoutJust), { install: null, test: 'cargo test' });
  const go = repoDir(t, { justfile, 'go.mod': 'module x\n' });
  assert.deepEqual(detectTestCommand(go, {}, withoutJust), { install: null, test: 'go test ./...' });
  // With nothing else to run there is no test command
  assert.equal(detectTestCommand(repoDir(t, { justfile }), {}, withoutJust), null);

  // The probe is only asked about just, and only when a runnable recipe exists
  const asked = [];
  const probe = { commandAvailable: (command) => { asked.push(command); return true; } };
  detectTestCommand(repoDir(t, { justfile: 'build:\n    true\n', 'Cargo.toml': '' }), {}, probe);
  assert.deepEqual(asked, []);
  assert.deepEqual(detectTestCommand(cargo, {}, probe), JUST);
  assert.deepEqual(asked, ['just']);
});

test('commandOnPath reports whether a binary runs', () => {
  assert.equal(commandOnPath(process.execPath), true);
  assert.equal(commandOnPath('sure-daily-no-such-binary-xyz'), false);
});

test('detectTestCommand prefers npm test and make test over just, and just over toolchains', (t) => {
  const justfile = 'test:\n    cargo test --all-features\n';
  const npm = repoDir(t, { justfile, 'package.json': pkg({ test: 'node --test' }) });
  assert.deepEqual(detectTestCommand(npm, {}, withJust), { install: null, test: 'npm test' });

  const make = repoDir(t, { justfile, Makefile: 'test:\n\tcargo test\n' });
  assert.deepEqual(detectTestCommand(make, {}, withJust), { install: null, test: MAKE_TEST_COMMAND });

  const cargo = repoDir(t, { justfile, 'Cargo.toml': '[package]\nname = "x"\n' });
  assert.deepEqual(detectTestCommand(cargo, {}, withJust), JUST);

  // A justfile without a runnable test recipe leaves the toolchain detection alone
  const noRecipe = repoDir(t, { justfile: 'build:\n    cargo build\n', 'Cargo.toml': '[package]\nname = "x"\n' });
  assert.deepEqual(detectTestCommand(noRecipe, {}, withJust), { install: null, test: 'cargo test' });

  // A configured testCommand still wins
  assert.deepEqual(detectTestCommand(cargo, { testCommand: 'just test-all' }, withJust), { install: null, test: 'just test-all' });
});
