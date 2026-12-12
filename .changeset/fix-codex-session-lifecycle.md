---
"@jpowersdev/effect-agent": patch
---

Fix Codex session lifecycle and accounting bugs:

- Emit `MessageDropped` when queued messages are discarded at `spendCapUsd` or on failed/invalid `turn/start`.
- Guard malformed `turn/started`, `turn/completed`, and `turn/start` payloads instead of crashing the session actor.
- Close per-session child scopes (hook relay, actor, recording claim) when `end()` completes.
- Record unexpected `exit` frames after draining stdout in `CodexAppServer`.
