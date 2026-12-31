# State Management

sure-daily-github tracks activity per repository with hourly, daily, and weekly counters to avoid exceeding configured limits and to produce organic patterns.

## How It Works

- Per repository counters stored in `data/state.json`:
  - hourly: `YYYY-MM-DDTHH` (the local hour that repeats when clocks fall back carries its UTC offset, e.g. `2026-11-01T01-04:00` and `2026-11-01T01-05:00`, so each real hour gets its own window)
  - daily: `YYYY-MM-DD`
  - weekly: ISO week key `YYYY-Www`
- Totals
  - `totals.issues`, `totals.commits`
- Entries are keyed by `owner/repo`. GitHub names are case-insensitive, so when the configured casing changes (for example `Me/Demo` to `me/demo`), the existing entry is moved to the new key and keeps its counters instead of starting from zero. The advanced issue handler's `data/issue-state.json` does the same, so a re-cased repository keeps today's issue count, target and pending interval.
- Backward compatibility
  - Legacy fields `lastCommitDate`, `commitsToday`, `totalCommits` are maintained. `lastCommitDate` is the timezone-local date of the most recent recorded commit (`null` until the first commit); it does not change when a new day's window opens.

## Timezone

All windows respect `general.timezone` from your configuration (default: `UTC`). This impacts boundary resets for hourly/daily/weekly periods. On a daylight saving fall-back day the repeated local hour is two separate hourly windows, so an hourly cap applies to each real hour rather than to both together.

## Limits

Limits are evaluated before each action:

- In issue mode with fixed targets (the simple issue handler), when `randomization.enabled: true` and `randomization.timeVariations.enabled: true`, the `max` values for `hourly` and `weekly` are treated as hard caps, and the `daily` range sets the rolled daily cap described below. With `randomization.enabled: false` they are ignored, like the rest of the block. Commit mode and the advanced issue handler do not read them.
- In issue mode with fixed targets (the simple issue handler) and `randomization.enabled: true`, the daily cap is one target per repository per day rolled from `timeVariations.daily` when time variations are enabled, otherwise from `randomization.issueCount`; the repository `dailyTarget` is not used. The roll is stored as `dailyTarget: { day, min, max, value }` in that repository's state, as in commit mode, so every run that day and `status` use the same value, and a new day or a changed range rolls a new target.
- Otherwise, the repository `dailyTarget` (number or range) determines the daily cap.
- A dry run of the simple issue handler records nothing, so when one run rolls several issues it previews only as many as the hourly, daily, and weekly caps still allow, then reports the rest as `limit_reached`, the same as a real run.
- `status` for the simple issue handler shows a repository as done (`✓`) once it reaches today's daily cap or this week's weekly cap, since `run` skips it either way. A reached hourly cap still shows it as pending (`✗`): `run` resumes it in the next hour.
- A `dailyTarget` range (`{ min, max }`) in commit mode rolls one target per repository per day, stored as `dailyTarget: { day, min, max, value }` in that repository's state, so every run that day and `status` use the same value. A new day or a changed range rolls a new target.
- In issue mode with range targets or `intervalMinutes` (the advanced issue handler, state in `data/issue-state.json`), each repository's entry stores `todayTarget` and the `targetRange: { min, max }` it was rolled from. Changing the configured range during the day rolls a new `todayTarget` on the next run; issues already created today still count toward it. Entries written before `targetRange` existed keep their target if it still lies within the configured range. A stored `todayTarget` outside the configured range (for example after a hand edit) is re-rolled on the next run even when `targetRange` matches, and `status` shows it as `Not set` until then.
- The advanced issue handler's daily reset clears each repository's `issuesCreatedToday`, `todayTarget`, and `targetRange`, but keeps `lastIssueTime` and `nextIssueTime`, so an issue created shortly before midnight still delays the next one by its `intervalMinutes`. `status` shows a previous day's `nextIssueTime` while it is still in the future. Its Next Issue column shows `HH:MM` in `general.timezone`, prefixed with the date (`YYYY-MM-DD HH:MM`) when the next issue falls on a later day.
- A stored `nextIssueTime` never holds a repository back longer than its configured `intervalMinutes.max` from now. A wait further ahead (written while the system clock ran ahead, or before `intervalMinutes` was shortened) is capped to `intervalMinutes.max` minutes from the current run with a warning, and the capped time is saved (a dry run caps it in memory only). Once `intervalMinutes` is removed from a repository, a leftover wait is cleared and the repository can take an issue at once.

