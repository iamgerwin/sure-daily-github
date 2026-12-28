import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { clampTimerMs, keepTail } from './process.js';

// Keep only the end of the output: that is where test runners print failures
const MAX_OUTPUT_CHARS = 64 * 1024;

// The clone holds PR code, so a manifest may be a directory, a FIFO or a
// symlink to a device. Reading a FIFO or /dev/zero blocks the whole process
// before any test timeout starts, and a directory throws EISDIR out of the
// gate; only a regular file (after following symlinks) is read.
function readRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile() ? fs.readFileSync(filePath, 'utf8') : null;
  } catch (_) {
    return null;
  }
}

function readJson(dir, file, { stripBom = false } = {}) {
  const text = readRegularFile(path.join(dir, file));
  if (text === null) return null;
  try {
    return JSON.parse(stripBom ? text.replace(/^\uFEFF/, '') : text);
  } catch (_) {
    return null;
  }
}

// npm strips a leading UTF-8 byte order mark (common in files saved on
// Windows) before parsing package.json; JSON.parse rejects it, which would
// hide the repo's test script and dependencies from the gate
const readPackageJson = (dir) => readJson(dir, 'package.json', { stripBom: true });

// Composer allows a script to be one command or a list of them
function hasComposerTestScript(dir) {
  const script = readJson(dir, 'composer.json')?.scripts?.test;
  if (typeof script === 'string') return script.trim() !== '';
  return Array.isArray(script) && script.some(step => typeof step === 'string' && step.trim() !== '');
}

// A fresh clone has no vendor/ directory, so a PHP suite needs an install
// first (from composer.lock when committed; otherwise Composer resolves and
// writes one, which stays untracked and is never pushed). Composer stops a
// script after 300 seconds by default; the gate's own timeout applies instead.
const COMPOSER_INSTALL = 'composer install --no-interaction --no-progress';
const COMPOSER_TEST = 'composer run-script --timeout=0 test';

