---
"@jpowersdev/effect-agent": minor
---

- **Antigravity `beforeTool` refusals (`capabilities.refuseTool: true`).** `AntigravityAgent` now supports `hooks.beforeTool` refusals (`refuseTool(...)`), locally and on detached sessions, even with permissions bypassed. Returning nonempty context text logs a warning and lets the call proceed. `hooks.afterTool` and `hooks.beforeStop` remain unsupported (`capabilities.hooks` stays `false`).
- **Detached Antigravity hooks and host checks.** A detached Antigravity session now starts a short-lived runtime process on each tool call that reaches `beforeTool`, even without hooks, so that a client can attach later and answer it. `DetachedAgent.SessionHosts.open` also fails if the host it started is from an older release that cannot run the requested hooks.
- **Hardened Antigravity `PreToolUse` gates.** `AntigravityAgent` now registers its `PreToolUse` hooks under a random per-session key so a workspace `.agents/hooks.json` override of `"effect-agent"` cannot disable the session's checks. Antigravity MCP checks also now refuse a call if the relay does not answer within 10 seconds.
- **Exact `disable.tools` names on Codex and Antigravity.** `CodexAgent`, `AntigravityAgent`, and `DetachedAgent.SessionHosts.open` (for Codex and Antigravity) now reject `disable.tools` entries that are empty, padded with whitespace, or contain characters outside `[A-Za-z0-9_.:/-]` (such as globs or `Bash(git push:*)`). Use `hooks.beforeTool` with `refuseTool(...)` for argument-level rules.
