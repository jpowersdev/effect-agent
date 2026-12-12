---
"@jpowersdev/effect-agent": patch
---

Escalate `ProcessTree.kill` `SIGKILL` only to PIDs confirmed by a fresh `/proc` marker scan (plus the process group) rather than unioning previously-seen PIDs that may have been recycled.
