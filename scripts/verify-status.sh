#!/bin/bash

# Paths follow the install location of this script (scripts/ under the app
# root) and the same overrides the app itself honors, so a checkout outside
# /opt or a moved config or state file is still reported correctly
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# The value of $1 in the app's .env, read the way the service's dotenv reads it
# (optional `export`, quotes stripped, unquoted `#` comments and surrounding
# whitespace dropped, last line wins). Fails when the file or key is missing.
# Kept in step with the copy in health-check.sh.
dotenv_value() {
  local key="$1" file="$APP_DIR/.env" line value="" found=1
  local assign="^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=[[:space:]]*(.*)$"
  local double_quoted='^"([^"]*)"' single_quoted="^'([^']*)'"
  [ -r "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ $assign ]] || continue
    value="${BASH_REMATCH[2]}"
    if [[ "$value" =~ $double_quoted ]] || [[ "$value" =~ $single_quoted ]]; then
      value="${BASH_REMATCH[1]}"
    else
      value="${value%%#*}"
      value="${value%"${value##*[![:space:]]}"}"
    fi
    found=0
  done < "$file"
  [ "$found" -eq 0 ] && printf '%s' "$value"
  return "$found"
}

# The path the service uses for override $1 (default $2), resolved the way
# the app resolves it (src/utils/state.js, src/github/advanced-issue-handler.js):
# the environment wins, then the app's .env as dotenv loads it for the
# service, then the default. Surrounding whitespace is ignored, a blank value
# keeps the default, and a relative path is anchored to the app directory, the
# service's working directory, not wherever this script is run from.
app_path() {
  local key="$1" default="$2" value
  if [ -n "${!key+set}" ]; then
    value="${!key}"
  else
    value="$(dotenv_value "$key")"
  fi
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  value="${value:-$default}"
  case "$value" in
    /*) printf '%s' "$value" ;;
    *) printf '%s' "$APP_DIR/${value#./}" ;;
  esac
}

CONFIG_FILE="$(app_path CONFIG_PATH config/config.yaml)"
# Commit and simple issue mode count in state.json; advanced issue mode
# (range targets or intervalMinutes) keeps its own issue-state.json
COUNTER_STATE_FILE="$(app_path SDG_STATE_FILE data/state.json)"
ISSUE_STATE_FILE="$(app_path SDG_ISSUE_STATE_FILE data/issue-state.json)"

# Sets HEARTBEAT_FILE from $1 the way heartbeatFilePath() in
# src/utils/heartbeat.js does: an absolute value is used exactly as given;
# otherwise surrounding whitespace is dropped, a blank value keeps the default
# and a relative path is anchored to the install directory, so a run from
# another working directory still finds the service's heartbeat.
# Kept in step with the same function in health-check.sh.
set_heartbeat_file() {
  local value="$1" text
  case "$value" in /*) HEARTBEAT_FILE="$value"; return ;; esac
  text="${value#"${value%%[![:space:]]*}"}"
  text="${text%"${text##*[![:space:]]}"}"
  case "$text" in
    "") HEARTBEAT_FILE="$APP_DIR/data/scheduler-heartbeat.json" ;;
    /*) HEARTBEAT_FILE="$text" ;;
    *) HEARTBEAT_FILE="$APP_DIR/$text" ;;
  esac
}

# The heartbeat path is read the same way, except that an absolute value is
# used exactly as given, as the scheduler uses it
if [ -z "${SDG_HEARTBEAT_FILE+set}" ]; then
  SDG_HEARTBEAT_FILE="$(dotenv_value SDG_HEARTBEAT_FILE)"
fi
set_heartbeat_file "${SDG_HEARTBEAT_FILE:-}"
LOG_DIR="$APP_DIR/logs"
# Touched by health-check.sh on every hang restart (same path as there)
HANG_RESTART_MARKER="$LOG_DIR/health-check-hang-restart"

# The hang check limit, read as health-check.sh reads it: the environment
# wins, then the app's .env; surrounding whitespace is ignored and a limit
# longer than 999999999 minutes is capped there. Empty when it is unset, blank
# or 0 (the check is off); "invalid" when health-check.sh would ignore it.
hang_check_limit() {
  local value
  if [ -n "${HEARTBEAT_MAX_AGE_MINUTES+set}" ]; then
    value="$HEARTBEAT_MAX_AGE_MINUTES"
  else
    value="$(dotenv_value HEARTBEAT_MAX_AGE_MINUTES)"
  fi
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  [ -z "$value" ] && return
  if ! [[ "$value" =~ ^[0-9]+$ ]]; then
    printf 'invalid'
    return
  fi
  local digits="${value#"${value%%[!0]*}"}"
  if [ "${#digits}" -gt 9 ]; then
    printf '999999999'
  elif [ -n "$digits" ]; then
    printf '%s' "$(( 10#$digits ))"
  fi
}

echo "=========================================="
echo "  Sure Daily GitHub - Status Check"
echo "=========================================="
echo ""

# Check systemd service status
echo "1️⃣  Service Status:"
systemctl is-active sure-daily-github && echo "   ✅ Service is RUNNING" || echo "   ❌ Service is STOPPED"
echo "   PID: $(systemctl show -p MainPID --value sure-daily-github)"
echo ""

# Check process
echo "2️⃣  Process Check:"
if pgrep -f "node.*cli.js start" > /dev/null; then
  echo "   ✅ Node process found"
  ps aux | grep "node.*cli.js start" | grep -v grep | awk '{print "   PID:", $2, "| Memory:", $6"K", "| CPU:", $3"%"}'
else
  echo "   ❌ Node process NOT found"
fi
echo ""

# Check recent logs. Only the app's daily YYYY-MM-DD.log files count:
# health-check.log is rewritten every health check and would always be newest.
echo "3️⃣  Recent Activity:"
LATEST_LOG=$(ls -t "$LOG_DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].log 2>/dev/null | head -1)
if [ -n "$LATEST_LOG" ]; then
  echo "   Latest log: $(basename "$LATEST_LOG")"
  echo "   Last 3 entries:"
  tail -3 "$LATEST_LOG" | sed 's/^/   /'
else
  echo "   ❌ No logs found in $LOG_DIR"
fi
echo ""

# Prints the first `key:` line inside the top-level `block:` section of a YAML
# file, without its indentation. Anchored so commented-out keys are skipped.
yaml_block_key() {
  awk -v block="$2" -v key="$3" '
    /^[^[:space:]#]/ { in_block = ($0 ~ "^" block ":") }
    in_block && $0 ~ "^[[:space:]]+" key ":" { sub(/^[[:space:]]*/, ""); print; exit }
  ' "$1"
}

