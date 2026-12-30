# Sure Daily GitHub - Scheduler Setup & Monitoring

## Current Setup Overview

The automated issue submission system is now configured with multiple layers of reliability:

### 1. Systemd Service
- **Service Name**: `sure-daily-github`
- **Status**: Running as systemd service
- **Location**: `/etc/systemd/system/sure-daily-github.service`
- **Features**:
  - Automatic restart on failure (restarts after 10 seconds)
  - Memory limit: 512MB
  - Runs as root user
  - Logs to: `/opt/sure-daily-github/logs/systemd.log`

### 2. Cron Scheduling (Internal)
- **Cron Expression**: `*/30 * * * *` (every 30 minutes)
- **Timezone**: Asia/Manila
- **Config File**: `/opt/sure-daily-github/config/config.yaml`
- **Runs**: Issue creation check every 30 minutes

### 3. Health Check Monitoring
- **Script**: `/opt/sure-daily-github/scripts/health-check.sh`
- **Frequency**: Every 30 minutes via crontab
- **Function**: 
  - Verifies systemd service is running
  - Auto-restarts service if stopped
  - With `HEARTBEAT_MAX_AGE_MINUTES` set, restarts a running service whose scheduler stopped ticking (see [Hung scheduler detection](#hung-scheduler-detection))
  - Logs status to: `/opt/sure-daily-github/logs/health-check.log`

#### Hung scheduler detection
A scheduler process can stay `active` to systemd while its cron ticks no longer fire (the December 2025 outage, see [issues/scheduler-hung-no-daily-reset.md](issues/scheduler-hung-no-daily-reset.md)). The scheduler rewrites `data/scheduler-heartbeat.json` (`lastTickAt`, `pid`) when it starts and on every tick, including ticks skipped because the previous execution is still running (within `SDG_MAX_EXECUTION_MINUTES`, below). When `HEARTBEAT_MAX_AGE_MINUTES` is set, the health check restarts the service if that file is older than the limit. Pick a limit above the cron interval, e.g. `90` for `*/30 * * * *`. The check is off by default and does nothing until the scheduler has written its first heartbeat.

A skipped tick only proves the timer fires, not that the scheduler is doing its work: an execution that never finishes keeps every later tick skipped (and so no daily reset or submission happens). To catch that too, set `SDG_MAX_EXECUTION_MINUTES` in the service's environment. Once an execution has been in flight longer than that, skipped ticks stop refreshing the heartbeat, it goes stale, and the health check restarts the service. Pick a value well above your longest legitimate run, including issue pacing delays. With `babysit.enabled: true`, the babysit scan that follows each execution counts toward this time as well: a scan may handle `maxPrsPerRun` pull requests, each with two engine calls and two test gate steps (dependency install and tests) that can each run to `engineTimeoutMinutes` or `testTimeoutMinutes`, so its timeouts add up to `maxPrsPerRun × 2 × (engineTimeoutMinutes + testTimeoutMinutes)` minutes (450 with the defaults), plus git fetch and push. The scheduler warns on start when the limit is below that sum, since the health check could then restart the service in the middle of a healthy scan. Without it, a hung execution is not detected. The value is whole minutes (surrounding whitespace is ignored); the scheduler logs the active limit on start and warns when the variable is set to anything else (`1h`, `-5`, `2.5`), since such a value leaves the check off.

The restarted scheduler writes a fresh heartbeat on start, so a heartbeat that is still older than the last hang restart means the service cannot write it (permissions, another user, or a different `SDG_HEARTBEAT_FILE` than the health check's). The health check then logs the file and directory owners and does not restart again until the heartbeat is refreshed, instead of restarting on every run. It records hang restarts in `logs/health-check-hang-restart`.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HEARTBEAT_MAX_AGE_MINUTES` | `0` (off) | Heartbeat age, in whole minutes, after which a running service is restarted. When it is not in the health check's environment, the script reads it from the app's `.env`, as it does `SDG_HEARTBEAT_FILE`. Surrounding whitespace is ignored; any other non-numeric value is logged and turns the check off. A larger value than `999999999` (about 1900 years) is capped there, so it cannot wrap around in the script's 64-bit arithmetic |
| `SDG_MAX_EXECUTION_MINUTES` | unset (off) | Set on the service: minutes an execution (and, with `babysit.enabled`, its babysit scan) may stay in flight before skipped ticks stop refreshing the heartbeat |
| `SDG_HEARTBEAT_FILE` | `data/scheduler-heartbeat.json` | Heartbeat location; set the same value for the service and the health check. When it is not in the health check's environment, the script reads it from the app's `.env` as the service does, and a relative path is resolved against the app (install) directory, not the working directory (the service resolves it against the same directory, whatever its working directory). An absolute path is used exactly as given; a relative one has surrounding whitespace dropped, and a blank value keeps the default |
| `SDG_APP_DIR` | the script's parent directory | Install directory holding `logs/` and `data/` |

### 4. Daily Reset
- **Automatic**: Yes, the scheduler handles daily resets at midnight (Asia/Manila timezone)
- **Reset Logic**: 
  - Days follow `general.timezone` (Asia/Manila here), not `schedule.timezone`
  - Commit and simple issue mode count each action in the day it is dated, so a new day starts with a zero count on its own
  - Advanced issue mode (range targets or `intervalMinutes`) clears its daily counts and targets on the first run after midnight, and keeps a pending `intervalMinutes` wait
  - Each repository works toward its own `dailyTarget` (or `general.dailyTarget`, default `1`); see [STATE.md](STATE.md)

## How to Check Status

### Quick Status Check
```bash
/opt/sure-daily-github/scripts/verify-status.sh
```

The script reads the install it lives in (the directory above `scripts/`), so it works from any checkout. It shows the newest daily `logs/YYYY-MM-DD.log` (not `health-check.log`) and honors `CONFIG_PATH`, `SDG_STATE_FILE`, `SDG_ISSUE_STATE_FILE` and `SDG_HEARTBEAT_FILE` when the config, state, issue state or heartbeat file has been moved. Like the health check, it reads each of them from the app's `.env` when it is not set in the environment (as the service's dotenv does). Surrounding whitespace is ignored, and a relative path is resolved against the app directory, as the app resolves it (see [STATE.md](STATE.md)), so the script reports the same files whichever directory it is run from. It also shows the scheduler heartbeat's last tick and its age in minutes, so a service that is `active` but no longer ticking (see [Hung scheduler detection](#hung-scheduler-detection)) is visible without waiting for the health check. When `HEARTBEAT_MAX_AGE_MINUTES` is in its environment or the app's `.env`, read the way the health check reads it, the script also prints that limit, warns when the heartbeat is older than it (the next health check restarts the service), and says when the heartbeat has not been refreshed since the last hang restart (the health check then does not restart again). A value the health check would ignore is flagged. A limit set only on the health check's crontab line is not visible to the script, so nothing is printed for it then.

### Manual Service Commands
```bash
# Check service status
systemctl status sure-daily-github

# Restart service
systemctl restart sure-daily-github

# Stop service
systemctl stop sure-daily-github

# Start service
systemctl start sure-daily-github

# View live logs
journalctl -u sure-daily-github -f
```

### Check Logs
```bash
# View scheduler logs
tail -f /opt/sure-daily-github/logs/systemd.log

# View today's application log (daily files are named by the UTC date)
tail -f /opt/sure-daily-github/logs/$(date -u +%F).log

# View health check logs
tail -f /opt/sure-daily-github/logs/health-check.log
```

## What to Expect

### Daily Behavior
1. **Start**: Starting the service only schedules the cron and writes a heartbeat; nothing is created on start. The first execution runs at the first cron tick after start (up to 30 minutes later with `*/30 * * * *`). Use `npm run run` to execute once right away.
2. **Every Cron Tick**: Each enabled repository that is below today's target (and, in advanced issue mode, past its `intervalMinutes` wait) gets an issue or commit; the others are logged as skipped. `repositorySelection` (`maxPerExecution`, strategy) can leave some ready repositories for a later tick. A tick that arrives while the previous execution is still running is skipped.
3. **Daily Target**: Every enabled repository works toward its own `dailyTarget`, falling back to `general.dailyTarget` (default `1`); a repository without one is not skipped. In simple issue mode an enabled `randomization` range replaces it as the daily cap. A range target is rolled once per repository per day.
4. **New Day**: At midnight in `general.timezone` the daily counts start over (see [Daily Reset](#4-daily-reset)).

### Log Entry Examples
```
[2025-12-24T04:24:15.300Z] [INFO] Configuration loaded successfully {"repos":3,"schedule":true}
[2025-12-24T04:24:17.766Z] [INFO] Scheduler started {"cron":"*/30 * * * *","timezone":"Asia/Manila","maxExecutionMinutes":"off"}
[2025-12-24T04:30:01.500Z] [INFO] Scheduled task triggered
[2025-12-24T04:30:02.250Z] [INFO] Issue created {"repo":"yourusername/your-repo","number":490,"title":"Automated Issue - ..."}
[2025-12-24T04:30:02.300Z] [INFO] Execution completed {"total":3,"successful":1,"previewed":0,"skipped":2,"failed":0}
```

## Troubleshooting

### Service is not running
```bash
# Check status
systemctl status sure-daily-github

# Start it
systemctl start sure-daily-github

# Check logs for errors
journalctl -u sure-daily-github -n 50
```

### No issues being created
1. Check daily target configuration in `config.yaml`
2. Verify GitHub token in `.env` is valid
3. Check logs for authentication errors
4. Run manual execution: `npm run run`

### Service keeps restarting
- Check systemd error log: `/opt/sure-daily-github/logs/systemd-error.log`
- Check for memory issues: `systemctl status sure-daily-github`
- Verify Node.js is installed: `node --version`

### Memory usage is high
- The service has a 512MB limit set
- If memory usage exceeds this, it will be killed by systemd
- Check for memory leaks in logs
- Consider reducing the daily target or increasing memory limit

## Important Files

- **Main Scheduler**: `/opt/sure-daily-github/src/cli.js`
- **Configuration**: `/opt/sure-daily-github/config/config.yaml`
- **State Files**: `/opt/sure-daily-github/data/state.json` (commit and simple issue mode counters) and `/opt/sure-daily-github/data/issue-state.json` (advanced issue mode); `verify-status.sh` reports whichever exists
- **Systemd Service**: `/etc/systemd/system/sure-daily-github.service`
- **Health Check Script**: `/opt/sure-daily-github/scripts/health-check.sh`
- **Status Script**: `/opt/sure-daily-github/scripts/verify-status.sh`

## Cron Jobs

### Current Cron Jobs
```bash
# Health check every 30 minutes: restarts a stopped service, and a hung
# scheduler whose heartbeat is older than 90 minutes
*/30 * * * * HEARTBEAT_MAX_AGE_MINUTES=90 /opt/sure-daily-github/scripts/health-check.sh
```

Keep a single health check entry. One run already restarts a stopped service before it looks at the heartbeat, so a second entry on the same schedule adds nothing: both runs fire in the same minute, log every check twice, and both restart a stopped service at once. Leave out `HEARTBEAT_MAX_AGE_MINUTES=90` to turn off only the hang check.

To view/edit: `crontab -e`

## Recovery Steps

### Full Service Reset
```bash
# Stop service
systemctl stop sure-daily-github

# Reset state
cat > /opt/sure-daily-github/data/issue-state.json << 'RESET'
{
  "lastDailyReset": null,
  "repositories": {}
}
RESET

# Start service
systemctl start sure-daily-github
```

### Manual Issue Creation
```bash
# Run manually (for testing)
cd /opt/sure-daily-github && npm run run

# View status
npm run status
```

## Next Steps

- Monitor `/opt/sure-daily-github/logs/` directory for any issues
- Check the status script output daily
- GitHub contributions should appear automatically by 11:59 PM each day (Manila time)
