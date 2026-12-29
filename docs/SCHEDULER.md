# Scheduler Configuration Guide

The Sure Daily GitHub tool supports flexible scheduling using cron expressions with timezone support.

## Quick Start

Enable the scheduler in your `config/config.yaml`:

```yaml
schedule:
  enabled: true
  cron: "*/3 * * * *"    # Your desired interval
  timezone: "Asia/Manila" # Your timezone
```

`cron` takes the standard 5 fields (minute, hour, day of month, month, day of week). A 6-field expression is also accepted, with a leading seconds field, but that field must be a single number (e.g. `30 */15 * * * *`): every execution makes GitHub API calls, so `validate` and `start` reject a seconds field such as `*` or `*/10` that would run several times a minute. More than 6 fields is rejected too, since the scheduler would silently ignore the extra fields (a trailing year included).

Ranges must run forwards. The scheduler (node-cron 3) swaps a backwards range instead of wrapping it around, so an overnight hour range `22-2` would run every hour from 02:00 to 22:00; `validate` and `start` reject it and suggest the split form (`22-23,0-2`). In the day-of-week field, write Sunday as `0` (a lone `7` also works): a range ending in `7` or `sun` is rejected, because `1-7` or `mon-sun` would run on Sunday and Monday only. Use `1-6,0` or `*` for every day.

## Common Interval Patterns

### Minutes

| Cron Expression | Description | Use Case |
|-----------------|-------------|----------|
| `*/3 * * * *` | Every 3 minutes | Testing, high-frequency updates |
| `*/5 * * * *` | Every 5 minutes | Development testing |
| `*/15 * * * *` | Every 15 minutes | Frequent updates |
| `*/30 * * * *` | Every 30 minutes | Regular updates |

### Hours

