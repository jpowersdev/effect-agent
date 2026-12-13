---
"@jpowersdev/effect-agent": patch
---

Sweep leftover background processes on macOS too (`#24`): track descendant command process groups while sessions run (with PGID-reuse safety checks before signalling) and combine that with a `ps -E` sweep for processes carrying `EFFECT_AGENT_PROCESS`.
