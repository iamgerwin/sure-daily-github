# Sure Daily GitHub

> Lean automation for daily GitHub commits - VPS optimized

 A minimal Node.js automation tool that ensures consistent GitHub activity with configurable daily commit targets, optional randomization, and multi-repository selection strategies. Built specifically for low-resource VPS deployment.

## Features

- 🚀 **Lightweight** - Minimal dependencies, <50MB memory footprint
- 🔒 **Secure** - Environment-based token management, input validation
- ⏰ **Scheduled** - Cron-based automation with timezone support
- 📊 **Trackable** - State management to avoid duplicate commits
- 🧪 **Testable** - Dry-run mode for safe testing
- 🖥️ **VPS-Ready** - Systemd service included for production deployment
- 🎲 **Randomized Activity** - Range-based counts with time-based variations
- 🗂️ **Multi-Repo Selection** - Sequential, random, weighted, and round-robin strategies
- 🧮 **Stateful Limits** - Hourly/Daily/Weekly counters with timezone-aware resets
- 🍼 **PR Babysitting** - Addresses review comments on labeled PRs, never merges ([docs/BABYSIT.md](./docs/BABYSIT.md))
- 🔧 **Conflict Fixer** - Resolves merge conflicts on open PRs behind a test gate ([docs/CONFLICT_FIXER.md](./docs/CONFLICT_FIXER.md))

## Quick Start

### 1. Installation

```bash
# Clone the repository
git clone <your-repo-url>
cd sure-daily-github

# Install dependencies
npm install

# Make CLI executable (if needed)
chmod +x src/cli.js

# Link CLI globally (optional)
npm link
```

### 2. Configuration

```bash
# Create example configuration
node src/cli.js init

# Edit the configuration
nano config/config.yaml
```

Update `config/config.yaml` with your repository details (number or range-based `dailyTarget`):

```yaml
repositories:
  - owner: "yourusername"
    repo: "your-repo"
    enabled: true
    # branch: "main"  # Omit to use the repository's default branch
    # Fixed number or range
    # dailyTarget: 1
    dailyTarget:
      min: 3
      max: 7
    path: "daily-updates"
    commitMessage: "docs: daily update ${date}"
```

### 3. GitHub Token Setup

Create a GitHub Personal Access Token:

1. Go to https://github.com/settings/tokens
2. Click "Generate new token" → "Fine-grained tokens"
3. Select the target repositories and grant the repository permissions for the commands you use (table below)
4. Copy the token

#### Token permissions

Fine-grained tokens always include `Metadata: Read`. Each command needs:

| Command | Repository permissions |
|---------|------------------------|
| `run` / `start`, commit mode | `Contents: Read and write` |
| `run` / `start`, issue mode | `Issues: Read and write` |
| `fix-conflicts` | `Contents: Read and write`, `Pull requests: Read` |
| `babysit` (also `start` with `babysit.enabled`) | `Contents: Read and write`, `Issues: Read and write`, `Pull requests: Read and write` |
| `pr-maint` | `Issues: Read and write`, `Pull requests: Read and write`, `Commit statuses: Read and write`, `Checks: Read` |
| `validate`, `status`, `init` | none (no token needed) |

`fix-conflicts` and `babysit` push to pull request branches; a push that changes `.github/workflows/` is also rejected without `Workflows: Read and write`. A classic token needs the `repo` scope (plus `workflow` for that case). A missing permission shows up as a `403 Resource not accessible by personal access token` error in the logs.

Set the environment variable:

```bash
# Create .env file
cp .env.example .env

# Edit and add your token
echo "GITHUB_TOKEN=ghp_your_token_here" > .env
```

The `.env` in the current directory is read first; the `.env` in the install directory then fills any variable still unset, so `node /path/to/sure-daily-github/src/cli.js run` works from any directory. Variables already set in the environment (e.g. systemd `Environment=`) always take precedence.

### 4. Test

