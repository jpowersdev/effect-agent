---
"@jpowersdev/effect-agent": minor
---

Files, paths, environment variables and random ids now go through Effect's services (`FileSystem`, `Path`, `Config`, `SecureRandom`) instead of Node's built-in modules. The Node calls Effect has no service for (the process the Claude SDK spawns, a detached host, the host's synchronous event log, the Codex hook relay's socket) are in one internal module.

**Breaking: every provider layer needs your platform's services.** Provide `NodeServices.layer` from `@effect/platform-node` (or `BunServices.layer`) to the Claude layers too, as the Codex and detached ones already needed:

```ts
ClaudeAgent.layer().pipe(
  Layer.provide(ClaudeSdk.layer()),
  Layer.provide(NodeServices.layer)
)
```

- `ClaudeSdk.layer`, `ClaudeAgent.layer`, `CodexAgent.layer`, `CodexAppServer.layer` and `DetachedAgent.layer` now require `FileSystem | Path`, and `SessionHost.run` requires them beside `Stdio` and `ChildProcessSpawner`. `ClaudeReplay.layerFile` requires `FileSystem`.
- `ClaudeReplay.load` returns an Effect (`Effect<Recording, PlatformError, FileSystem>`); `ClaudeReplay.parse` still takes the text.
- `ProcessTree.markedProcesses`, `ProcessTree.kill` and `ProcessTree.killNow` return Effects that require `FileSystem`.
- `HostSpec.defaultDir` is an Effect (`Effect<string>`), no longer a function.

Also:

- `ReplayOptions.onHook` may return an Effect, which is run before the replay goes on.
- On macOS a unix socket path is checked against the platform's limit (103 bytes) rather than Linux's (107), and the Codex hook relay fails with `cannot serve hooks` for a path that is too long, where Node used to cut the path short and the relay could not connect.
