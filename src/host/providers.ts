/**
 * The provider `Agent` layer for a `ProviderSpec`, imported when it is
 * built: a process that runs Codex sessions doesn't load the Claude SDK, and
 * the other way round.
 *
 * @internal
 */
import { Effect, FileSystem, Layer, type Path } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import type { Agent } from "../Agent.ts"
import type { ClaudeAgentOptions } from "../claude/ClaudeAgent.ts"
import type { ReplayedHook } from "../claude/ClaudeReplay.ts"
import * as Json from "../internal/json.ts"
import { type ClaudeOptionsSpec, type ProviderSpec, toDuration } from "./HostSpec.ts"

const claudeOptions = (spec: ClaudeOptionsSpec = {}): ClaudeAgentOptions => ({
  ...(spec.settingSources !== undefined && { settingSources: spec.settingSources }),
  ...(spec.pathToClaudeCodeExecutable !== undefined && { pathToClaudeCodeExecutable: spec.pathToClaudeCodeExecutable }),
  ...(spec.permissionMode !== undefined && { permissionMode: spec.permissionMode }),
  ...(spec.allowedTools !== undefined && { allowedTools: spec.allowedTools }),
  ...(spec.model !== undefined && { model: spec.model }),
  ...(spec.checkResume !== undefined && { checkResume: spec.checkResume }),
  ...(spec.env !== undefined && { env: spec.env }),
  ...(spec.backgroundTasks !== undefined && { backgroundTasks: spec.backgroundTasks }),
  ...(spec.stallGrace !== undefined && { stallGrace: toDuration(spec.stallGrace) })
})

const claude = (spec: ProviderSpec) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const [ClaudeAgent, ClaudeReplay, ClaudeSdk] = yield* Effect.all(
      [
        Effect.promise(() => import("../claude/ClaudeAgent.ts")),
        Effect.promise(() => import("../claude/ClaudeReplay.ts")),
        Effect.promise(() => import("../claude/ClaudeSdk.ts"))
      ],
      { concurrency: "unbounded" }
    )
    const replay = spec.replay
    const hookLog = spec.replayHookLog
    const sdk = replay !== undefined
      ? ClaudeReplay.layerFile(replay, {
        ...(spec.replayKnownSessions !== undefined && { knownSessions: spec.replayKnownSessions }),
        ...(hookLog !== undefined && {
          onHook: (call: ReplayedHook) =>
            fs.writeFileString(hookLog, `${Json.stringify(call)}\n`, { flag: "a" }).pipe(Effect.orDie)
        })
      })
      : ClaudeSdk.layer()
    return ClaudeAgent.layer(claudeOptions(spec.claude)).pipe(Layer.provide(sdk))
  })

const codex = (spec: ProviderSpec) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const [CodexAgent, CodexAppServer, CodexReplay] = yield* Effect.all(
      [
        Effect.promise(() => import("../codex/CodexAgent.ts")),
        Effect.promise(() => import("../codex/CodexAppServer.ts")),
        Effect.promise(() => import("../codex/CodexReplay.ts"))
      ],
      { concurrency: "unbounded" }
    )
    const options = spec.codex ?? {}
    const replay = spec.replay
    const server = replay !== undefined
      // A recording that can't be read is a bug in the caller's setup.
      ? fs.readFileString(replay).pipe(Effect.orDie, Effect.map((text) => CodexReplay.layer(text)), Layer.unwrap)
      : CodexAppServer.layer({
        ...(options.codexPath !== undefined && { codexPath: options.codexPath }),
        ...(options.args !== undefined && { args: options.args }),
        ...(options.forceKillAfter !== undefined && { forceKillAfter: toDuration(options.forceKillAfter) })
      })
    return CodexAgent.layer({
      ...(options.config !== undefined && { config: options.config }),
      ...(options.env !== undefined && { env: options.env }),
      ...(options.stallGrace !== undefined && { stallGrace: toDuration(options.stallGrace) }),
      ...(options.sandbox !== undefined && { sandbox: options.sandbox })
    }).pipe(Layer.provide(server))
  })

const antigravity = (spec: ProviderSpec) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const [AntigravityAgent, AntigravityAcp, AntigravityReplay] = yield* Effect.all(
      [
        Effect.promise(() => import("../antigravity/AntigravityAgent.ts")),
        Effect.promise(() => import("../antigravity/AntigravityAcp.ts")),
        Effect.promise(() => import("../antigravity/AntigravityReplay.ts"))
      ],
      { concurrency: "unbounded" }
    )
    const options = spec.antigravity ?? {}
    const replay = spec.replay
    const server = replay !== undefined
      ? fs.readFileString(replay).pipe(Effect.orDie, Effect.map((text) => AntigravityReplay.layer(text)), Layer.unwrap)
      : AntigravityAcp.layer({
        ...(options.agyPath !== undefined && { agyPath: options.agyPath }),
        ...(options.args !== undefined && { args: options.args }),
        ...(options.forceKillAfter !== undefined && { forceKillAfter: toDuration(options.forceKillAfter) })
      })
    return AntigravityAgent.layer({
      ...(options.permissionMode !== undefined && { permissionMode: options.permissionMode }),
      ...(options.sandbox !== undefined && { sandbox: options.sandbox }),
      ...(options.mode !== undefined && { mode: options.mode }),
      ...(options.agent !== undefined && { agent: options.agent }),
      ...(options.addDirs !== undefined && { addDirs: options.addDirs }),
      ...(options.disableTelemetry !== undefined && { disableTelemetry: options.disableTelemetry }),
      ...(options.env !== undefined && { env: options.env }),
      ...(options.stallGrace !== undefined && { stallGrace: toDuration(options.stallGrace) })
    }).pipe(Layer.provide(server))
  })

/**
 * The real (or replayed) provider `Agent` layer for a spec, with no
 * `Launcher`. Codex and Antigravity spawn their servers through the platform's
 * `ChildProcessSpawner` (`NodeServices.layer`, `BunServices.layer`).
 *
 * @internal
 */
export const providerLayer = (
  spec: ProviderSpec
): Layer.Layer<Agent, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.unwrap(
    spec.provider === "claude" ? claude(spec) : spec.provider === "codex" ? codex(spec) : antigravity(spec)
  )