// A rule line whose target list includes `test` (`test:`, `test::`, `unit test:`),
// but not a variable assignment such as `test := ...` or `test ::= ...`
const MAKE_TEST_RULE = /^(?:[^\s:#=]+[ \t]+)*test(?:[ \t]+[^\s:#=]+)*[ \t]*::?(?![:=])/m;

// Most repositories have a test/ directory. Unless the makefile declares
// `.PHONY: test`, make takes that directory for the target, reports it
// "up to date" without running the recipe and exits 0, so the gate would pass
// without running a single test. Declaring it phony on the command line makes
// the recipe always run; prerequisites are still built as usual.
export const MAKE_TEST_COMMAND = "make --eval='.PHONY: test' test";

function hasMakeTestTarget(dir) {
  // make reads only the first of these that exists, so a test target in a
  // later one is never reachable by `make test`
  const name = ['GNUmakefile', 'makefile', 'Makefile'].find(file => fs.existsSync(path.join(dir, file)));
  if (!name) return false;
  // The repository is PR code: a makefile that is a directory or unreadable
  // stops make itself ("Is a directory. Stop."), so there is no reachable test
  // target, and throwing here would end the attempt as an error instead
  const text = readRegularFile(path.join(dir, name));
  return text !== null && MAKE_TEST_RULE.test(text);
}

// just reads the one file in the directory named `justfile` (in any case) or
// `.justfile`; with more than one it stops with "Multiple candidate
// justfiles", so there is no reachable recipe then. Only a `test` recipe (or
// an `alias test := ...`) that `just test` can run without arguments counts:
// a required parameter makes it fail with "got 0 arguments", which would
// block every PR on the repo. Recipe headers start at column 0 (`test:`,
// `@test:`, `test filter="" *args: build`); bodies are indented.
const JUSTFILE_NAME = /^\.?justfile$/i;
const JUST_TEST_HEADER = /^@?test(?=[\s:])(.*)$/gm;
const JUST_TEST_ALIAS = /^alias[ \t]+test[ \t]*:=/m;

// Whether a recipe header after its name (`a b="x y" *rest: deps`) declares
// only parameters with defaults or the zero-or-more `*` variadic
function justHeaderRunnable(rest) {
  const text = rest
    .replace(/'[^']*'|"[^"]*"|`[^`]*`|\([^)]*\)/g, "''")
    .replace(/[ \t]*=[ \t]*/g, '=');
  const colon = text.indexOf(':');
  // `test := "x"` is a variable assignment, not a recipe
  if (colon === -1 || text[colon + 1] === '=') return false;
  return text.slice(0, colon).split(/\s+/).filter(Boolean)
    .every(param => param.includes('=') || /^\$?\*/.test(param));
}

function hasJustTestRecipe(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter(name => JUSTFILE_NAME.test(name));
  } catch (_) {
    return false;
  }
  if (names.length !== 1) return false;
  const text = readRegularFile(path.join(dir, names[0]));
  if (text === null) return false;
  if (JUST_TEST_ALIAS.test(text)) return true;
  return [...text.replace(/\r\n/g, '\n').matchAll(JUST_TEST_HEADER)].some(match => justHeaderRunnable(match[1]));
}

// The first lockfile found picks the install command, so npm keeps precedence
// in a repo that ships several. `npm ci` installs from either npm lockfile; a
// repo may ship only the shrinkwrap. Without an install, a pnpm or yarn repo
// runs its tests against a fresh clone with no node_modules and always fails.
// Bun writes a text bun.lock (1.2+) or a binary bun.lockb (older releases).
// The third entry runs the package.json test script. Yarn 2+ installs with
// Plug'n'Play by default (and zero-install repos commit .pnp.cjs instead of
// node_modules), so there is no node_modules/.bin for `npm test` to put on
// PATH and every binary the script calls (jest, vitest) is "not found"; only
// `yarn test` loads the PnP resolver. pnpm and bun write a node_modules that
// `npm test` runs against as before.
const LOCKFILE_INSTALLS = [
  ['package-lock.json', 'npm ci', 'npm test'],
  ['npm-shrinkwrap.json', 'npm ci', 'npm test'],
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile', 'npm test'],
  ['yarn.lock', 'yarn install --frozen-lockfile', 'yarn test'],
  ['bun.lock', 'bun install --frozen-lockfile', 'npm test'],
  ['bun.lockb', 'bun install --frozen-lockfile', 'npm test']
];

// Many libraries do not commit a lockfile; without an install their tests run
// against a fresh clone with no node_modules and always fail. --no-package-lock
// keeps the install from writing a lockfile into the work tree.
const UNLOCKED_NPM_INSTALL = 'npm install --no-package-lock --no-audit --no-fund';
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

function declaresDependencies(pkg) {
  return DEPENDENCY_FIELDS.some(field => {
    const deps = pkg?.[field];
    return deps && typeof deps === 'object' && Object.keys(deps).length > 0;
  });
}

// The first lockfile entry found, or undefined
function findLockfile(dir) {
  return LOCKFILE_INSTALLS.find(([file]) => fs.existsSync(path.join(dir, file)));
}

function lockfileInstall(dir) {
  const locked = findLockfile(dir)?.[1];
  if (locked) return locked;
  return declaresDependencies(readPackageJson(dir)) ? UNLOCKED_NPM_INSTALL : null;
}

// Toolchains whose manifest at the repository root implies a standard test
// command. Checked after npm, make and just, which a repo uses to wrap these.
// Swift Package Manager reads Package.swift and resolves its own packages.
const NATIVE_TEST_COMMANDS = [
  ['go.mod', 'go test ./...'],
  ['Cargo.toml', 'cargo test'],
  ['Package.swift', 'swift test']
];

// Maven and Gradle builds resolve their own dependencies, like Go and Cargo.
// A committed wrapper pins the build tool version the project expects, so it
// is preferred over a build tool on PATH; it runs through sh because a
// wrapper committed from Windows often lacks its executable bit.
const JVM_BUILDS = [
  { manifests: ['pom.xml'], wrapper: 'mvnw', tool: 'mvn', args: '-B test' },
  {
    manifests: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    wrapper: 'gradlew',
    tool: 'gradle',
    args: 'test'
  }
];

const isFile = (dir, file) => {
  try {
    return fs.statSync(path.join(dir, file)).isFile();
  } catch (_) {
    return false;
  }
};

function nativeTestCommand(dir) {
  const native = NATIVE_TEST_COMMANDS.find(([file]) => fs.existsSync(path.join(dir, file)))?.[1];
  if (native) return native;
  const build = JVM_BUILDS.find(({ manifests }) => manifests.some(file => fs.existsSync(path.join(dir, file))));
  if (!build) return null;
  return isFile(dir, build.wrapper) ? `sh ./${build.wrapper} ${build.args}` : `${build.tool} ${build.args}`;
}

// Deno reads deno.json or, failing that, deno.jsonc. A `test` task is the
// repository's own way to run its suite (often with the permissions its tests
// need), as an npm test script is; otherwise `deno test` runs the standard
// test files. A config with comments (allowed in both files) is not plain
// JSON, so its tasks cannot be read here and it falls back to `deno test`.
const DENO_CONFIG_FILES = ['deno.json', 'deno.jsonc'];

function denoTestCommand(dir) {
  const name = DENO_CONFIG_FILES.find(file => fs.existsSync(path.join(dir, file)));
  if (!name) return null;
  const task = readJson(dir, name)?.tasks?.test;
  // A task is a command string, or (Deno 2) an object with a command and/or
  // the tasks it depends on
  const defined = typeof task === 'string'
    ? task.trim() !== ''
    : Boolean(task) && typeof task === 'object' && !Array.isArray(task);
  return defined ? 'deno task test' : 'deno test';
}

// MSBuild picks the project itself only when the folder holds exactly one
// solution or project file (`*.sln`, `*.slnx`, any `*.*proj`); with more it
// stops with MSB1011. Only that single-file case runs `dotnet test`, and only
// for solution and .NET language project types: a lone `.vcxproj` or
// `.sqlproj` is not a test suite dotnet can run. The file name never reaches
// the shell command, since it comes from PR code.
const DOTNET_ENTRY = /\.(?:sln|slnx|[^.]*proj)$/i;
const DOTNET_RUNNABLE = /\.(?:sln|slnx|csproj|fsproj|vbproj)$/i;

function hasDotnetEntry(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return false;
  }
  const candidates = entries.filter(entry => entry.isFile() && DOTNET_ENTRY.test(entry.name));
  return candidates.length === 1 && DOTNET_RUNNABLE.test(candidates[0].name);
}