## Graceful Fallbacks

- If the state file is missing or corrupted, the system starts fresh and keeps a `.bak` backup (when possible). The error message ends with `the original is kept at <path>.bak`, or, when the copy fails (for example a state file that cannot be read because of its permissions), with `the original could not be copied to <path>.bak (<reason>) and the next save replaces it`, so you know when every counter is about to be lost.
- A state file that is valid JSON but not an object (for example `[]`) is treated the same way: it is copied to `.bak` before starting fresh. A `repositories` section that is not an object is reset to empty after the same `.bak` backup, and the rest of the file (such as the round-robin cursor `roundRobin`) is kept.
- A repository entry, counter window, or total with the wrong shape (for example a hand edit that drops `count`) is reset to its default on its own; the rest of the state is kept. The same applies to the legacy fields: a `commitsToday` or `totalCommits` that is not a non-negative whole number resets to `0`, and a `lastCommitDate` that is not a string resets to `null`.
- The same applies to `data/issue-state.json`: a file that is not a JSON object is backed up as `issue-state.json.corrupt-<time>` and started fresh (the error names the backup, or says the file could not be backed up and the next save replaces it, as for an unreadable file; a later load of the same unchanged file, such as the next `status` or dry run, which never save, reuses that backup instead of adding another copy), a `repositories` section that is not an object is replaced with an empty one, and a repository entry that is not an object or has a missing or invalid `issuesCreatedToday` starts from zero, so the daily target is still enforced.
- The directory structure is created on demand.
- `data/state.json` and `data/issue-state.json` are written to a temporary file, flushed to disk, then renamed over the old file, and the directory is flushed after the rename. A process crash or a power loss mid-save leaves either the previous file or the new one, never an empty or truncated file that would reset every counter and repeat the day's commits and issues. A temporary file that cannot be flushed (an I/O error) fails the save like any other write error. On a filesystem that cannot flush files at all (`EINVAL`/`ENOTSUP`, as on some network or FUSE mounts), the flush is skipped and the save goes ahead.
- If `data/state.json` cannot be written (read-only mount, permissions, full disk), the commit or issue is reported as failed with `Could not save state to <path>: <reason>`, so `run` exits `1`. The state file is written once before the GitHub API call, so an unwritable file stops the action before anything is created. Otherwise every later run would reload the old counts and create another commit or issue, never reaching the daily target. If the save after the API call fails anyway (for example, the disk fills in between), the action is reported as failed and its count is rolled back in memory, so a later save in the same run does not persist it. Likewise, a round-robin cursor (`roundRobin`) whose save fails stays at its previous position in memory, so a long-running scheduler does not skip repositories on its next tick. A failure to save a newly rolled `dailyTarget` range value is only logged, so `status` still works on a read-only state file; the next process rolls the value again.
- In advanced issue mode, `data/issue-state.json` is likewise written once before the first issue of a run is created, so an unwritable file fails the run (exit `1`) before any issue exists instead of creating one duplicate issue per run. A dry run, or a run where no repository is selected, skips this pre-flight write. If the save after an issue fails anyway, the run stops there and later repositories are not processed.
- Legacy methods `isCommitNeeded` and `recordCommit` are still supported and map to daily limits to preserve original behavior.

## Overriding State Path

Set `SDG_STATE_FILE` to change where state is stored (useful for testing or custom deployments):

```bash
export SDG_STATE_FILE=/var/lib/sure-daily-github/state.json
```

It can also be set in `.env`. The working directory's `.env` is read first; the install directory's `.env` then fills any variable still unset, so a service or manual command started from another directory still finds the installed state-path overrides. A variable already set in the environment takes precedence over both files. This order applies to `SDG_STATE_FILE` and `SDG_ISSUE_STATE_FILE`, and the files are loaded before either state store reads its override.

The advanced issue handler keeps its own file, `data/issue-state.json`; set `SDG_ISSUE_STATE_FILE` to move it:

```bash
export SDG_ISSUE_STATE_FILE=/var/lib/sure-daily-github/issue-state.json
```

