#!/bin/bash

# Health check script for sure-daily-github scheduler
#
# Restarts the service when it is stopped. With HEARTBEAT_MAX_AGE_MINUTES set,
# it also restarts a service that is running but whose cron ticks stopped
# firing: the scheduler rewrites data/scheduler-heartbeat.json on start and on
# every tick, so a file older than that limit means a hung process. Set the
# limit above the cron interval (e.g. 90 for a */30 schedule).
SERVICE_NAME="sure-daily-github"
APP_DIR="${SDG_APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
LOG_FILE="$APP_DIR/logs/health-check.log"

# The value of $1 in the app's .env, read the way the service's dotenv reads it
# (optional `export`, quotes stripped, unquoted `#` comments and surrounding
# whitespace dropped, last line wins). Fails when the file or key is missing.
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

# The service loads .env through dotenv, but cron runs this script without it:
# a heartbeat moved only in .env would never be found here, and the hang check
# would be skipped forever. A variable set in the environment still wins, as it
# does for dotenv. A relative path is resolved against the app directory, the
# service's working directory.
if [ -z "${SDG_HEARTBEAT_FILE+set}" ]; then
  SDG_HEARTBEAT_FILE="$(dotenv_value SDG_HEARTBEAT_FILE)"
fi
# Sets HEARTBEAT_FILE from $1 the way heartbeatFilePath() in
# src/utils/heartbeat.js does: an absolute value is used exactly as given;
# otherwise surrounding whitespace is dropped, a blank value keeps the default
# and a relative path is anchored to the install directory, so a run from
# cron's working directory still finds the service's heartbeat.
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
set_heartbeat_file "${SDG_HEARTBEAT_FILE:-}"
# The hang check limit is read the same way: set only in .env, it would
# otherwise leave the check silently off when cron runs this script
if [ -z "${HEARTBEAT_MAX_AGE_MINUTES+set}" ]; then
  HEARTBEAT_MAX_AGE_MINUTES="$(dotenv_value HEARTBEAT_MAX_AGE_MINUTES)"
fi
HEARTBEAT_MAX_AGE_MINUTES="${HEARTBEAT_MAX_AGE_MINUTES:-0}"
# Rewritten on every hang restart with the heartbeat's mtime at that moment; a
# heartbeat not newer than it, or still at that mtime, means the restarted
# scheduler never wrote one, so another restart would not help
HANG_RESTART_MARKER="$APP_DIR/logs/health-check-hang-restart"

mkdir -p "$(dirname "$LOG_FILE")"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

restart_service() {
  # A failed restart can leave the old (hung) process active. Its active state
  # does not prove that the restart succeeded.
  if ! systemctl restart "$SERVICE_NAME"; then
    log "❌ Failed to restart service"
    exit 1
  fi
  sleep 2

  if systemctl is-active --quiet "$SERVICE_NAME"; then
    log "✅ Service restarted successfully"
  else
    log "❌ Failed to restart service"
    exit 1
  fi
}