| Cron Expression | Description | Use Case |
|-----------------|-------------|----------|
| `0 * * * *` | Every hour (on the hour) | Hourly updates |
| `0 */2 * * *` | Every 2 hours | Regular activity |
| `0 */6 * * *` | Every 6 hours (the example config's value) | Balanced frequency |
| `0 */12 * * *` | Every 12 hours | Twice daily |

### Daily

| Cron Expression | Description | Use Case |
|-----------------|-------------|----------|
| `0 9 * * *` | Daily at 9 AM | Morning updates |
| `0 17 * * *` | Daily at 5 PM | Evening updates |
| `0 9,17 * * *` | Twice daily (9 AM & 5 PM) | Morning and evening |
| `0 0 * * *` | Daily at midnight | End of day updates |

### Weekly

| Cron Expression | Description | Use Case |
|-----------------|-------------|----------|
| `0 9 * * 1-5` | Weekdays at 9 AM | Business hours only |
| `0 9 * * 1` | Every Monday at 9 AM | Weekly updates |
| `0 9 * * 6,0` | Weekends at 9 AM | Weekend activity |

## Timezone Configuration

### Supported Timezones

The scheduler supports all IANA timezone names:

```yaml
schedule:
  timezone: "Asia/Manila"        # Philippines
  # timezone: "America/New_York" # US Eastern
  # timezone: "Europe/London"    # UK
  # timezone: "Asia/Tokyo"       # Japan
  # timezone: "UTC"              # Universal Time
```

### Common Timezones

- **Asia**: `Asia/Manila`, `Asia/Tokyo`, `Asia/Singapore`, `Asia/Shanghai`
- **Americas**: `America/New_York`, `America/Los_Angeles`, `America/Chicago`
- **Europe**: `Europe/London`, `Europe/Paris`, `Europe/Berlin`
- **Pacific**: `Pacific/Auckland`, `Australia/Sydney`

## Configuration Examples

### Example 1: Every 3 Minutes (Testing)

```yaml
general:
  dailyTarget: 5

schedule:
  enabled: true
  cron: "*/3 * * * *"
  timezone: "Asia/Manila"
```

### Example 2: Every 6 Hours (Production)

```yaml
general:
  dailyTarget: 4

schedule:
  enabled: true
  cron: "0 */6 * * *"  # 12 AM, 6 AM, 12 PM, 6 PM
  timezone: "Asia/Manila"
```

### Example 3: Weekdays Only (9 AM & 5 PM)

```yaml
general:
  dailyTarget: 2

schedule:
  enabled: true
  cron: "0 9,17 * * 1-5"  # Mon-Fri at 9 AM and 5 PM
  timezone: "Asia/Manila"
```

### Example 4: Once Daily (Morning)

```yaml
general:
  dailyTarget: 1

schedule:
  enabled: true
  cron: "0 9 * * *"  # 9 AM daily
  timezone: "Asia/Manila"
```

## Cron Syntax Reference

```
 ┌────────────── minute (0 - 59)
 │ ┌──────────── hour (0 - 23)
 │ │ ┌────────── day of month (1 - 31)
 │ │ │ ┌──────── month (1 - 12)
 │ │ │ │ ┌────── day of week (0 - 6) (Sunday = 0)
 │ │ │ │ │
 * * * * *
```

### Special Characters

- `*` - Any value (every minute, hour, etc.)
- `*/n` - Every n units (*/5 = every 5 minutes)
- `n,m` - Specific values (9,17 = 9 AM and 5 PM)
- `n-m` - Range of values (1-5 = Monday to Friday)

## Running the Scheduler

### Start Scheduler

```bash
# Start in foreground (see output)
node src/cli.js start

# Or with PM2 (background)
pm2 start src/cli.js --name "sure-daily-github" -- start

# Or with systemd (production)
sudo systemctl start sure-daily-github
```

### Stop Scheduler

```bash
# If running in foreground
Ctrl+C

# If using PM2
pm2 stop sure-daily-github

# If using systemd
sudo systemctl stop sure-daily-github
```

Ctrl+C (SIGINT) and a service stop (SIGTERM) both stop the scheduler and exit. If a scheduled execution is in progress, the process first waits for it to finish (skipping the babysit scan that would follow), so an issue or commit it has just created is still recorded in the state file and not repeated on the next run; a second signal exits at once. With systemd, a run that outlasts `TimeoutStopSec` is killed anyway; the shipped `deployment/sure-daily-github.service` sets it to 300 seconds, since one GitHub request alone may take about 3.5 minutes with the default request timeout and retries (systemd's own default is 90 seconds). A health-check restart of a hung execution therefore takes up to that long before the old process is killed. If a scheduled babysit scan is in progress, the scan handles the signal instead: it kills its engine and test processes, records the interruption, removes its temp clones, and then exits (code 130 for SIGINT, 143 for SIGTERM).

### Monitor Scheduler

```bash
# View logs in real-time
tail -f logs/*.log

# With PM2
pm2 logs sure-daily-github

# With systemd
sudo journalctl -u sure-daily-github -f
```

## Testing the Scheduler

### 1. Quick Test (3 Minutes)

```yaml
schedule:
  enabled: true
  cron: "*/3 * * * *"
  timezone: "Asia/Manila"
```

```bash
# Start and watch
node src/cli.js start

# In another terminal, monitor
tail -f logs/*.log
```

### 2. Dry Run Test

```yaml
general:
  dryRun: true  # No actual commits/issues

schedule:
  enabled: true
  cron: "*/3 * * * *"
```

### 3. Check Status

```bash
node src/cli.js status
```

## Troubleshooting

### Scheduler Not Running

1. **Check configuration:**
   ```bash
   node src/cli.js validate
   ```

2. **Verify cron expression:**
   - Visit https://crontab.guru to validate your cron
   - Ensure timezone is correct

3. **Check logs:**
   ```bash
   tail -20 logs/*.log
   ```

### No Issues/Commits Created

1. **Check daily target:**
   - Ensure `dailyTarget` is not already met
   - View today's target and count for every repository:
     ```bash
     node src/cli.js status
     ```
     It reads whichever state file the current mode uses and needs no `GITHUB_TOKEN`. Commit mode and simple issue mode count in `data/state.json`; issue mode with a `dailyTarget` range or `intervalMinutes` (the advanced issue handler) counts in `data/issue-state.json`, and its table also shows when the next issue is due. `SDG_STATE_FILE` and `SDG_ISSUE_STATE_FILE` move these files (see [STATE.md](STATE.md#overriding-state-path)).

2. **Verify repository config:**
   - Each repo can have its own `dailyTarget`
   - Check if repo is `enabled: true`

3. **Test manually:**
   ```bash
   node src/cli.js run --dry-run
   ```

### Timezone Issues

1. **Check the configured timezones:**
   ```bash
   node src/cli.js validate
   ```
   `general.timezone` and `schedule.timezone` are checked against the timezone data built into Node.js, not the system's `/usr/share/zoneinfo`, so a name that exists there can still be rejected (for example `posix/Asia/Manila`, `right/UTC` or `localtime`). An unknown name is reported as `general.timezone is not a valid IANA timezone: <name>` (or `schedule.timezone ...`).

2. **Test a timezone name with Node.js:**
   ```bash
   node -e 'console.log(new Date().toLocaleString("en-US", { timeZone: "Asia/Manila" }))'
   ```
   This prints the current time in that timezone, or throws `RangeError: Invalid time zone specified` for a name the scheduler would reject. `TZ=Asia/Manila date` only tests the system's timezone files.

3. **Verify in logs:**
   - Scheduler logs show timezone on startup
   - Check: `[INFO] Scheduler started {"cron":"*/3 * * * *","timezone":"Asia/Manila","maxExecutionMinutes":"off"}`

## Best Practices

### VPS Deployment

1. **Production Intervals:**
   - Use `0 */6 * * *` or longer for production
   - Avoid intervals < 1 hour on VPS

2. **Resource Management:**
   - Longer intervals = fewer runs, each of which authenticates once (see [Rate Limits](#rate-limits))
   - Reduces VPS load

3. **Monitoring:**
   - Set up log rotation
   - Monitor disk space
   - Check state file periodically

### Development

1. **Testing:**
   - Use `*/3 * * * *` for quick testing
   - Enable `dryRun: true` first
   - Increase `dailyTarget` for multiple runs

2. **Debugging:**
   - Run in foreground to see output
   - Use `LOG_LEVEL=debug` for detailed logs
   - Check state file after each run

## Rate Limits

### GitHub API Usage per Execution

Progress is counted in the local state files, so a repository that has met its daily target (or, in advanced issue mode, is still waiting for its interval) costs no request at all. What an execution sends:

- **1 request per execution** to authenticate the token (`GET /user`), even when every target is already met
- **2 requests per commit** in commit mode: one to look up the file, one to write it
- **1 request per issue** in issue mode
- Retries: a failed request is retried up to `GITHUB_REQUEST_RETRIES` times (default `2`); see [Rate Limit Issues](../README.md#rate-limit-issues)

The daily request total is therefore about the number of scheduled runs plus the sum of each repository's daily target (doubled in commit mode), whatever the interval. For example, 50 repositories with a `dailyTarget` of 5 in commit mode on a `*/15` schedule send about 96 + 500 = 596 requests a day, far below the 5,000 requests an hour an authenticated token gets.

The opt-in babysit scan (`babysit.enabled`) runs after each execution and makes its own requests; see [BABYSIT.md](./BABYSIT.md).

### Recommendations

- The interval mostly decides when in the day the targets are met, not how many requests are made: commit mode makes one commit per repository per run and simple issue mode can create several issues for a repository in one run, up to its daily cap (advanced issue mode spaces them by `intervalMinutes`), and once a target is met, later runs that day only authenticate
- Every commit and issue is a content-creating request, which GitHub also limits separately (secondary rate limits, at most about 80 a minute and 500 an hour). The handlers pause 1 second between repositories and 2 seconds between issues for the same repository, so this only matters when hundreds of commits or issues are due at once: lower `dailyTarget` or set `repositorySelection.maxPerExecution` to spread them over more runs

## Examples in Production

### Small Project (1-2 repos)

```yaml
schedule:
  enabled: true
  cron: "0 */6 * * *"    # Every 6 hours
  timezone: "Asia/Manila"
```

### Medium Project (5-10 repos)

```yaml
schedule:
  enabled: true
  cron: "0 9,17 * * 1-5" # Weekdays, twice daily
  timezone: "Asia/Manila"
```

### Large Project (20+ repos)

```yaml
schedule:
  enabled: true
  cron: "0 9 * * *"      # Once daily at 9 AM
  timezone: "Asia/Manila"
```

## See Also

- [Deployment Guide](../deployment/DEPLOYMENT.md)
- [Configuration Reference](../README.md#configuration-reference)
- [Cron Expression Tester](https://crontab.guru)