A relative `SDG_STATE_FILE` or `SDG_ISSUE_STATE_FILE` is resolved against the project root, not the working directory, so the scheduler service and a manual `run` started from another directory read and update the same counts. Surrounding whitespace is ignored, and a blank value keeps the default.

The other commands' state files have their own overrides, documented with each command: `SDG_BABYSITTER_STATE_FILE` ([BABYSIT.md](BABYSIT.md)), `SDG_CONFLICT_FIXER_STATE_FILE` ([CONFLICT_FIXER.md](CONFLICT_FIXER.md)), and `SDG_PR_MAINT_STATE_FILE`, `SDG_PR_MAINT_LOCK_FILE` and `SDG_PR_MAINT_DECISIONS_FILE` ([PR_MAINTENANCE.md](PR_MAINTENANCE.md)). A relative `SDG_BABYSITTER_STATE_FILE`, `SDG_CONFLICT_FIXER_STATE_FILE`, `SDG_PR_MAINT_STATE_FILE` or `SDG_PR_MAINT_DECISIONS_FILE` is resolved against the project root too, with the same whitespace and blank-value handling. The scheduler's heartbeat, `data/scheduler-heartbeat.json`, moves with `SDG_HEARTBEAT_FILE` ([SCHEDULER_SETUP.md](SCHEDULER_SETUP.md#hung-scheduler-detection)).

## Concurrent Runs

Every execution holds an exclusive lock file (`data/run.lock`) for its whole duration, so the scheduler service and a manual `node src/cli.js run` cannot update the state files at the same time. If another live process holds the lock, the run is skipped: `run` exits with an error that shows the holder's PID, and the scheduler logs a warning and waits for the next tick.

A lock left behind by a crashed process is reclaimed automatically when its PID is no longer alive. A lock that names the current process's own PID but was not taken by it is reclaimed at once: in a container the service runs as PID 1 on every start, so a lock left by the crashed previous run would otherwise look held by a live process. A lock older than 2 hours is also reclaimed, in case the PID has been reused. While a process holds the lock it rewrites a `refreshedAt` time in it every quarter of that window (at most every 10 minutes), and the age is measured from the last refresh, so a run that legitimately takes longer than 2 hours (a babysit scan or a fix-conflicts pass with long test suites) keeps its lock; a reused PID belongs to a process that never refreshes it, so that lock still ages out. If a refresh finds the lock removed or replaced by another process, the holder logs a warning and stops refreshing it. A `run` that has lost its lock this way creates no further commit or issue: each one it would still have made is reported failed with `run lock was lost to another process; stopped before writing to GitHub` (so `run` exits `1`), and in advanced issue mode the end-of-run save of `data/issue-state.json` is skipped so it cannot overwrite the counts the new holder recorded (each issue created before the loss was already saved). A refresh that fails on a filesystem error is warned about and retried on the next interval. The age is the distance between the lock's last refresh (or its start time, before the first refresh) and the clock, so a lock dated more than 2 hours in the future (the system clock was stepped back) is reclaimed too, as is a lock with no numeric start time. A lock whose PID is not a positive whole number (0 or negative, from a corrupt or hand-edited file) is reclaimed at once, since such a PID names a process group rather than one process and would always look alive.

```bash
export SDG_RUN_LOCK_FILE=/var/lib/sure-daily-github/run.lock   # lock location
export SDG_RUN_LOCK_STALE_MS=7200000                           # age after which a lock is reclaimed
```

`SDG_RUN_LOCK_STALE_MS` is a positive whole number of milliseconds and applies to the `pr-maint` lock as well. Surrounding whitespace is ignored and a blank value keeps the 2-hour default; any other value (zero, a fraction, `1e3`, `0x10`, `4h`) is ignored with a warning and the 2-hour default applies, so a typo cannot shrink the age to a few milliseconds and let a second run take a live holder's lock.

A relative `SDG_RUN_LOCK_FILE` (or `SDG_PR_MAINT_LOCK_FILE`) is resolved against the project root, not the working directory, so the service and a manual run started from another directory still share one lock. Surrounding whitespace is ignored, and a blank value keeps the default.

## Testing

Run unit tests covering state logic and window resets:

```bash
npm test
```
