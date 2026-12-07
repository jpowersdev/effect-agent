---
"@jpowersdev/effect-agent": minor
---

Changes that came with a strict lint ruleset (oxlint with the Effect rules):

- **Breaking: service keys** are now `@jpowersdev/effect-agent/<module>` (`Agent`, `Launcher`, `ClaudeSdk`, `CodexAppServer`, `AgentHosts`). This matters only if two copies of the library are loaded, or if you looked a service up by its key string.
- **Breaking (types): the error classes carry a brand** (`AgentError`, `SessionNotFound`, `SessionClosed`, `ConnectionLost`, the turn failures, `ClaudeSdkError`, `CodexRpcError`, `EventsTrimmed`, `HostFailed`), so a plain object with the same fields is no longer assignable to one. Build them with `new` or `make`, as before.
- **Numbers in schemas are `Schema.Finite`**: `NaN` and the infinities no longer decode or encode (JSON could not carry them anyway). This covers `spendCapUsd`, usage and cost, retry and stall fields, pids and sequence numbers.
- `HostSpec`'s Codex `config` is typed as JSON (`Schema.Json`), as `CodexAgent`'s already was, where it was `unknown`.
- `Watchdog.Supervisor` takes the error type of its `interrupt` and `turnEnded` effects as a parameter (default `unknown`, as before), and `Watchdog.supervise` is generic in it.
- `DetachedAgent.sessionId` is a function declaration rather than an alias of `SessionId.make`; it takes and returns the same.
