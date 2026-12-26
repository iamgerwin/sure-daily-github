# Randomization & Multi-Repository Features

This guide explains the advanced randomization and multi-repository selection features available in sure-daily-github.

## Table of Contents

- [Overview](#overview)
- [Range-Based Issue Counts](#range-based-issue-counts)
- [Randomization Configuration](#randomization-configuration)
- [Issue Content Templates](#issue-content-templates)
- [Repository Selection Strategies](#repository-selection-strategies)
- [Time-Based Variations](#time-based-variations)
- [Configuration Examples](#configuration-examples)
- [Use Cases](#use-cases)

## Overview

The randomization features allow you to:

1. **Randomize issue/commit counts** - Generate a random number of issues within a specified range
2. **Multi-repository support** - Target multiple repositories with flexible selection strategies
3. **Time-based variations** - Adjust activity limits based on hourly/daily/weekly periods
4. **Weighted selection** - Prioritize certain repositories over others

These features create more organic-looking activity patterns and provide flexible automation control.

> Backward compatible by default: If you do not add the `randomization` block, the tool behaves like the original implementation (one action per repo, sequential order, using `dailyTarget`).

## Range-Based Issue Counts

### Basic Configuration

Instead of a fixed daily target, you can specify a range:

```yaml
general:
  dailyTarget:
    min: 12
    max: 50
```

Each repository rolls one target between 12 and 50 per day. A run creates at most one issue in each selected repository until that target is reached, so the schedule has to run at least `max` times a day (here 50) for the upper end to be reachable; a schedule that runs less often stops at its number of runs.

In commit mode, a range picks one target per repository per day (for example, 3 to 8 commits) and the repository stops receiving commits once that day's target is reached.

### Repository-Specific Targets

Each repository can have its own target range:

```yaml
repositories:
  - owner: "yourusername"
    repo: "repo1"
    dailyTarget:
      min: 5
      max: 15

  - owner: "yourusername"
    repo: "repo2"
    dailyTarget: 10  # Fixed count still supported
```

## Randomization Configuration

### Enable Global Randomization

```yaml
randomization:
  enabled: true

  # Override issue count with custom range
  issueCount:
    min: 12
    max: 50
```

When randomization is enabled in issue mode with fixed targets (the simple issue handler), it overrides each repository's `dailyTarget` and uses the global `issueCount` range instead. If `issueCount` is omitted, it defaults to `general.dailyTarget` (or 1 when that is unset). Each repository rolls one daily target from the range per day and stops once it is reached, so a schedule that runs several times a day still ends each day somewhere in the range instead of always at its `max`. Each run creates every issue that day's target still allows (within any `hourly` and `weekly` caps), so a schedule that runs once a day reaches the rolled target in that one run.

> `issueCount` and `timeVariations` are only used by the simple issue handler. Commit mode, and issue mode with a `dailyTarget` range or `intervalMinutes` on any enabled repository (the advanced issue handler), follow each repository's `dailyTarget` and ignore them; the advanced issue handler still uses the `bugTitles`, `featureTitles`, `docTitles` and `perfTitles` lists. `validate` prints a warning when randomization is enabled but its counts will not be used.

### Time-Based Variations

Control activity limits per time period:

```yaml
randomization:
  enabled: true

  timeVariations:
    enabled: true

    # Issues per hour
    hourly:
      min: 1
      max: 5

    # Issues per day
    daily:
      min: 10
      max: 30

    # Issues per week
    weekly:
      min: 50
      max: 150
```

The system automatically selects the appropriate time period based on your scheduler configuration.

> When randomization is enabled, `issueCount` and each configured `timeVariations` period (when `timeVariations.enabled` is true) must have whole-number `min` and `max` values of at least 1 and at most 281474976710655 (2^48 - 1, the largest range the random draw supports), with `min` not greater than `max`. Invalid ranges are rejected when the configuration loads instead of failing partway through a run.

> If `timeVariations.enabled` is true but no `daily` range is set, the daily target is rolled from `issueCount` instead.

## Issue Content Templates

The advanced issue handler (issue mode with range targets or `intervalMinutes`) picks one entry at random from the top-level `contentTemplates` list for each issue. When that list is missing or empty, it falls back to the single `contentTemplate` block, so moving a repository to a range target or an interval keeps its configured title and body:

```yaml
contentTemplates:
  - title: "Bug: ${randomBugTitle}"
    body: |
      Found in ${repo} on ${date} at ${time}.

      Priority: ${priority}
    labels: ["bug"]
  - title: "Docs: ${randomDocTitle}"
    body: "${proposedChanges} (${reason})"

randomization:
  enabled: true
  bugTitles: ["Login form rejects valid emails", "Cache not cleared on logout"]
  featureTitles: ["Export to CSV"]
  docTitles: ["Document the retry settings"]
  perfTitles: ["Slow dashboard query"]
```

- `title` and `body` are optional strings. A field the picked template leaves out gets the default: the title `Automated Issue - <date> <time>`, and a short body naming the repository.
- Without a `contentTemplates` list (or with an empty one), the configured `contentTemplate` is used: its `title` and `body`, with every placeholder in the table below (not only the four the simple issue handler fills), but not its `labels`, which are ignored as in simple issue mode (`validate` warns when they are set). Without either, both fields get the defaults above. `contentTemplates` takes precedence when both are set.
- `labels` are added to the issue together with the repository's `labels` (default `["automated"]`). A label listed in both is sent once (names compare case-insensitively, as on GitHub; the first spelling wins).
- `bugTitles`, `featureTitles`, `docTitles` and `perfTitles` feed the `${randomBug…}` style placeholders below. A missing or empty list falls back to `General bug`, `General feature`, `General documentation` and `General performance`.

Placeholders filled in `title` and `body`:

| Placeholder | Value |
|-------------|-------|
| `${date}`, `${time}` | Creation date and time in `general.timezone` |
| `${timestamp}` | Creation instant as a UTC ISO string |
| `${repo}` | Repository name |
| `${owner}` | Repository owner (user or organization) |
| `${randomBugTitle}`, `${randomFeatureTitle}`, `${randomDocTitle}`, `${randomPerfTitle}` | A random entry from `bugTitles`, `featureTitles`, `docTitles`, `perfTitles` |
| `${priority}` | `Low`, `Medium` or `High`, picked at random |
| `${randomBugDescription}`, `${randomFeatureDescription}` | Fixed generic descriptions |
| `${step1}`, `${step2}`, `${step3}`, `${expectedBehavior}`, `${actualBehavior}` | Fixed bug-report filler text |
| `${useCase}`, `${proposedSolution}`, `${alternatives}` | Fixed feature-request filler text |
| `${section}`, `${currentState}`, `${proposedChanges}`, `${reason}` | Fixed documentation filler text |
| `${area}`, `${currentPerf}`, `${targetPerf}`, `${approach}` | Fixed performance filler text |

Values are inserted literally, and any other `${name}` is left as written.

The simple issue handler (fixed targets) and commit mode always use `contentTemplate`, and there it supports only `${date}`, `${time}`, `${timestamp}`, `${repo}` and `${owner}`.

`validate` warns about every `${name}` the selected handler does not fill (a typo such as `${dat}`, or `${randomBugTitle}` in commit mode), naming the template field that holds it: `contentTemplates[i].title`/`body` (or `contentTemplate.title`/`body`) for the advanced issue handler, `contentTemplate.title` and `body` for the simple issue handler, and `contentTemplate.body` and each enabled repository's `commitMessage` in commit mode. The config stays valid; the placeholder is just left in the text as written.

GitHub rejects an issue whose title is over 256 characters or whose body is over 65,536. In both issue modes the filled-in title and body are therefore cut to fit: a title ends with `...` and a body with a truncation note. A long template or title-list entry then still creates its issue instead of failing on every run.

## Repository Selection Strategies

Control which repositories are processed during each execution.

> If `repositorySelection` is omitted, the default strategy is `sequential` and all enabled repositories are processed in order, preserving original behavior.

> In commit mode, selection is applied only to repositories that still need a commit today. Repositories that have reached their `dailyTarget` are reported as skipped with reason `target_met`, and ready repositories left out by the strategy are reported as skipped with reason `not_selected`.

> In issue mode with range targets or `intervalMinutes` (the advanced issue handler, chosen when at least one enabled repository has either; disabled repositories do not count), selection is applied only to repositories that can take an issue right now. Repositories that have reached today's target or are still waiting for their interval are skipped first, so `maxPerExecution` slots are never spent on them. Ready repositories left out by the strategy are reported as skipped with reason `Not selected this run`.

> In issue mode with fixed targets (the simple issue handler), selection is applied only to repositories still within their hourly, daily, and weekly limits. Repositories at a limit are reported as skipped with reason `limit_reached`, and ready repositories left out by the strategy are reported as skipped with reason `not_selected`.

### Sequential (Default)

Process all repositories in order:

```yaml
repositorySelection:
  strategy: "sequential"
  randomizeOrder: false
  maxPerExecution: null  # Process all repos
```

### Random Selection

Randomly select repositories each execution:

```yaml
repositorySelection:
  strategy: "random"
  maxPerExecution: 2  # Process 2 random repos
```

### Weighted Selection

Prioritize repositories based on weights:

```yaml
repositorySelection:
  strategy: "weighted"
  maxPerExecution: 2

repositories:
  - owner: "yourusername"
    repo: "high-priority"
    weight: 50  # 50% chance to be the first pick

  - owner: "yourusername"
    repo: "medium-priority"
    weight: 30  # 30% chance to be the first pick

  - owner: "yourusername"
    repo: "low-priority"
    weight: 20  # 20% chance to be the first pick
```

Weights are relative and do not need to add up to 100 (a repository without a `weight` counts as `1`). Each run draws `maxPerExecution` repositories one at a time without replacement: a repository's chance of each draw is its weight divided by the total weight of the repositories not yet drawn. A weight is therefore the chance of being the *first* pick, not the chance of being selected at all. In the example above, two of three repositories run each time, so `high-priority` is selected in about 84% of runs, `medium-priority` in about 68%, and `low-priority` in about 49%.

> Without `maxPerExecution` (or with a value at or above the number of ready repositories), every repository is selected on every run and the weights only decide the processing order.

> `randomizeOrder` only affects the `sequential` strategy. `random` always shuffles, `weighted` orders repositories by its weighted draws, and `round-robin` keeps the rotation order, so setting `randomizeOrder` with those strategies has no effect. Likewise, a repository `weight` is only read by the `weighted` strategy. `validate` prints a warning for either setting when the configured strategy ignores it.

### Round-Robin

Rotate through repositories systematically:

```yaml
repositorySelection:
  strategy: "round-robin"
  maxPerExecution: 1  # Process one repo at a time
```

The rotation position is stored in the state file (`data/state.json`, key `roundRobin.index`), so each run continues where the previous one stopped. The position counts through all enabled repositories in configured order, so a repository that is passed over this run (its target is already met, or it is waiting for its interval) does not shift the rotation: the next run still starts with the repository after the last one picked. A repository is selected at most once per run, even when `maxPerExecution` exceeds the number of enabled repositories. A dry run (`general.dryRun` or `--dry-run`) shows which repositories would be picked but leaves the stored position alone, so the next real run picks the same ones.

## Configuration Examples

### Example 1: Random Daily Activity

Generate 10-30 issues per day in each of 3 repositories (30-90 in total):

```yaml
general:
  timezone: "UTC"
  mode: "issue"
  dailyTarget:
    min: 10
    max: 30

schedule:
  enabled: true
  cron: "*/30 * * * *"  # 48 runs a day: one issue per repository per run, enough to reach 30

repositories:
  - owner: "yourusername"
    repo: "repo1"
    enabled: true

  - owner: "yourusername"
    repo: "repo2"
    enabled: true

  - owner: "yourusername"
    repo: "repo3"
    enabled: true
```

### Example 2: Weighted Multi-Repository

Create one issue in each of 2 repositories per run, drawn by weight, until each reaches its 5-15 daily target. A `dailyTarget` range uses the advanced issue handler, so `randomization.issueCount` would be ignored here (`validate` warns), and `randomizeOrder` has no effect on the `weighted` strategy; neither is set:

```yaml
general:
  timezone: "UTC"
  mode: "issue"
  dailyTarget:
    min: 5
    max: 15

schedule:
  enabled: true
  cron: "*/30 * * * *"  # 48 runs x 2 picks covers up to 45 issues a day

repositorySelection:
  strategy: "weighted"
  maxPerExecution: 2

repositories:
  - owner: "yourusername"
    repo: "main-project"
    weight: 40
    labels: ["automated", "main"]

  - owner: "yourusername"
    repo: "side-project"
    weight: 35
    labels: ["automated", "side"]

  - owner: "yourusername"
    repo: "experimental"
    weight: 25
    labels: ["automated", "experimental"]
```

### Example 3: Time-Based Variations

Adjust activity based on time periods:

```yaml
general:
  timezone: "UTC"
  mode: "issue"

randomization:
  enabled: true

  timeVariations:
    enabled: true

    # Light activity per hour
    hourly:
      min: 1
      max: 3

    # Moderate daily activity
    daily:
      min: 10
      max: 20

    # Higher weekly targets
    weekly:
      min: 50
      max: 100

schedule:
  enabled: true
  cron: "0 */2 * * *"  # Every 2 hours

repositories:
  - owner: "yourusername"
    repo: "active-repo"
    enabled: true
```

## Use Cases

### 1. Organic Activity Patterns

Create natural-looking contribution patterns:

```yaml
general:
  dailyTarget: { min: 5, max: 20 }

repositorySelection:
  strategy: "random"
  randomizeOrder: true
  maxPerExecution: 2
```

### 2. Distributed Activity

Spread activity across multiple repositories:

```yaml
repositorySelection:
  strategy: "weighted"
  maxPerExecution: 3

repositories:
  - { owner: "user", repo: "repo1", weight: 30 }
  - { owner: "user", repo: "repo2", weight: 30 }
  - { owner: "user", repo: "repo3", weight: 20 }
  - { owner: "user", repo: "repo4", weight: 20 }
```

### 3. Controlled Randomization

Set boundaries while maintaining variability:

```yaml
randomization:
  enabled: true
  issueCount: { min: 15, max: 25 }

  timeVariations:
    enabled: true
    hourly: { min: 2, max: 4 }
    daily: { min: 15, max: 25 }
    weekly: { min: 70, max: 120 }
```

## Testing

### Dry-run Execution

Test your randomization configuration with dry-run mode:

```bash
# Test with dry run
node src/cli.js run --dry-run --config config/your-config.yaml

# Validate configuration
node src/cli.js validate --config config/your-config.yaml
```

The logs will show:
- Which repositories were selected
- How many issues would be created
- Which selection strategy was used

### Unit Tests

Run built-in unit tests for randomization and selection logic:

```bash
npm test
```

These tests cover:
- Range-based count generation (including time variations)
- Selection strategies: sequential, weighted, round-robin
- Deterministic stubs for predictable outcomes

## Backward Compatibility

- With `randomization.enabled: false` (or no block), the daily cap falls back to the repository `dailyTarget` (number or `{ min, max }`).
- With no `repositorySelection` block, all enabled repositories are processed sequentially.

## Best Practices

1. **Start Conservative**: Begin with smaller ranges and adjust based on results
2. **Use Dry Run**: Always test new configurations with `--dry-run` first
3. **Monitor Logs**: Check logs to understand selection patterns
4. **Balance Weights**: Weights are relative (they need not sum to 100) and only limit how often a repository runs when `maxPerExecution` is set
5. **Consider Rate Limits**: Factor in GitHub API rate limits when setting high ranges
6. **Time Variations**: Use time variations to match your actual work patterns

## Limits Enforcement

In issue mode with fixed targets (the simple issue handler), when `randomization.enabled` and `timeVariations.enabled` are both true, the `max` values for `hourly` and `weekly` are treated as hard caps by the state manager, and the daily cap is the target rolled once per day from the `daily` range (or `issueCount` without one). When either is disabled, no hourly or weekly cap applies and the repository `dailyTarget` (fixed or range) acts as the daily cap, as it always does in commit mode and in the advanced issue handler. See docs/STATE.md for details.

## Troubleshooting

### Issues Created Don't Match Range

- Check if `maxPerExecution` is limiting repository selection
- Verify `dailyTarget` vs `randomization.issueCount` configuration
- Review state tracking - daily limits may already be met

### Same Repositories Always Selected

- With `strategy: "sequential"`, verify `randomizeOrder: true` is set (other strategies ignore it)
- Check if `strategy: "random"` or `"weighted"` is properly configured
- Set `maxPerExecution` below the number of enabled repositories; without it, every strategy selects all of them
- Ensure multiple repositories are `enabled: true`

### Too Many API Calls

- Reduce `max` values in ranges
- Increase delays between operations
- Consider using larger `cron` intervals
- Set `maxPerExecution` to limit repositories per run

## Related Documentation

- [Scheduler Configuration](./SCHEDULER.md)
- [Configuration Examples](../config/config.example.yaml)
- [Main README](../README.md)