# Surrounding whitespace (a quoted crontab or env-file value such as " 90") is
# ignored, as the scheduler does for SDG_MAX_EXECUTION_MINUTES; rejecting it
# would silently turn the hang check off
HEARTBEAT_MAX_AGE_MINUTES="${HEARTBEAT_MAX_AGE_MINUTES#"${HEARTBEAT_MAX_AGE_MINUTES%%[![:space:]]*}"}"
HEARTBEAT_MAX_AGE_MINUTES="${HEARTBEAT_MAX_AGE_MINUTES%"${HEARTBEAT_MAX_AGE_MINUTES##*[![:space:]]}"}"
[ -z "$HEARTBEAT_MAX_AGE_MINUTES" ] && HEARTBEAT_MAX_AGE_MINUTES=0
if ! [[ "$HEARTBEAT_MAX_AGE_MINUTES" =~ ^[0-9]+$ ]]; then
  log "⚠️  Ignoring HEARTBEAT_MAX_AGE_MINUTES=$HEARTBEAT_MAX_AGE_MINUTES (expected whole minutes)"
  HEARTBEAT_MAX_AGE_MINUTES=0
fi
# Bash arithmetic is 64-bit and wraps silently: 18446744073709551617 reads as
# 1 and 153722867280912931 times 60 goes negative, so a huge limit meant as
# "practically never" would restart a healthy service on every run. Any limit
# past 999999999 minutes (about 1900 years) is capped there; no heartbeat gets
# that old, so the effect is the same. Leading zeros do not count as digits.
HEARTBEAT_MAX_AGE_DIGITS="${HEARTBEAT_MAX_AGE_MINUTES#"${HEARTBEAT_MAX_AGE_MINUTES%%[!0]*}"}"
if [ "${#HEARTBEAT_MAX_AGE_DIGITS}" -gt 9 ]; then
  HEARTBEAT_MAX_AGE_MINUTES=999999999
else
  # Force base 10: bash arithmetic reads a leading zero (e.g. 090) as octal
  HEARTBEAT_MAX_AGE_MINUTES=$(( 10#$HEARTBEAT_MAX_AGE_MINUTES ))
fi

# Check if service is running
if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  log "⚠️  Service is not running. Attempting restart..."
  restart_service
  exit 0
fi

log "✅ Service is running (PID: $(systemctl show -p MainPID --value "$SERVICE_NAME"))"

# Check that the scheduler is still ticking
if [ "$HEARTBEAT_MAX_AGE_MINUTES" -gt 0 ]; then
  if [ ! -f "$HEARTBEAT_FILE" ]; then
    log "⚠️  No scheduler heartbeat at $HEARTBEAT_FILE yet; skipping the hang check"
  else
    HEARTBEAT_MTIME=$(stat -c %Y "$HEARTBEAT_FILE")
    AGE_SECONDS=$(( $(date +%s) - HEARTBEAT_MTIME ))
    # Measured as a distance, as the run lock and the conflict-fixer ledger
    # measure their timestamps: after the clock is stepped back (a reboot
    # before NTP sync, a corrected RTC), a heartbeat written before the step is
    # dated in the future. A plain difference is then negative, so a scheduler
    # that hangs would go unnoticed until the clock caught up with its last
    # tick, which may be hours or years later. A live scheduler rewrites the
    # heartbeat on its next tick, so only a step larger than the limit counts.
    if [ "$AGE_SECONDS" -lt 0 ]; then
      HEARTBEAT_AGE_TEXT="$(( -AGE_SECONDS / 60 )) minutes in the future (the clock was set back after it was written)"
      AGE_DISTANCE=$(( -AGE_SECONDS ))
    else
      HEARTBEAT_AGE_TEXT="$(( AGE_SECONDS / 60 )) minutes old"
      AGE_DISTANCE=$AGE_SECONDS
    fi
    if [ "$AGE_DISTANCE" -gt $(( HEARTBEAT_MAX_AGE_MINUTES * 60 )) ]; then
      HEARTBEAT_INFO="owner $(stat -c %U "$HEARTBEAT_FILE"), directory owner $(stat -c %U "$(dirname "$HEARTBEAT_FILE")")"
      # A heartbeat dated in the future is always newer than the marker, so the
      # marker also records the heartbeat's mtime at the restart: the same
      # mtime afterwards means the restarted scheduler never rewrote it either
      if [ -f "$HANG_RESTART_MARKER" ] && { ! [ "$HEARTBEAT_FILE" -nt "$HANG_RESTART_MARKER" ] \
          || [ "$(cat "$HANG_RESTART_MARKER" 2>/dev/null)" = "$HEARTBEAT_MTIME" ]; }; then
        log "❌ Scheduler heartbeat is $HEARTBEAT_AGE_TEXT and was not refreshed after the hang restart at $(date -d "@$(stat -c %Y "$HANG_RESTART_MARKER")" '+%Y-%m-%d %H:%M:%S'). Not restarting again: check that the service can write $HEARTBEAT_FILE ($HEARTBEAT_INFO) and that it uses the same SDG_HEARTBEAT_FILE"
      else
        log "⚠️  Scheduler heartbeat is $HEARTBEAT_AGE_TEXT (limit ${HEARTBEAT_MAX_AGE_MINUTES}, $HEARTBEAT_INFO). Restarting hung service..."
        printf '%s\n' "$HEARTBEAT_MTIME" > "$HANG_RESTART_MARKER"
        restart_service
      fi
    fi
  fi
fi

exit 0
