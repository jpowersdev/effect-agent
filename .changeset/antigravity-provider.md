---
"@jpowersdev/effect-agent": minor
---

Add Antigravity (`agy acp`) as a provider under `@jpowersdev/effect-agent/antigravity`, exporting `AntigravityAgent` (including `AntigravityPricing`), `AntigravityAcp`, and `AntigravityReplay`, plus detached host support (`provider: "antigravity"`).

Supports turns, streaming (`TextDelta` / `ThinkingDelta`), steering, queueing, interruption, resume, fork, history (`session/load`), status (`agy usage --json`), spend caps, watchdog stall detection, and per-session MCP/tool isolation via a scoped `--gemini-dir` hook relay. Features ACP cannot express faithfully (`RunOptions.outputSchema` and `RunOptions.hooks`) fail `open` with a typed `AgentError`.