```bash
# Validate configuration (pretty prints mode, ranges/randomization)
node src/cli.js validate

# Test with dry-run (no actual writes; logs the issue title and labels, or the
# commit file path and message, each action would use)
node src/cli.js run --dry-run

# Run unit tests
npm test

# Check repository status (times shown in general.timezone; reads local state, no GITHUB_TOKEN needed;
# disabled repositories are named below the table, not listed as pending)
node src/cli.js status
```

### 5. Run

```bash
# Run once manually (exits 1 if the run or any repository failed)
node src/cli.js run

# Start scheduler (keeps running)
node src/cli.js start
```

## CLI Commands

```bash
sure-daily-github init              # Create example configuration
sure-daily-github validate          # Validate configuration file
sure-daily-github run [--dry-run]   # Run once (manual trigger)
sure-daily-github start             # Start scheduler (daemon mode)
sure-daily-github status            # Check repository status (times in general.timezone)
sure-daily-github babysit [--dry-run] [--repo owner/repo] [--pr N]
                                    # Address review comments on PRs labeled "babysit"
sure-daily-github fix-conflicts [--dry-run] [--scan-only] [--repo owner/repo] [--pr N] [--scan-timeout S]
                                    # Resolve merge conflicts on open PRs (pushes only if tests pass)
sure-daily-github pr-maint [--mode shadow|act|autonomous] [--dry-run] [--repo owner/repo] [--pr N]
                                    # Label, track, and report open PRs through the policy engine (never merges)
sure-daily-github --help            # Show all commands
```

Every command accepts `--config <path>`; without it they read `CONFIG_PATH` (a relative value is resolved against the project root, not the working directory) or `config/config.yaml` in the project root, which is also where `init` writes. The scheduler (`start`) is covered in
[docs/SCHEDULER.md](./docs/SCHEDULER.md) and [docs/SCHEDULER_SETUP.md](./docs/SCHEDULER_SETUP.md).

### Babysit

`babysit` scans open PRs that carry the `babysit` label and handles each
review comment: it triages the comment with an AI engine (`opencode` or
`claude`), pushes fixes that pass the tests as a fast-forward of the PR
branch, and replies on every thread. Bot reviewers are tagged back for a
re-review. It never merges. Configure it in the `babysit:` block; set
`babysit.enabled: true` to also run it on the scheduler. See
[docs/BABYSIT.md](./docs/BABYSIT.md).

### Fix Conflicts

`fix-conflicts` merges the base branch into conflicted open PRs and pushes
the result (never forced) only if the repository's own tests pass
(`testCommand`, else `npm test` or `yarn test` for a yarn lockfile, else a `test` rule in the makefile, else a
`composer.json` `test` script after `composer install`, else
`go test ./...`, `cargo test` or `swift test` for a `go.mod`, `Cargo.toml` or
`Package.swift`, else
`mvn -B test` or `gradle test` for a Maven or Gradle build, through its
committed `mvnw`/`gradlew` wrapper when present, else
`deno task test` or `deno test` for a `deno.json` or `deno.jsonc`, else
`dotnet test` for a lone root solution or .NET project, else
`zig build test` for a `build.zig` with a `test` step). Source
hunks keep the newer change; `conflictFixer.sourceHunks` (`push` | `claude` |
`escalate`) can send them to manual review instead. Test files
(`test/**`, `tests/**`, `**/__tests__/**`, `*.test.js`, `*.spec.js`) are merged as a union of
both sides, and a test-count guard leaves the PR for review if a resolved test
file has fewer tests than either parent; `.test`/`.spec` files ending in
`.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts` or `.tsx` are test files too,
and so are Go `*_test.go` files, whose guard counts `Test`, `Benchmark`,
`Fuzz` and `Example` functions, and so are Python `test_*.py` and `*_test.py`
files, whose guard counts `def test...(` functions, and so are Deno
`*_test.ts` (and `.tsx`, `.mts`, `.js`, `.mjs`, `.jsx`) files, whose guard
counts `Deno.test(...)` calls.
Nothing runs until a repository is
allowed in the `conflictFixer:` block (default: empty allowlist). Runs are
idempotent via the run lock and a per-PR head-SHA ledger. See
[docs/CONFLICT_FIXER.md](./docs/CONFLICT_FIXER.md).

