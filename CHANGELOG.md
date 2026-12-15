# @jpowersdev/effect-agent

## 0.15.0

### Minor Changes

- [#51](https://github.com/jpowersdev/effect-agent/pull/51) [`4dd7924`](https://github.com/jpowersdev/effect-agent/commit/4dd79248b72d07e06c83aa83cc51c37cfcaaa091) Thanks [@jpowersdev](https://github.com/jpowersdev)! - - **Normalize omitted hook tool inputs for detached sessions.** `CodexAgent`, `ClaudeAgent`, and `SessionHost` now normalize omitted or `undefined` tool inputs to `{}` before forwarding hook calls over the detached RPC bridge, preventing `SchemaError` fail-open regressions on tool calls without arguments.
  - **Fail-closed deadline and disconnect diagnostics for Codex hooks.** Codex's `mcpCommand` relay now enforces a 10-second internal timeout so a hung relay exits `2` (fail-closed) before Codex's own hook timeout kills it, and `CodexHooks.serve` logs a warning when a hook relay disconnects before receiving a response.
  - **Reject empty `disable.tools` entries on every provider.** `Session.optionsProblem` (used by `ClaudeAgent`, `CodexAgent`, `AntigravityAgent`, and `DetachedAgent.SessionHosts.open`) now rejects empty or whitespace-only `disable.tools` entries while preserving Claude's `Tool(pattern)` syntax.
  - **Export named `Service` interfaces for service tags.** `Agent`, `SessionHosts`, `Launcher`, `AntigravityAcp`, `CodexAppServer`, and `ClaudeSdk` now declare a `Service` interface in a matching namespace so their methods appear in the generated API reference and provider `make` signatures return `Effect<Agent.Service, ...>` instead of expanding an anonymous object.

## 0.14.0

### Minor Changes

- [#49](https://github.com/jpowersdev/effect-agent/pull/49) [`d420299`](https://github.com/jpowersdev/effect-agent/commit/d420299d298497653f8416ab520e78cee98719d2) Thanks [@jpowersdev](https://github.com/jpowersdev)! - - **Antigravity `beforeTool` refusals (`capabilities.refuseTool: true`).** `AntigravityAgent` now supports `hooks.beforeTool` refusals (`refuseTool(...)`), locally and on detached sessions, even with permissions bypassed. Returning nonempty context text logs a warning and lets the call proceed. `hooks.afterTool` and `hooks.beforeStop` remain unsupported (`capabilities.hooks` stays `false`).
  - **Detached Antigravity hooks and host checks.** A detached Antigravity session now starts a short-lived runtime process on each tool call that reaches `beforeTool`, even without hooks, so that a client can attach later and answer it. `DetachedAgent.SessionHosts.open` also fails if the host it started is from an older release that cannot run the requested hooks.
  - **Hardened Antigravity `PreToolUse` gates.** `AntigravityAgent` now registers its `PreToolUse` hooks under a random per-session key so a workspace `.agents/hooks.json` override of `"effect-agent"` cannot disable the session's checks. Antigravity MCP checks also now refuse a call if the relay does not answer within 10 seconds.
  - **Exact `disable.tools` names on Codex and Antigravity.** `CodexAgent`, `AntigravityAgent`, and `DetachedAgent.SessionHosts.open` (for Codex and Antigravity) now reject `disable.tools` entries that are empty, padded with whitespace, or contain characters outside `[A-Za-z0-9_.:/-]` (such as globs or `Bash(git push:*)`). Use `hooks.beforeTool` with `refuseTool(...)` for argument-level rules.

## 0.13.0

### Minor Changes

- [#43](https://github.com/jpowersdev/effect-agent/pull/43) [`1a77763`](https://github.com/jpowersdev/effect-agent/commit/1a77763c1b34169b12af024004c573df723f722d) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Breaking API and naming cleanups across core, providers, and detached hosts:
  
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

## 0.12.3

### Patch Changes

- [#41](https://github.com/jpowersdev/effect-agent/pull/41) [`3bfe1a6`](https://github.com/jpowersdev/effect-agent/commit/3bfe1a61d9eed6e0bddb493e2f9045788944376c) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Harden Antigravity lifecycle, environment fallbacks, recordings, and summaries:
  
  - Fix a potential deadlock in `AntigravityAgent` `end` when called while the session is already failing.
  - Bound the `AntigravityAcp` `--version` probe to 10s and redact MCP server header and environment values in transport recordings.
  - Fall back to `os.homedir()` when `HOME` is unset or empty (preserving explicit `HOME` removal overrides), use `os.tmpdir()` for status probes, and normalize `ToolCall.summary` to a single line.

- [#41](https://github.com/jpowersdev/effect-agent/pull/41) [`deeab8a`](https://github.com/jpowersdev/effect-agent/commit/deeab8a42fe2bc3fb197ef6fe5890389c9cf3199) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Harden Claude session lifecycle and parity with other providers:
  
  - Replace the leaked `Effect.never` fiber in `ClaudeSdk` status queries with a scope-closed queue stream and bound `initializationResult()` to 30s.
  - Cache the bundled CLI version probe in `ClaudeSdk.layer` and treat empty `CLAUDE_CONFIG_DIR` values as unset.
  - Honor layer-provided `Launcher` in `ClaudeAgent.layer` and fork a child scope per `open` so failed opens release resources immediately.
  - Bound `ClaudeAgent.interrupt` and wait for the running turn to settle before returning (matching Codex and Antigravity).

- [#41](https://github.com/jpowersdev/effect-agent/pull/41) [`347cb4f`](https://github.com/jpowersdev/effect-agent/commit/347cb4fc96dc947ee0639b540f73167b9805862f) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Harden Codex transport, pagination, status, recordings, and layer env:
  
  - Settle pending requests, incoming streams, and exit signals cleanly when the stdout reader fails or the connection scope closes in `CodexAppServer`, and bound the `--version` probe to 10s.
  - Redact MCP server `http_headers` and `env` values when writing `CodexAppServer` recordings.
  - Fail `CodexAgent.history` on pagination cursor cycles or exceeding 10,000 pages instead of returning partial history, and only swallow `-32600` errors on `account/rateLimits/read`.
  - Key the Codex hook trust cache by `CODEX_HOME`, use `os.tmpdir()` for status queries, preserve `null` `capUsd` on `sessionBudgetExceeded`, normalize `ToolCall.summary` to a single line, and add `CodexAgentOptions.env`.

- [#41](https://github.com/jpowersdev/effect-agent/pull/41) [`3338f2d`](https://github.com/jpowersdev/effect-agent/commit/3338f2df423959f77469568ea089ef339e469fae) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Harden shared runtime, worktree, and recording boundaries:
  
  - Bound `/bin/ps` probes in `ProcessTree` with a 5s timeout so finalizers cannot hang on stalled process tables.
  - Handle empty `HOME`/`USERPROFILE` and unborn/orphan branches cleanly in `Worktree`, avoid full worktree scans during `Worktree.remove`, and remove the unused `FileSystem` requirement from `Worktree.prune`.
  - Reject non-positive `watchdog.idle`/`watchdog.toolIdle` and negative `watchdog.grace` durations at `open`.
  - Clean up `TurnTracker` waiter entries when awaiting fibers are interrupted.
  - Create transport recording files with `0o600` permissions and normalize `ToolCall.summary` values to a single clean line.

- [#41](https://github.com/jpowersdev/effect-agent/pull/41) [`f4cd8ed`](https://github.com/jpowersdev/effect-agent/commit/f4cd8edd9733dc304b589044eeaebc5eac539b49) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Harden detached session hosts and decouple client/server layering:
  
  - Validate `SessionId` path safety before reading, locking, creating, or deleting host files.
  - Acquire the exclusive session lock before opening a resumed session in `Host` and report `capabilities.refuseTool` accurately when hooks cannot run.
  - Stop spawned hosts on interruption or failure during `DetachedAgent.open`, fork child scopes for `open`/`attach`, interrupt reconnect fibers on `detach`, and preserve post-dial `AgentError`s in `attach`.
  - Extract host manifest/lock file helpers into an internal module so `DetachedAgent` no longer imports the `Host` RPC server, and support `CodexOptionsSpec.env`.

## 0.12.2

### Patch Changes

- [#25](https://github.com/jpowersdev/effect-agent/pull/25) [`d5333ed`](https://github.com/jpowersdev/effect-agent/commit/d5333eda108cc1aedd89dd5c9e8409ea98b1c4a4) Thanks [@jpowersdev](https://github.com/jpowersdev)! - `ClaudeAgentOptions.backgroundTasks: false` turns off Claude Code's background tasks (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`): Bash has no `run_in_background` and subagents can't be backgrounded, so a wait such as CI checks blocks in the turn. Use it when each turn is a whole job, where the turn would otherwise end before the background work finishes and the agent would never hear back. The default is unchanged. `HostSpec` takes it too.

- [#37](https://github.com/jpowersdev/effect-agent/pull/37) [`43fbfa8`](https://github.com/jpowersdev/effect-agent/commit/43fbfa84a02e48e7ba1a7fd83e443d074817e70b) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Sweep leftover background processes on macOS too (`[#24](https://github.com/jpowersdev/effect-agent/issues/24)`): track descendant command process groups while sessions run (with PGID-reuse safety checks before signalling) and combine that with a `ps -E` sweep for processes carrying `EFFECT_AGENT_PROCESS`.

## 0.12.1

### Patch Changes

- [#36](https://github.com/jpowersdev/effect-agent/pull/36) [`7c05188`](https://github.com/jpowersdev/effect-agent/commit/7c05188023e8c6a5869f4d239023d8eecfa75d00) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Bump `@anthropic-ai/claude-agent-sdk` from `0.3.312` to `0.3.346` (Claude Code `2.1.346`).

- [#36](https://github.com/jpowersdev/effect-agent/pull/36) [`fd43bd1`](https://github.com/jpowersdev/effect-agent/commit/fd43bd16b2eec87de225f90cd40c3d2ac010a483) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Update Codex protocol conformance to `codex-cli 0.177.4` and classify its new error kinds (`apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`, and `organizationSpendLimitExceeded` as `SpendCapReached` with `capUsd: null`; `policyCapacityUnavailable` as `Throttled`).

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`e73f8a3`](https://github.com/jpowersdev/effect-agent/commit/e73f8a38071b8e1f3e9926c6e234c37b5b0f5732) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Keep custom `CLAUDE_CONFIG_DIR` authoritative in `ClaudeAgent.history` and `sessionExists` without falling back to host SDK lookups, and extract `usage.output_tokens_details.thinking_tokens` into `reasoningTokens`.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`122fe71`](https://github.com/jpowersdev/effect-agent/commit/122fe718ce05b7d0abd7664df4736e4477116bcf) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Prevent `ClaudeReplay.endInput` from replaying unsubmitted recorded turns, and record callback indices on hook lines so replay dispatches each `PreToolUse` callback once.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`995b6e3`](https://github.com/jpowersdev/effect-agent/commit/995b6e3f78c938e2e0adec5dcc26c28a42ff3f86) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Fall back to a short `/tmp` directory (`0o700`) in `CodexHooks.serve` when `TMPDIR` exceeds the Unix domain socket path limit.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`ba64a34`](https://github.com/jpowersdev/effect-agent/commit/ba64a34bb73e57cd8fc56a95ea24c04addaed135) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Fix Codex session lifecycle and accounting bugs:
  
  - Emit `MessageDropped` when queued messages are discarded at `spendCapUsd` or on failed/invalid `turn/start`.
  - Guard malformed `turn/started`, `turn/completed`, and `turn/start` payloads instead of crashing the session actor.
  - Close per-session child scopes (hook relay, actor, recording claim) when `end()` completes.
  - Record unexpected `exit` frames after draining stdout in `CodexAppServer`.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`ab4513d`](https://github.com/jpowersdev/effect-agent/commit/ab4513d2682ca4cdf37957e14005e09f13c8767a) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Attach an optional per-delivery token (`deliveryId`) to `HookRequest` and `HookResponse`, and rotate `HookBridge`'s active hook ID on reassignment to a different client so stale hook answers are ignored for both current and older clients.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`db746b3`](https://github.com/jpowersdev/effect-agent/commit/db746b373faac24dc438802b3b32ea2c82978f1c) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Harden detached host recovery and deduplication:
  
  - Persist recovered `TurnEnded(Interrupted)` entries when resuming an event log after a host crash so `awaitTurn` and `awaitMessage` settle across subsequent resumes.
  - Make `TurnTracker.expect` idempotent when `MessageLanded` arrives before `log.sent`.
  - Keep in-flight request IDs out of `makeOnce` cache eviction.
  - Resolve relative host `dir` paths once in `DetachedAgent.layer`.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`d3887dc`](https://github.com/jpowersdev/effect-agent/commit/d3887dc3c7439af74fa679b9da7e9f40ca6313e5) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Serialize detached session ownership across host startup and client-side stale-file cleanup so concurrent resumes or `listHosts`/`attach` cannot race on event logs or unlink a replacement host's socket.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`df8a140`](https://github.com/jpowersdev/effect-agent/commit/df8a140e581121105fe1a192583685b3ce76d96a) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Escalate `ProcessTree.kill` `SIGKILL` only to PIDs confirmed by a fresh `/proc` marker scan (plus the process group) rather than unioning previously-seen PIDs that may have been recycled.

- [#34](https://github.com/jpowersdev/effect-agent/pull/34) [`e43aaf1`](https://github.com/jpowersdev/effect-agent/commit/e43aaf1763c3b856dacc5ea8cc7406e70f5d5d7f) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Resolve `Worktree` default base from the main checkout as a branch name or concrete commit SHA (never literal `HEAD`) so detached commits aren't treated as merged when `origin/HEAD` is absent, and diff `git worktree list` before/after `Worktree.prune` so locked offline worktrees aren't reported as pruned.

## 0.12.0

### Minor Changes

- [#31](https://github.com/jpowersdev/effect-agent/pull/31) [`2869881`](https://github.com/jpowersdev/effect-agent/commit/286988193ca48bf1f05a67a564dba58e749baeda) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Add Antigravity (`agy acp`) as a provider under `@jpowersdev/effect-agent/antigravity`, exporting `AntigravityAgent` (including `AntigravityPricing`), `AntigravityAcp`, and `AntigravityReplay`, plus detached host support (`provider: "antigravity"`).
  
  Supports turns, streaming (`TextDelta` / `ThinkingDelta`), steering, queueing, interruption, resume, fork, history (`session/load`), status (`agy usage --json`), spend caps, watchdog stall detection, and per-session MCP/tool isolation via a scoped `--gemini-dir` hook relay. Features ACP cannot express faithfully (`RunOptions.outputSchema` and `RunOptions.hooks`) fail `open` with a typed `AgentError`.

## 0.11.0

### Minor Changes

- [#29](https://github.com/jpowersdev/effect-agent/pull/29) [`725a33f`](https://github.com/jpowersdev/effect-agent/commit/725a33ff4a4b8603dc23f1261e9f0403350b9984) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Add `RunOptions.stream`, and two events it turns on: `TextDelta`, a piece of the answer as the model writes it, and `ThinkingDelta`, a piece of its reasoning. Each has `turnId`, `key` (the block it belongs to), `text` (the new piece only) and `raw`. The deltas with one `key`, joined in order, are one block, and the whole block still follows as the `Text` event, which now has that `key` too, so a consumer can replace what the deltas built with it. Open a session with `stream: { text: true, thinking: true }`, or either one.
  
  It is off by default: there is an event for every few words, and without `stream` the same frames are `Heartbeat`s at most once a second, as before. On Claude it sets the SDK's `includePartialMessages` and maps `stream_event` frames (`text_delta`, `thinking_delta`, and text a block starts with). On Codex it maps `item/agentMessage/delta`, `item/reasoning/summaryTextDelta` and `item/reasoning/textDelta`, which were heartbeats. `capabilities.stream` says whether a provider can. Detached sessions stream too; a host from a release before 0.11.0 ignores `stream` and sends only the `Text`.
  
  If you match on every `AgentEvent` exhaustively, add cases for `TextDelta` and `ThinkingDelta`. They only occur on sessions opened with `stream`.

## 0.10.0

### Minor Changes

- [#28](https://github.com/jpowersdev/effect-agent/pull/28) [`e347fdd`](https://github.com/jpowersdev/effect-agent/commit/e347fddc299601ac1dad3edbbd4458c002e49e67) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Add `RunOptions.fork`: with `resume`, `fork: true` goes on with a copy of that session under a new id and leaves the original untouched, so one session can be resumed later or forked many times. `AgentSession.sessionId` and `SessionStarted` report the new id. On Claude it is the SDK's `forkSession`; on Codex, `thread/fork` in place of `thread/resume`, with the same thread overrides. `fork` without `resume` fails `open` with an `AgentError`, and forking a session the provider has no record of fails with `SessionNotFound` naming that session. `capabilities.fork` says whether a provider can. Detached sessions fork too; a host from a release before 0.10.0 doesn't know `fork`, and `open` fails rather than let it write to the session you meant to copy.

- [#28](https://github.com/jpowersdev/effect-agent/pull/28) [`a78eee4`](https://github.com/jpowersdev/effect-agent/commit/a78eee47f1cc0a9da7573d14a54044fa288d2237) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Files, paths, environment variables and random ids now go through Effect's services (`FileSystem`, `Path`, `Config`, `SecureRandom`) instead of Node's built-in modules. The Node calls Effect has no service for (the process the Claude SDK spawns, a detached host, the host's synchronous event log, the Codex hook relay's socket) are in one internal module.
  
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

- [#28](https://github.com/jpowersdev/effect-agent/pull/28) [`a78eee4`](https://github.com/jpowersdev/effect-agent/commit/a78eee47f1cc0a9da7573d14a54044fa288d2237) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Changes that came with a strict lint ruleset (oxlint with the Effect rules):
  
  - **Breaking: service keys** are now `@jpowersdev/effect-agent/<module>` (`Agent`, `Launcher`, `ClaudeSdk`, `CodexAppServer`, `AgentHosts`). This matters only if two copies of the library are loaded, or if you looked a service up by its key string.
  - **Breaking (types): the error classes carry a brand** (`AgentError`, `SessionNotFound`, `SessionClosed`, `ConnectionLost`, the turn failures, `ClaudeSdkError`, `CodexRpcError`, `EventsTrimmed`, `HostFailed`), so a plain object with the same fields is no longer assignable to one. Build them with `new` or `make`, as before.
  - **Numbers in schemas are `Schema.Finite`**: `NaN` and the infinities no longer decode or encode (JSON could not carry them anyway). This covers `spendCapUsd`, usage and cost, retry and stall fields, pids and sequence numbers.
  - `HostSpec`'s Codex `config` is typed as JSON (`Schema.Json`), as `CodexAgent`'s already was, where it was `unknown`.
  - `Watchdog.Supervisor` takes the error type of its `interrupt` and `turnEnded` effects as a parameter (default `unknown`, as before), and `Watchdog.supervise` is generic in it.
  - `DetachedAgent.sessionId` is a function declaration rather than an alias of `SessionId.make`; it takes and returns the same.

- [#28](https://github.com/jpowersdev/effect-agent/pull/28) [`bf02ff2`](https://github.com/jpowersdev/effect-agent/commit/bf02ff268fd7b5be7cf402174a2ae7beb4a69e30) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Add `RunOptions.outputSchema`: a JSON Schema every turn of the session answers in. A turn that succeeds carries the parsed answer as `TurnSucceeded.structured` (also on `TurnEnded.outcome`), with `finalText` the same answer as JSON text. A turn that ends without an answer in the schema fails with the new `StructuredOutputFailed`, a member of `TurnFailure`: on Claude when Claude Code gives up asking (`error_max_structured_output_retries`) or lets the turn end without one, on Codex when the final message isn't JSON. The schema is the session's rather than a turn's, because Claude Code takes it once, when it starts (the SDK's `outputFormat`); Codex is sent the same one on every `turn/start`. It isn't stored with the session, so a resume or fork can pass a different one. `capabilities.structuredOutput` says whether a provider can. Detached sessions take it too; `open` fails against a host from a release before 0.10.0, which would drop it.
  
  If you match on every `TurnFailure` member exhaustively, add a case for `StructuredOutputFailed`. It only occurs on sessions opened with `outputSchema`.

- [#28](https://github.com/jpowersdev/effect-agent/pull/28) [`44e4a4d`](https://github.com/jpowersdev/effect-agent/commit/44e4a4d348acdd829577f8aa5d51debc2429c42d) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Add `Worktree`: make a git worktree for a session under `~/.effect-agent/worktrees/<project>/<name>`, list every worktree a repository has with what would be lost by deleting it (uncommitted changes, unpushed commits, whether it is merged or squash-merged into the base branch, last commit time), remove one on request (refused when work would be lost unless forced) and prune the records of worktrees whose folders are gone. Nothing is ever removed automatically.

### Patch Changes

- [#26](https://github.com/jpowersdev/effect-agent/pull/26) [`5c5f9e2`](https://github.com/jpowersdev/effect-agent/commit/5c5f9e284eab009a435baa6b725eef845a70ee19) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Update `CodexAgent.defaultPrices` to OpenAI's prices as of 2026-12-07.

## 0.9.0

### Minor Changes

- [#22](https://github.com/jpowersdev/effect-agent/pull/22) [`a58ea34`](https://github.com/jpowersdev/effect-agent/commit/a58ea34bbab559b77be398f02308f7c3e7235df2) Thanks [@jpowersdev](https://github.com/jpowersdev)! - `ClaudeAgentOptions.permissionMode: "settings"` passes no permission mode, so the settings files decide, as they do for `claude -p`: their `permissions.defaultMode` applies (`acceptEdits`, `bypassPermissions`, ...), and with none, a tool no rule (or `allowedTools`) allows is denied, since nobody is there to ask. Use it to run an agent under a machine's own Claude Code setup. `bypassPermissions` stays the default; `disable`, `mcp` and `beforeTool` refusals hold in every mode. `HostSpec` takes it too.

## 0.8.0

### Minor Changes

- [#20](https://github.com/jpowersdev/effect-agent/pull/20) [`003432b`](https://github.com/jpowersdev/effect-agent/commit/003432b4d3cd0899be20e8369853d7572211f38a) Thanks [@jpowersdev](https://github.com/jpowersdev)! - A session's own MCP servers, per-provider permissions, and Codex prices shipped with the library.
  
  **`RunOptions.mcpServers`** adds MCP servers for one session, as a task's own server with its own token:
  
  ```ts
  agent.open({
    cwd,
    mcpServers: { task_tools: { type: "http", url, headers: { Authorization: `Bearer ${taskToken}` } } }
  })
  ```
  
  - HTTP (`url`, `headers`) or stdio (`command`, `args`, `env`). Claude gets them as the SDK's `mcpServers`; Codex as the thread's `mcp_servers`.
  - Without `mcp` they are the only servers and every tool on them can be called. With `mcp` they load beside the machine's servers, and `mcp.allow` checks their calls too.
  - `open` fails for a name the provider would rewrite, so a glob can always match it: outside `[A-Za-z0-9_]` on Codex (`-` included), outside `[A-Za-z0-9_-]` on Claude.
  - They travel to a detached session's host with the rest of `RunSettings`.
  
  **Permissions, per provider.**
  
  - `ClaudeAgentOptions.permissionMode`: `"bypassPermissions"` (the default, as before) or `"dontAsk"`, which runs only what a permission rule allows and denies the rest; `ClaudeAgentOptions.allowedTools` takes the rules (`Read`, `Bash(git log:*)`, `mcp__task_tools__progress`).
  - `CodexAgentOptions.sandbox` is a `CodexSandbox`: `{ mode: "danger-full-access" }` (as when omitted, the default as before), or `{ mode: "workspace-write" | "read-only", mcpServerTools: "approve" }`. Approvals stay `never`.
    - In a sandbox Codex asks to approve every MCP call, so a sandbox approves the tools of a session's `mcpServers` (`default_tools_approval_mode = "approve"`, with `mcp.allow` still their check), and has to say so: the types won't take a sandbox without `mcpServerTools: "approve"`, or the field without a sandbox, where Codex asks for no approval. `HostSpec` decodes it with the same Schema.
    - A server in `config.toml` is callable in a sandbox only if its own config approves its tools.
  - Both are in `HostSpec`'s `claude` and `codex` options, so detached sessions take them too.
  
  **Codex prices.** **Breaking:** `CodexAgentOptions.pricing` and `HostSpec`'s `codex.pricing` are gone. Codex costs are estimated from `CodexAgent.CodexPricing`, a `Context.Reference` read when a session opens, which defaults to `CodexAgent.defaultPrices`: OpenAI's standard-tier text-token rates on `CodexAgent.defaultPricesAsOf`, with no `"*"` entry.
  
  ```ts
  // Before
  CodexAgent.layer({ pricing: table })
  // After: for a session, or a whole program
  Effect.provideService(program, CodexAgent.CodexPricing, table)
  // or beside the layer
  Layer.merge(CodexAgent.layer(), Layer.succeed(CodexAgent.CodexPricing, table))
  ```
  
  - Every Codex cost is an estimate (`Cost.source: "estimated"`), and Codex's `capabilities.cost` and `capabilities.spendCap` are now always `"estimated"`, not `"none"` without a table. A turn on a model the table has now reports a cost where it reported `null`.
  - A model the table doesn't have is unpriced: its turns report no cost and `spendCapUsd` is refused for it, as before for a model missing from a table you supplied.
  - A detached session's client reads `CodexPricing` and sends it to the host.
  - `node scripts/codex-pricing.ts` refreshes the table from OpenAI's pricing page (`--check` reports whether it would change); the `Codex prices` workflow runs it weekly and opens a PR when a price changes.
  
  The docs on MCP names are corrected: Codex rewrites `-` to `_` in server and tool names (Claude keeps it), and adds a hash to servers whose rewritten names collide.

## 0.7.0

### Minor Changes

- [#18](https://github.com/jpowersdev/effect-agent/pull/18) [`f26f2e7`](https://github.com/jpowersdev/effect-agent/commit/f26f2e773dd45712e91ad6b8036c13f57c678b38) Thanks [@jpowersdev](https://github.com/jpowersdev)! - `Hooks.beforeTool` can refuse a tool call: return `refuseTool(reason)`, and the tool doesn't run, and the model gets the reason as its result.
  
  ```ts
  agent.open({
    cwd,
    hooks: {
      beforeTool: () => Ref.get(paused).pipe(Effect.map((on) => (on ? refuseTool("The board is paused; stop here.") : Option.none())))
    }
  })
  ```
  
  - **It holds with permissions bypassed**, as every session runs, for built-in tools and MCP tools alike: Claude's Bash, Write and the rest, Codex's commands and `apply_patch`. On Claude it is PreToolUse's deny; on Codex, the same deny from the hook relay `beforeTool` already went through, so it costs nothing more.
  - **It fails open**, as hooks do: a hook that fails or times out, or on a detached session has no client to answer it, refuses nothing.
  - **It stops a call before it starts.** A command already running, in the background too, runs on.
  - **Detached sessions** carry the refusal from the client to the host. `capabilities.refuseTool` says whether a session can refuse. A host from a release before 0.7.0 can't: it takes the reason as text to add, and the tool runs.
  - `BeforeToolResult`, `ToolRefusal` and `isToolRefusal` are exported with it. Code whose `beforeTool` returns an `Option` is unchanged.

## 0.6.0

### Minor Changes

- [#16](https://github.com/jpowersdev/effect-agent/pull/16) [`154c259`](https://github.com/jpowersdev/effect-agent/commit/154c25995aa4cccaaa83656a3657fc0d2a40895a) Thanks [@jpowersdev](https://github.com/jpowersdev)! - `RunOptions.mcp` lets a session use the MCP servers and claude.ai connectors already set up on the machine, limited by globs:
  
  ```ts
  agent.open({
    cwd,
    mcp: {
      allow: ["claude_ai_Slack/slack_{read,search}_*", "claude_ai_Notion/notion-{search,fetch}"],
      deny: ["*/*{send,reply,delete,trash}*"]
    }
  })
  ```
  
  Without `mcp`, nothing changes: a session loads no MCP servers, no claude.ai connectors and no ChatGPT apps, as before.
  
  With it, the session loads its provider's own MCP config (on Claude, the account's claude.ai connectors too), and every call to an MCP tool is checked in the session's own process, before it reaches the server: for a detached session, that's its host. A call is refused unless its name matches an `allow` glob and no `deny` glob, and the model gets the reason as the tool's result ("is not in mcp.allow", or "matches mcp.deny pattern …"). The check holds with permissions bypassed, as every session runs, and covers Claude's subagents and Codex's code mode.
  
  - **Names are `server/tool`**: the provider's `mcp__<server>__<tool>`, split at the first `__`, with every character outside `[A-Za-z0-9_-]` already `_`. A claude.ai connector's server is `claude_ai_<Name>`, as `claude_ai_Slack` or `claude_ai_Google_Calendar`. A name with another `__`, which could belong to another server, must pass under every reading.
  - **Globs are `effect/Glob`'s**: `*` stays within the server or the tool, and `{a,b}` is either. Matching is case-sensitive.
  - **`allow: []`** loads the servers, but nothing can be called.
  - **MCP resources are always refused**: Claude's `ReadMcpResourceTool` and its listing tools are removed, and Codex's `read_mcp_resource` and its listing tools are refused. They name the server in their input, so `allow` can't cover them.
  - **Built-in tools are unaffected**: `disable.tools` still governs them. The model may still see a refused MCP tool.
  - **On Codex** the check is a hook, so `mcp` costs what `disable.askUser` does: the first `open` per layer starts an extra `codex app-server`, and each MCP call starts a short-lived process of your runtime. `open` fails where hooks can't run, and a detached session's host doesn't retry without them. claude.ai connectors are Claude's, and ChatGPT apps stay off.
  
  Codex 0.162.1 still loads the MCP servers in its `config.toml` in a session without `mcp`. It ignores `mcp_servers` in thread config and in `-c` flags, even `enabled = false` there, so the `mcp_servers: {}` that effect-agent has always set never turned them off. This release doesn't change that, and the docs no longer claim otherwise. On Codex, `mcp: { allow: [] }` refuses every MCP call.

## 0.5.0

### Minor Changes

- [#14](https://github.com/jpowersdev/effect-agent/pull/14) [`b36da0b`](https://github.com/jpowersdev/effect-agent/commit/b36da0b6f8b9b799646060e1babc11d711212b4b) Thanks [@jpowersdev](https://github.com/jpowersdev)! - `disable.askUser` now stops Codex's asynchronous ask-the-user tools, not just `request_user_input`.
  
  On the gpt-6 family, Codex's catalog offers `request_user_input_async`. It returned `{"accepted":true}` and the turn carried on, so the question went nowhere, and it reached `Text` as if the agent had said it. No Codex switch removes it, so a call is now refused, and the session's instructions tell the model not to ask. The model still sees the tool. Its sibling `send_message_to_user_async`, which Codex offers only with a feature on, is switched off and refused too.
  
  This makes `disable.askUser` depend on hooks on Codex, as `disable.subagents` already does:
  
  - The first `open` per layer starts an extra `codex app-server`, about 250 ms here. A refusal runs no process unless the tool is called.
  - `open` now fails where a managed policy stops hooks, or where `CodexAgent.layer({ config })` would, for a session that sets `disable.askUser`. That includes a detached session, whose host otherwise opens without hooks. A session that can't accept this has to leave `askUser` unset, and the model may then ask questions that go nowhere.

## 0.4.0

### Minor Changes

- [#11](https://github.com/jpowersdev/effect-agent/pull/11) [`974dc1c`](https://github.com/jpowersdev/effect-agent/commit/974dc1ce786ad12961d268492369daa6c2702df2) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Codex now has hooks, and enforces `disable`, as Claude does.
  
  - `RunOptions.hooks` work on Codex, locally and on detached sessions, through its command hooks. `capabilities.hooks` is `true`. The first `open` with hooks or refused tools, per layer, starts an extra `codex app-server`, and each hook call starts a short-lived process of your runtime. With `features.hooks` off in Codex's config they still run and the user's hooks stay off, as on Claude with `disableAllHooks`. `open` fails if a managed policy stops them, or if `CodexAgent.layer`'s `config` would (`features.hooks` false, or any `hooks` key); a detached session whose `open` passed no hooks then opens without them, and `attach` with hooks fails.
  - `disable.subagents` is enforced: a call to a multi-agent tool of either generation is refused. Codex's switches are set too, but current models select the tools regardless, so the model may still see them. `capabilities.disable.subagents` is `true`.
  - `disable.tools` takes any tool name. A tool with no switch, such as `apply_patch`, used to fail `open`; it's now refused when called. `capabilities.disable.tools` is `"any"`.
  - `CodexAppServer.connect` takes `args`, added after the layer's.

## 0.3.0

### Minor Changes

- [#9](https://github.com/jpowersdev/effect-agent/pull/9) [`2721a44`](https://github.com/jpowersdev/effect-agent/commit/2721a44e4def13a96de53159d9288e2379484c0d) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Split the core into one module per concept, matching the vocabulary on the getting-started page: `AgentSession` (`AgentSession`, `SessionId` and the session errors), `Message` (`MessageId`, `Input`, `SteerOutcome`), `Turn` (`TurnId`, `TurnSucceeded`, the `TurnFailure` errors, `TurnOutcome`), `Usage` (`TokenUsage`, `Cost`) and `UsageLimit` (`LimitWindow`, `LimitWindowStatus`). `Domain` is gone, and `AgentError` now holds only `AgentError`. Everything is still exported flat from `@jpowersdev/effect-agent`, so imports don't change, except that `DurationInput` and `EnvOverrides` are no longer exported: they only carried `RunSettings` and `HostSpec` across a process boundary.

- [#9](https://github.com/jpowersdev/effect-agent/pull/9) [`6cae7de`](https://github.com/jpowersdev/effect-agent/commit/6cae7de8ca6fad13177653554de8be1eb4e2f7db) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Rename `RemoteAgent` to `DetachedAgent`. "Remote" read as hosting on another machine; the sessions are local processes detached from the one that opened them, which `onScopeClose: "detach"` already called them. `RemoteAgentOptions` is now `DetachedAgentOptions` and `RemoteSession` is now `DetachedSession`. The behavior is unchanged, and there is no alias for the old names: replace `RemoteAgent` with `DetachedAgent` in imports from `@jpowersdev/effect-agent/host`.

## 0.2.0

### Minor Changes

- [#5](https://github.com/jpowersdev/effect-agent/pull/5) [`903a728`](https://github.com/jpowersdev/effect-agent/commit/903a72887779dd79bad39c7678e497bf93d2706c) Thanks [@jpowersdev](https://github.com/jpowersdev)! - Fixes from a review of the layering, plus one session runtime for both providers.
  
  Fixes:
  
  - A host run under `NodeRuntime.runMain` now closes its session on SIGTERM. Before, the agent process could outlive the host, and the events file got no end line.
  - A Codex session no longer hangs when app-server writes a line that isn't a JSON-RPC object, or a response with `error: null`.
  - A Codex `status` or `history` call during a recorded session no longer wipes the recording.
  - A bug while reading Claude Code frames now ends the session with an error and stops the CLI. Before, it looked like a clean exit and left the CLI running.
  - A Claude stall whose interrupt hangs is still killed after the grace period.
  - A stalled Codex `turn/start` no longer blocks `send`, `steer` and `interrupt`; every app-server request has a timeout.
  - Claude hooks run with the session's context (logger, tracer), not under the span of the `open` that started the session.
  - Long sessions no longer keep every turn's bookkeeping. A host still answers `awaitTurn` and `awaitMessage` for any turn, from its events file once a turn is older than the last 10 000 (with `persistEvents: false`, an older one fails at once).
  - The Codex session's shutdown is reliable: app-server dying, the watchdog's kill, an unanswered `turn/start`, closing the scope and concurrent `end` calls no longer leave a caller waiting forever, report a clean end after a failure, or start a turn alongside another.
  - `ProcessTree.kill` stops processes started while it is stopping their parents, and sends each process one SIGTERM.
  - A remote session that ended keeps failing with `SessionClosed` (and `end` keeps succeeding) after its host exits, instead of `ConnectionLost`.
  
  Changes:
  
  - `SessionClosed` and `ConnectionLost` errors. Calls on a session that has ended, or a detached remote handle, fail with `SessionClosed`. A remote client that loses its host fails with `ConnectionLost`. Before, both were `AgentError`. `AgentSession` calls fail with `SessionError` (`AgentError | SessionClosed | ConnectionLost`).
  - `end` behaves the same for both providers: on a session that died, it fails with what ended it. Codex used to succeed.
  - Both providers treat the same environment variables as nesting markers. Codex no longer strips every `CLAUDE_CODE_*` variable, only the markers and Claude Code's login token (`CLAUDE_CODE_OAUTH_TOKEN`), which it would otherwise pass to every command it runs.
  - `RunSettings` is the Schema for `RunOptions` without hooks. `HostSpec.RunSpec`, `DurationSpec` and `EnvSpec` are now that Schema and its parts, and `HostSpec.fromRunOptions`/`toRunOptions` are gone (use `settingsOf`).
  - `Watchdog.supervise`, `Launcher.prepareWithFallback`, `ProcessTree.isAlive` and `ProcessTree.signal` are new.
  - `CodexEvents` and `Host` are no longer exported from the barrels. They were internal and exported only for the tests.
  - `CodexAppServer`'s `record` option no longer needs a `FileSystem` service.
  - A `RemoteAgent` client loads only the provider it uses.
  - Both providers give `status` and requests to app-server 60 seconds to answer (Claude's `status` had 30).
  - `RunSettings` encodes an infinite duration as `"Infinity"`, so it survives JSON.
  - Hosts and clients should run the same version: a host's RPC errors now include `SessionClosed` and `ConnectionLost`, which a 0.1 client can't decode. Stop hosts started by 0.1 before upgrading clients, or let them end.

## 0.1.1

### Patch Changes

- [`bec7019`](https://github.com/jpowersdev/effect-agent/commit/bec70196da80de9658fb5b6867ed60623a659b35) Thanks [@jpowersdev](https://github.com/jpowersdev)! - `RemoteAgent`: a call or subscription that writes to its host connection just as it drops now reconnects and resumes, instead of dying with a `SocketError`.
- Remote hooks: a hook call that times out is always decided, and logged, by the host. The client now stops a hook still running a second after `hookTimeout`, not at the same moment, so a busy host can no longer take the client's "nothing" as its answer and skip logging the timeout.
