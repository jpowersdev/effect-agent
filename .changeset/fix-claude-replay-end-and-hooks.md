---
"@jpowersdev/effect-agent": patch
---

Prevent `ClaudeReplay.endInput` from replaying unsubmitted recorded turns, and record callback indices on hook lines so replay dispatches each `PreToolUse` callback once.
