---
"@jpowersdev/effect-agent": patch
---

Harden Claude session lifecycle and parity with other providers:

- Replace the leaked `Effect.never` fiber in `ClaudeSdk` status queries with a scope-closed queue stream and bound `initializationResult()` to 30s.
- Cache the bundled CLI version probe in `ClaudeSdk.layer` and treat empty `CLAUDE_CONFIG_DIR` values as unset.
- Honor layer-provided `Launcher` in `ClaudeAgent.layer` and fork a child scope per `open` so failed opens release resources immediately.
- Bound `ClaudeAgent.interrupt` and wait for the running turn to settle before returning (matching Codex and Antigravity).