// Zig builds have no implicit test step: `zig build test` runs only what the
// build script registers as `b.step("test", ...)`, and fails with "no step
// named 'test'" otherwise, which would block every PR on a repo without one.
// Only a root build.zig that declares that step counts; line comments are
// ignored so a commented-out step does not. zig build fetches the packages in
// build.zig.zon itself, so there is no install step.
const ZIG_TEST_STEP = /\.step\(\s*"test"\s*,/;

function hasZigTestStep(dir) {
  const text = readRegularFile(path.join(dir, 'build.zig'));
  return text !== null && ZIG_TEST_STEP.test(text.replace(/\/\/.*$/gm, ''));
}

// Returns { install, test } shell commands, or null when the repository has no
// test suite we can run. A configured testCommand is used as-is, but still gets
// the dependency install a fresh clone needs.
export function detectTestCommand(dir, repoConfig = {}, { installDeps = true } = {}) {
  const install = installDeps ? lockfileInstall(dir) : null;
  if (repoConfig.testCommand) {
    return { install, test: repoConfig.testCommand };
  }

  const testScript = readPackageJson(dir)?.scripts?.test;
  // `npm init` writes a stub test script that always fails
  if (typeof testScript === 'string' && testScript.trim() && !/no test specified/.test(testScript)) {
    // Picked by the lockfile even without an install: a zero-install yarn
    // repo commits its PnP files and still runs only through yarn
    return { install, test: findLockfile(dir)?.[2] ?? 'npm test' };
  }

  if (hasMakeTestTarget(dir)) {
    return { install: null, test: MAKE_TEST_COMMAND };
  }

  // A justfile is a task runner like make, and wraps the toolchains below the
  // same way; it manages its own dependencies, so there is no install step
  if (hasJustTestRecipe(dir)) {
    return { install: null, test: 'just test' };
  }

  // Checked after npm, make and just, which a repo may use to wrap it; its install
  // is Composer's alone, since the npm lockfile does not serve a PHP suite
  if (hasComposerTestScript(dir)) {
    return { install: installDeps ? COMPOSER_INSTALL : null, test: COMPOSER_TEST };
  }

  // Go, Cargo, SwiftPM, Maven, Gradle and Deno fetch dependencies
  // themselves, so there is no install step
  const native = nativeTestCommand(dir) || denoTestCommand(dir);
  if (native) {
    return { install: null, test: native };
  }

  // dotnet test restores packages itself, so there is no install step either
  if (hasDotnetEntry(dir)) {
    return { install: null, test: 'dotnet test' };
  }

  if (hasZigTestStep(dir)) {
    return { install: null, test: 'zig build test' };
  }

  return null;
}

// Process groups of commands still running, so an interrupted run can kill them
const activeChildren = new Set();

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (_) {
    // Already exited
  }
}