# Check configuration. The cron fires in schedule.timezone, falling back to
# general.timezone and then UTC (as the scheduler does), so the first
# timezone: in the file (usually general's) is not necessarily the cron's.
echo "4️⃣  Configuration:"
if [ -f "$CONFIG_FILE" ]; then
  CRON_LINE=$(yaml_block_key "$CONFIG_FILE" schedule cron)
  TZ_LINE=$(yaml_block_key "$CONFIG_FILE" schedule timezone)
  [ -z "$TZ_LINE" ] && TZ_LINE=$(yaml_block_key "$CONFIG_FILE" general timezone)
  echo "   Cron Schedule:    ${CRON_LINE:-not set}"
  echo "   Timezone:    ${TZ_LINE:-not set (UTC)}"
else
  echo "   ❌ Config file not found: $CONFIG_FILE"
fi
echo ""

# Check current state
# Only the file of the configured mode exists, so a missing one is not an
# error unless neither does
echo "5️⃣  Current State:"
if [ -f "$COUNTER_STATE_FILE" ]; then
  # lastCommitDate is a YYYY-MM-DD day, so the newest sorts last
  LAST_COMMIT=$(sed -n 's/.*"lastCommitDate"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$COUNTER_STATE_FILE" | sort | tail -1)
  echo "   Counter state: $COUNTER_STATE_FILE"
  echo "   Last commit: ${LAST_COMMIT:-none recorded}"
fi
if [ -f "$ISSUE_STATE_FILE" ]; then
  # A fresh state stores null until the first daily reset, so only a string
  # value is a reset time; the first match is the top-level one
  LAST_RESET=$(sed -n 's/.*"lastDailyReset"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ISSUE_STATE_FILE" | head -1)
  echo "   Issue state: $ISSUE_STATE_FILE"
  echo "   Last reset: ${LAST_RESET:-never}"
fi
if [ ! -f "$COUNTER_STATE_FILE" ] && [ ! -f "$ISSUE_STATE_FILE" ]; then
  echo "   ❌ State file not found: $COUNTER_STATE_FILE or $ISSUE_STATE_FILE"
fi
echo ""

# Check the scheduler heartbeat. The service can stay "active" while its cron
# ticks stop firing; the heartbeat's age (the same file mtime health-check.sh
# reads) shows whether the scheduler is still ticking.
echo "6️⃣  Scheduler Heartbeat:"
if [ -f "$HEARTBEAT_FILE" ]; then
  LAST_TICK=$(sed -n 's/.*"lastTickAt"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$HEARTBEAT_FILE")
  HEARTBEAT_MTIME=$(stat -c %Y "$HEARTBEAT_FILE")
  AGE_SECONDS=$(( $(date +%s) - HEARTBEAT_MTIME ))
  # A heartbeat dated in the future (the clock was stepped back after it was
  # written) is as far from now as one that old; health-check.sh measures it
  # as that distance, so the hang check below does too
  HEARTBEAT_AGE_WORD="older"
  if [ "$AGE_SECONDS" -lt 0 ]; then
    AGE_SECONDS=$(( -AGE_SECONDS ))
    HEARTBEAT_AGE_WORD="further in the future"
    echo "   Last tick: ${LAST_TICK:-unknown} ($(( AGE_SECONDS / 60 )) minutes in the future; the clock was set back after it was written)"
  else
    echo "   Last tick: ${LAST_TICK:-unknown} ($(( AGE_SECONDS / 60 )) minutes ago)"
  fi
else
  echo "   ❌ No scheduler heartbeat at $HEARTBEAT_FILE (the scheduler writes it on start and on every tick)"
fi
# Whether the health check would act on that age. The limit is often set only on the
# health check's crontab line, which this script cannot see, so nothing is
# printed when it is not found here.
HANG_LIMIT="$(hang_check_limit)"
if [ "$HANG_LIMIT" = "invalid" ]; then
  echo "   ⚠️  HEARTBEAT_MAX_AGE_MINUTES is not whole minutes; the health check ignores it and skips the hang check"
elif [ -n "$HANG_LIMIT" ]; then
  echo "   Hang check: restart after ${HANG_LIMIT} minutes without a tick"
  if [ -f "$HEARTBEAT_FILE" ] && [ "$AGE_SECONDS" -gt $(( HANG_LIMIT * 60 )) ]; then
    # The marker holds the heartbeat's mtime at the restart, as health-check.sh
    # writes it, so a future-dated heartbeat left unchanged is caught as well
    if [ -f "$HANG_RESTART_MARKER" ] && { ! [ "$HEARTBEAT_FILE" -nt "$HANG_RESTART_MARKER" ] \
        || [ "$(cat "$HANG_RESTART_MARKER" 2>/dev/null)" = "$HEARTBEAT_MTIME" ]; }; then
      echo "   ❌ Heartbeat not refreshed since the hang restart at $(date -d "@$(stat -c %Y "$HANG_RESTART_MARKER")" '+%Y-%m-%d %H:%M:%S'); the health check will not restart again (see $LOG_DIR/health-check.log)"
    else
      echo "   ⚠️  Heartbeat is $HEARTBEAT_AGE_WORD than the limit; the next health check restarts the service"
    fi
  fi
fi
echo ""

echo "=========================================="
