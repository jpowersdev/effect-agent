---
"@jpowersdev/effect-agent": minor
---

- **Normalize omitted hook tool inputs for detached sessions.** `CodexAgent`, `ClaudeAgent`, and `SessionHost` now normalize omitted or `undefined` tool inputs to `{}` before forwarding hook calls over the detached RPC bridge, preventing `SchemaError` fail-open regressions on tool calls without arguments.
- **Fail-closed deadline and disconnect diagnostics for Codex hooks.** Codex's `mcpCommand` relay now enforces a 10-second internal timeout so a hung relay exits `2` (fail-closed) before Codex's own hook timeout kills it, and `CodexHooks.serve` logs a warning when a hook relay disconnects before receiving a response.
- **Reject empty `disable.tools` entries on every provider.** `Session.optionsProblem` (used by `ClaudeAgent`, `CodexAgent`, `AntigravityAgent`, and `DetachedAgent.SessionHosts.open`) now rejects empty or whitespace-only `disable.tools` entries while preserving Claude's `Tool(pattern)` syntax.
- **Export named `Service` interfaces for service tags.** `Agent`, `SessionHosts`, `Launcher`, `AntigravityAcp`, `CodexAppServer`, and `ClaudeSdk` now declare a `Service` interface in a matching namespace so their methods appear in the generated API reference and provider `make` signatures return `Effect<Agent.Service, ...>` instead of expanding an anonymous object.