export function killActiveTests() {
  for (const child of activeChildren) killGroup(child);
}

// Runs a shell command in its own process group so a timeout also kills the
// processes it spawned. Resolves { code, signal, timedOut, output }; never
// rejects. `signal` names the signal that killed the command (code is then
// null), so a test run ended by the OOM killer or a crash is not reported as
// an unexplained failure. A timeoutMs that is not a positive number means no
// time limit, as in runProcess: passed to setTimeout as is, a missing (NaN) or
// zero delay fires after 1ms, killing the suite at once and reporting it as
// timed out.
export function runTestCommand(command, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    const append = (chunk) => {
      output = keepTail(output + chunk, MAX_OUTPUT_CHARS);
    };

    // spawn throws instead of emitting 'error' for arguments it refuses up
    // front (a NUL character in the command or an env value). Report that as
    // a failed launch like any other, so the gate fails this PR with the
    // reason instead of rejecting out of the caller
    let child;
    try {
      child = spawn(command, { cwd, env, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, signal: null, timedOut: false, output: error.message });
      return;
    }
    activeChildren.add(child);
    // Decode on the stream so a multibyte character split across two reads is
    // not turned into U+FFFD (decoding each chunk on its own would)
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killGroup(child);
      }, clampTimerMs(timeoutMs))
      : null;

    // Once the command itself exits, anything it left running in its group
    // (a backgrounded server or watcher) is an orphan: kill it so it cannot
    // keep stdout open and stall 'close' until the timeout, or touch the work
    // tree after the gate has passed
    child.on('exit', () => killGroup(child));
    child.on('error', (error) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ code: null, signal: null, timedOut, output: `${output}${error.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ code, signal: signal ?? null, timedOut, output });
    });
  });
}

// The failure reason for a test gate step that did not exit 0. A step killed
// by a signal says so: its output usually ends mid-run with no error, and the
// signal (SIGKILL from the OOM killer, SIGSEGV) is the only clue to the cause.
export function describeStepFailure(label, command, result = {}) {
  const reason = `${label} failed (${command})`;
  return result.signal ? `${reason}: killed by ${result.signal}` : reason;
}

// The last `count` lines of command output, as a terminal would show them.
// Progress bars and spinners (npm, jest, cargo) redraw one line with bare \r,
// so a single "line" can hold thousands of redraws: kept raw it fills the whole
// tail with noise, hides the failure lines above it, and garbles the indented
// fix-conflicts report. Each line keeps only its last non-empty redraw, and
// CRLF endings count as plain newlines.
export function tailLines(text, count = 20) {
  return String(text ?? '')
    .replace(/\r+\n/g, '\n')
    .trimEnd()
    .split('\n')
    .map(line => line.split('\r').filter(Boolean).pop() ?? '')
    .slice(-count)
    .join('\n');
}
