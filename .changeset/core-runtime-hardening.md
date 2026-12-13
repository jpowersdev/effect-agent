---
"@jpowersdev/effect-agent": patch
---

Harden shared runtime, worktree, and recording boundaries:

- Bound `/bin/ps` probes in `ProcessTree` with a 5s timeout so finalizers cannot hang on stalled process tables.
- Handle empty `HOME`/`USERPROFILE` and unborn/orphan branches cleanly in `Worktree`, avoid full worktree scans during `Worktree.remove`, and remove the unused `FileSystem` requirement from `Worktree.prune`.
- Reject non-positive `watchdog.idle`/`watchdog.toolIdle` and negative `watchdog.grace` durations at `open`.
- Clean up `TurnTracker` waiter entries when awaiting fibers are interrupted.
- Create transport recording files with `0o600` permissions and normalize `ToolCall.summary` values to a single clean line.
