---
"@jpowersdev/effect-agent": minor
---

Breaking API and naming cleanups across core, providers, and detached hosts:

- **Core options & domain types:**
  - Rename `RunOptions` -> `SessionOptions`, `RunSettings` -> `SessionSettings`, and `settingsOf` -> `toSessionSettings`.
  - Make `Capabilities.fork`, `structuredOutput`, `stream`, and `refuseTool` required booleans (older hosts omitting them still decode as `false` in `HostProtocol.HostInfo`).
  - Rename `AgentSession.location` -> `transcriptPath`, `Input` -> `MessageInput`, and `LimitWindow` -> `LimitWindowKind`.
  - Move and rename `appliesTo` -> `limitAppliesTo` and `usableFor` -> `isUsableFor` into `UsageLimit` (still re-exported from the package root).
- **Provider entry points, options, and replay symmetry:**
  - Explicitly export only the supported public surface from `@jpowersdev/effect-agent/claude`, `/codex`, and `/antigravity` (internal state/reducer helpers are no longer exposed on public package entry points), and export `CodexAgent.provider`.
  - Rename `ClaudeAgentOptions`, `CodexAgentOptions`, `AntigravityAgentOptions`, and `DetachedAgentOptions` -> `Options`, and rename `stallGrace` -> `watchdogGrace` across provider options and `HostSpec`.
  - Unify replay APIs across Claude, Codex, and Antigravity: `RecordLine`, `parse`, `layer`, and `layerFile` (`CodexReplay.Frame` / `AntigravityReplay.Frame` -> `RecordLine`, `parseRecording` -> `parse`, and added `layerFile` to Codex and Antigravity).
- **Detached host vocabulary:**
  - Rename `AgentHosts` -> `DetachedAgent.SessionHosts`, `DetachedSession.subscribeFrom` -> `eventsFrom`, and `SessionHosts.events` -> `eventLog`.
  - Drop pure `HostSpec` aliases (`RunSpec`, `DurationSpec`, `EnvSpec`) and duplicate flat re-exports from `@jpowersdev/effect-agent/host` (use `DetachedAgent.*` and `HostProtocol.*` namespaces).