### PR Maintenance

`pr-maint` runs one tick of the pull request lifecycle orchestrator: it reads
every open PR by the configured `prMaint.authors`, decides lifecycle labels, a
sticky status comment and a dashboard issue, and sends every write through a
policy check (rate caps, circuit breaker). It never merges. A disabled
`prMaint` block only runs with `--dry-run`, and a tick takes its own lock
(`data/pr-maint.lock`). See [docs/PR_MAINTENANCE.md](./docs/PR_MAINTENANCE.md).

## VPS Deployment

### Option 1: Systemd Service (Recommended)

Create a systemd service for automatic startup and management.

```bash
# Copy service file
sudo cp deployment/sure-daily-github.service /etc/systemd/system/

# Edit service file with your paths
sudo nano /etc/systemd/system/sure-daily-github.service

# Update these lines:
#   WorkingDirectory=/path/to/sure-daily-github
#   Environment="GITHUB_TOKEN=your_token"

# Enable and start service
sudo systemctl daemon-reload
sudo systemctl enable sure-daily-github
sudo systemctl start sure-daily-github

# Check status
sudo systemctl status sure-daily-github

# View logs
sudo journalctl -u sure-daily-github -f
```

### Option 2: PM2 Process Manager

```bash
# Install PM2 globally
npm install -g pm2

# Start with PM2
pm2 start src/cli.js --name "sure-daily-github" -- start

# Save PM2 process list
pm2 save

# Setup PM2 startup script
pm2 startup
```

### Option 3: Cron (Simplest)

```bash
# Edit crontab
crontab -e

# Add entry to run every 6 hours
0 */6 * * * cd /path/to/sure-daily-github && /usr/bin/node src/cli.js run >> /var/log/sure-daily-github.log 2>&1
```

## Configuration Reference

### General Settings

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `timezone` | string | `UTC` | Default timezone |
| `dailyTarget` | number or range | `1` | Fixed count or `{ min, max }` (1-100) |
| `mode` | string | `commit` | Operation mode: `commit` or `issue` |
| `dryRun` | boolean | `false` | Test mode without actual commits |

#### Randomization (Optional)

```yaml
randomization:
  enabled: true
  issueCount: { min: 12, max: 50 }
  timeVariations:
    enabled: true
    hourly: { min: 1, max: 5 }
    daily: { min: 10, max: 30 }
    weekly: { min: 50, max: 150 }
```

Ranges must be whole numbers ≥ 1 with `min` ≤ `max`; invalid ranges are rejected when the configuration loads.

#### Repository Selection (Optional)

```yaml
repositorySelection:
  strategy: sequential   # sequential | random | weighted | round-robin
  randomizeOrder: false
  maxPerExecution: null  # number or null
```

### Schedule Settings

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable automatic scheduling |
| `cron` | string | none | Cron expression; required when `enabled` is `true` (the example config and `init` set one) |
| `timezone` | string | `general.timezone` | Timezone the cron expression fires in |

### Repository Settings

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `owner` | string | ✅ | GitHub username/organization |
| `repo` | string | ✅ | Repository name (each `owner/repo` may appear only once, case-insensitive) |
| `enabled` | boolean | ❌ | Enable/disable repository (default: true) |
| `branch` | string | ❌ | Target branch (default: the repository's default branch). Quote a name such as `"1.10"`: unquoted, YAML reads it as a number and `validate` rejects it unless it is a whole number |
| `dailyTarget` | number or range | ❌ | Override global target |
| `path` | string | ❌ | Path for commits (default: daily-updates; surrounding whitespace and leading, trailing, and repeated slashes are ignored) |
| `commitMessage` | string | ❌ | Commit message template (`${date}`, `${time}` in `general.timezone`, `${timestamp}` UTC ISO, `${repo}`, `${owner}`; default: `docs: daily update ${date}`) |
| `labels` | array | ❌ | Labels to apply (issue mode; default: `["automated"]`, and `[]` applies none); each name at most 50 characters, as GitHub requires. A repeated name is sent once (case-insensitive, as on GitHub; the first spelling wins) |
| `intervalMinutes` | range | ❌ | Issue mode: wait a random `{ min, max }` whole number of minutes between issues (default: no wait) |
| `weight` | number | ❌ | Positive weight for weighted selection (default: 1) |
| `testCommand` | string | ❌ | Test gate command for `fix-conflicts` and `babysit` (overrides detection) |
| `conflictFixer` | boolean | ❌ | Per-repo `fix-conflicts` gate override |

> See [docs/RANDOMIZATION.md](./docs/RANDOMIZATION.md) for detailed examples, [docs/BABYSIT.md](./docs/BABYSIT.md) for the `babysit:` block, and [docs/CONFLICT_FIXER.md](./docs/CONFLICT_FIXER.md) for the `conflictFixer:` block.

## State Management

- Persistent counters per repository with hourly/daily/weekly windows
- Timezone-aware resets using `general.timezone` (default `UTC`)
- Graceful fallbacks on state corruption (automatic `.bak` backup)
- Override storage path with `SDG_STATE_FILE`
- Exclusive run lock (`data/run.lock`) shared by `run`, the scheduler, `babysit`, and `fix-conflicts`

See [docs/STATE.md](./docs/STATE.md) for details.

## Backward Compatibility

The original behavior remains the default when advanced features are disabled:
- Sequential processing of all enabled repositories
- Single issue/commit per run per repository
- `dailyTarget` can remain a simple number
- If the state file is missing/corrupted, the tool falls back safely and continues

Existing configurations continue to work without changes. Optional blocks like `randomization` and `repositorySelection` enhance behavior only when provided.

## Security Best Practices

- ✅ Never commit `.env` files
- ✅ Use fine-grained tokens with only the permissions your commands need (see [Token permissions](#token-permissions))
- ✅ Rotate tokens regularly (set expiration dates)
- ✅ Use environment variables for all secrets
- ✅ Validate all configuration inputs
- ✅ Enable rate limiting (built-in)
- ✅ Review logs regularly

## Troubleshooting

### Authentication Failed

```bash
# Check token format
echo $GITHUB_TOKEN

# Should start with ghp_ or github_pat_ (personal access tokens),
# gho_ (OAuth app), or ghs_ / ghu_ (GitHub App, e.g. the GitHub Actions GITHUB_TOKEN).
# Spaces or a newline around the token are ignored; a blank value counts as unset.

# Test authentication (validate only checks the config file and never calls GitHub;
# a dry run signs in and then makes no changes)
node src/cli.js run --dry-run
```

### Rate Limit Issues

Every GitHub API call goes through a shared retry layer (`src/github/octokit.js`):

- Rate-limited requests (HTTP 429, a 403 with `retry-after` or `x-ratelimit-remaining: 0`, a secondary rate limit, or a GraphQL `RATE_LIMITED` error) are retried for any method, after the wait GitHub asks for (`retry-after`, or `x-ratelimit-reset` once the primary limit is spent). A rate-limited response without either header (a secondary rate limit, a bare 429, or a GraphQL `RATE_LIMITED` error) waits at least 60 seconds, as GitHub asks.
- A required wait longer than 60 seconds is not slept through: the request fails and the run reports it, so a spent hourly quota cannot stall a scheduled execution.
- Server errors (5xx), network failures and timeouts are retried with exponential backoff (1s, 2s, ...) only for reads (`GET`, `HEAD` and read-only GraphQL queries); a 5xx that carries `retry-after` (such as a 503 during maintenance) waits that long instead, and fails at once when the wait is longer than 60 seconds. A create that may already have been applied is never repeated.
- `GITHUB_REQUEST_RETRIES` sets how many retries follow the first attempt (a whole number, default `2`; `0` disables them, a number above `10` is capped at `10` with a warning, a non-numeric value keeps the default with a warning, and a blank value keeps it silently) and `GITHUB_REQUEST_TIMEOUT_MS` aborts each attempt after that many milliseconds (a whole number above zero, default `30000`; any other value, such as `1.5` or `0x10`, keeps the default).
- Handlers also pause between write requests: 1 second between repositories, and 2 seconds between issues for the same repository in simple issue mode.

Each retry is logged as a `GitHub request failed, retrying` warning with the method, URL, status, attempt and `delayMs`. The tool does not log the remaining quota; check it with `gh api rate_limit` (or `curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/rate_limit`). If runs keep failing on rate limits:

- Reduce `dailyTarget` values or `repositorySelection.maxPerExecution`
- Increase the time between scheduled runs
- Make sure no other tool spends the same token's quota

### Permission Errors

A `403 Resource not accessible by personal access token` means the token lacks a permission. Ensure it has:
- Access to every target repository
- The permissions listed in [Token permissions](#token-permissions) for the commands you run

GitHub answers a write to a private repository the token cannot see with `404 Not Found` rather than `403`. When a daily commit or issue fails that way, or with `403 Resource not accessible`, `run` adds a note to the failure naming what to check: that the repository (or, for a commit, its branch) exists, that a fine-grained token includes it, and the permission the write needs (`Contents: Read and write` for commits, `Issues: Read and write` for issues). Other errors are printed as GitHub worded them.

## Resource Usage

Typical resource usage on VPS:
- **Memory**: 30-50 MB
- **CPU**: <1% (idle), 2-5% (during execution)
- **Disk**: <100 MB including node_modules
- **Network**: Minimal (only GitHub API calls)

The logger writes one `logs/YYYY-MM-DD.log` file per UTC day and keeps every file by default. Set `LOG_RETENTION_DAYS` (a whole number, e.g. `14`) to keep only that many days, today included; older daily files are deleted once a day when the next line is logged. A value that is not a whole number (`7d`, `-3`, `1.5`) keeps every file and logs a warning naming it; `0` keeps every file without one. Other files in `logs/` (`systemd.log`, `cron.log`, `health-check.log`) are left alone, so rotate those with logrotate (see [deployment/DEPLOYMENT.md](./deployment/DEPLOYMENT.md)).

On the console, `ERROR` and `WARN` lines go to stderr and `INFO` and `DEBUG` lines to stdout, so `2>errors.log` (or pm2's `error_file`) captures only the problems; the daily log file holds every level. Redirect both (`>> file 2>&1`) to keep one combined console log.

Recommended VPS specs:
- 512 MB RAM minimum
- 1 vCPU
- 10 GB disk space

## Development

```bash
# Run tests (node --test)
npm test

# Run with debug logging
LOG_LEVEL=debug node src/cli.js run
```

### Continuous Integration

GitHub Actions (`.github/workflows/test.yml`) runs `npm test` on Node.js 22 on every pull request to `master` and on every push to `master`.
The job is named `test` so a branch ruleset can require it as a status check.
See [docs/PR_MAINTENANCE.md](./docs/PR_MAINTENANCE.md) for the one-time `master` ruleset setup.

## Project Structure

```
sure-daily-github/
├── src/
│   ├── cli.js              # CLI entry point
│   ├── core/
│   │   ├── scheduler.js    # Cron scheduling
│   │   ├── executor.js     # Main execution logic
│   │   ├── babysitter.js   # babysit command
│   │   ├── conflict-fixer.js    # fix-conflicts command
│   │   └── conflict-resolver.js # Per-hunk conflict resolution
│   ├── github/
│   │   ├── client.js       # GitHub API client
│   │   ├── commit-handler.js
│   │   └── issue-handler.js / advanced-issue-handler.js
│   ├── config/
│   │   └── loader.js       # Configuration loader and validation
│   └── utils/
│       ├── logger.js       # Logging utility
│       ├── state.js        # State management
│       ├── run-lock.js     # Shared run lock
│       ├── randomizer.js   # Range and selection randomization
│       ├── test-detector.js     # Test command detection (npm / make / composer / go / cargo / swift / maven / gradle / deno / dotnet / zig)
│       └── *-ledger.js     # babysit and fix-conflicts ledgers
├── config/
│   └── config.example.yaml
├── deployment/
│   └── sure-daily-github.service
├── docs/                   # Feature documentation
├── scripts/                # health-check.sh, verify-status.sh
├── .github/workflows/test.yml
├── .env.example
└── package.json
```

## License

MIT

## Contributing

Contributions are welcome! Please ensure:
- Code follows existing patterns
- Security best practices are maintained
- Documentation is updated
- No credentials in commits

## Support

For issues, questions, or contributions:
- Open an issue on GitHub
- Check logs in the `logs/` directory of the install (the path `start` prints), wherever the command was run from
- Review configuration with `validate` command

## Release Notes

### Latest Release: v1.5.1 (2025-12-24)

#### New Features
- **Systemd Service Management**: Automated process lifecycle management with auto-restart capability
- **Health Monitoring**: Cron-based health checks that run every 30 minutes and auto-recover from failures
- **Status Verification Tools**: Quick diagnostics scripts for monitoring service health and status
- **Comprehensive Documentation**: Professional setup and troubleshooting guide (docs/SCHEDULER_SETUP.md)

#### What This Fixes
- Scheduler process hanging without any restart mechanism
- Missing days of GitHub contributions due to service outages
- Lack of monitoring and diagnostics tools
- Difficult manual recovery procedures

#### Key Improvements
- ✅ Automatic restart on crash (10-second delay)
- ✅ Memory limit enforcement (512MB)
- ✅ Health monitoring every 30 minutes
- ✅ Boot-time service persistence
- ✅ Comprehensive logging and status tracking

For detailed release information, see [CHANGELOG.md](./CHANGELOG.md)

## Deployment

### Production Deployment with Systemd

For production environments, use the included systemd service:

```bash
# Copy the service file
sudo cp deployment/sure-daily-github.service /etc/systemd/system/

# Enable and start the service
sudo systemctl daemon-reload
sudo systemctl enable sure-daily-github
sudo systemctl start sure-daily-github

# Add health check to crontab
*/30 * * * * /opt/sure-daily-github/scripts/health-check.sh
```

### Verify Installation

```bash
# Check service status
systemctl status sure-daily-github

# Run status verification
/opt/sure-daily-github/scripts/verify-status.sh
```

### Documentation

- **Setup Guide**: See [docs/SCHEDULER_SETUP.md](./docs/SCHEDULER_SETUP.md)
- **Troubleshooting**: See [docs/SCHEDULER_SETUP.md#troubleshooting](./docs/SCHEDULER_SETUP.md#troubleshooting)
- **Scheduler**: See [docs/SCHEDULER.md](./docs/SCHEDULER.md)
- **Randomization**: See [docs/RANDOMIZATION.md](./docs/RANDOMIZATION.md)
- **State**: See [docs/STATE.md](./docs/STATE.md)
- **Babysit**: See [docs/BABYSIT.md](./docs/BABYSIT.md)
- **Conflict Fixer**: See [docs/CONFLICT_FIXER.md](./docs/CONFLICT_FIXER.md)
- **CI & Ruleset**: See [docs/PR_MAINTENANCE.md](./docs/PR_MAINTENANCE.md)
- **Version History**: See [CHANGELOG.md](./CHANGELOG.md)
