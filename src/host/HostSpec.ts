/**
 * What a host process is started with, and where hosts live on disk.
 *
 * A `HostSpec` is everything needed to rebuild a provider layer and open one
 * session in another process, so it is plain data: provider-layer options
 * that serialize, `RunSettings` (`RunOptions` without hooks), and the host's
 * own settings. Durations are encoded as millis.
 *
 * @since 0.1.0
 */
import { Duration, Effect, FileSystem, type PlatformError, Schema, String as Str } from "effect"
import { RunSettings } from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import { SessionId, SessionNotFound } from "../AgentSession.ts"
import { CodexSandbox } from "../codex/CodexSandboxSchema.ts"
import * as Env from "../internal/env.ts"
import { tmpdir } from "../internal/node.ts"
import { DurationInput, EnvOverrides } from "../internal/schema.ts"

/**
 * A duration: `Duration` input text (`"30 seconds"`) or millis. Encoded as millis.
 *
 * @since 0.1.0
 * @category models
 */
export const DurationSpec = DurationInput
/**
 * @since 0.1.0
 * @category models
 */
export type DurationSpec = typeof DurationSpec.Type

/**
 * Environment overrides; encoded with `null` where `RunOptions.env` has `undefined` (removes the variable).
 *
 * @since 0.1.0
 * @category models
 */
export const EnvSpec = EnvOverrides
/**
 * @since 0.1.0
 * @category models
 */
export type EnvSpec = typeof EnvSpec.Type

/**
 * The serializable part of `ClaudeAgentOptions`.
 *
 * @since 0.1.0
 * @category models
 */
export const ClaudeOptionsSpec = Schema.Struct({
  settingSources: Schema.Literals(["user", "project", "local"]).pipe(Schema.Array, Schema.optionalKey),
  pathToClaudeCodeExecutable: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(Schema.Literals(["bypassPermissions", "dontAsk", "settings"])),
  allowedTools: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  model: Schema.optionalKey(Schema.String),
  checkResume: Schema.optionalKey(Schema.Boolean),
  env: Schema.optionalKey(EnvSpec),
  backgroundTasks: Schema.optionalKey(Schema.Boolean),
  stallGrace: Schema.optionalKey(DurationSpec)
})
/**
 * @since 0.1.0
 * @category models
 */
export type ClaudeOptionsSpec = typeof ClaudeOptionsSpec.Type

const ModelPrice = Schema.Struct({
  input: Schema.Finite,
  cachedInput: Schema.optionalKey(Schema.Finite),
  output: Schema.Finite,
  reasoning: Schema.optionalKey(Schema.Finite)
})

/**
 * `CodexAgentOptions` plus the serializable `CodexAppServer` options.
 *
 * @since 0.1.0
 * @category models
 */
export const CodexOptionsSpec = Schema.Struct({
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  env: Schema.optionalKey(EnvSpec),
  stallGrace: Schema.optionalKey(DurationSpec),
  sandbox: Schema.optionalKey(CodexSandbox),
  codexPath: Schema.optionalKey(Schema.String),
  args: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  forceKillAfter: Schema.optionalKey(DurationSpec)
})
/**
 * @since 0.1.0
 * @category models
 */
export type CodexOptionsSpec = typeof CodexOptionsSpec.Type

/**
 * `AntigravityAgentOptions` plus the serializable `AntigravityAcp` options.
 *
 * @since 0.12.0
 * @category models
 */
export const AntigravityOptionsSpec = Schema.Struct({
  permissionMode: Schema.optionalKey(Schema.Literals(["bypassPermissions", "dontAsk"])),
  sandbox: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(Schema.Literals(["default", "accept-edits", "auto", "plan"])),
  agent: Schema.optionalKey(Schema.String),
  addDirs: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  disableTelemetry: Schema.optionalKey(Schema.Boolean),
  env: Schema.optionalKey(EnvSpec),
  stallGrace: Schema.optionalKey(DurationSpec),
  agyPath: Schema.optionalKey(Schema.String),
  args: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  forceKillAfter: Schema.optionalKey(DurationSpec)
})
/**
 * @since 0.12.0
 * @category models
 */
export type AntigravityOptionsSpec = typeof AntigravityOptionsSpec.Type

/**
 * `RunOptions` without `hooks`: `RunSettings`.
 *
 * @since 0.1.0
 * @category models
 */
export const RunSpec = RunSettings
/**
 * @since 0.1.0
 * @category models
 */
export type RunSpec = RunSettings

/**
 * The provider a host runs a session with.
 *
 * @since 0.1.0
 * @category models
 */
export const Provider = Schema.Literals(["claude", "codex", "antigravity"])
/**
 * @since 0.1.0
 * @category models
 */
export type Provider = typeof Provider.Type

/**
 * Provider-layer settings shared by `DetachedAgent.layer` and the host.
 *
 * @since 0.1.0
 * @category models
 */
export const ProviderSpec = Schema.Struct({
  provider: Provider,
  claude: Schema.optionalKey(ClaudeOptionsSpec),
  codex: Schema.optionalKey(CodexOptionsSpec),
  antigravity: Schema.optionalKey(AntigravityOptionsSpec),
  /**
   * Tests: play back this recording (a fixture path) through the provider's
   * replay transport instead of running the CLI.
   */
  replay: Schema.optionalKey(Schema.String),
  /** Claude replays: `ClaudeReplay.ReplayOptions.knownSessions`. */
  replayKnownSessions: Schema.optionalKey(Schema.Union([Schema.Literal("all"), Schema.Array(Schema.String)])),
  /** Tests, Claude replays: append each replayed hook call (`ClaudeReplay.ReplayedHook`) to this file as a JSON line. */
  replayHookLog: Schema.optionalKey(Schema.String)
})
/**
 * @since 0.1.0
 * @category models
 */
export type ProviderSpec = typeof ProviderSpec.Type

/**
 * What a host process is started with: `ProviderSpec`, the session's `RunSpec`, and the host's own settings.
 *
 * @since 0.1.0
 * @category models
 */
export const HostSpec = Schema.Struct({
  ...ProviderSpec.fields,
  run: RunSpec,
  /** Codex: the client's `CodexAgent.CodexPricing` when it opened the session, provided to the host's `open`. */
  codexPricing: Schema.optionalKey(Schema.Record(Schema.String, ModelPrice)),
  /** Antigravity: the client's `AntigravityAgent.AntigravityPricing` when it opened the session, provided to the host's `open`. */
  antigravityPricing: Schema.optionalKey(Schema.Record(Schema.String, ModelPrice)),
  /** `open` passed hooks, so it fails if the provider can't run them. Otherwise the session opens without them, unless `run.disable` or `run.mcp` needs them. */
  hooks: Schema.optionalKey(Schema.Boolean),
  /** Where the socket, manifest and log go. */
  dir: Schema.String,
  /**
   * Events kept in memory for `subscribeFrom` (a ring buffer). With
   * `persistEvents` this is only a cache in front of the events file.
   * Default 50 000.
   */
  maxEvents: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)))),
  /** Append every event to `<dir>/<sessionId>.events.jsonl`. Default true. */
  persistEvents: Schema.optionalKey(Schema.Boolean),
  /** How long events files are kept after their host exits (for pruning at startup). Default 24 hours. */
  retainEvents: Schema.optionalKey(DurationSpec),
  /**
   * Internal, tests only: drop every client connection right before replying
   * to the first call of each of these RPCs (after the host has acted on it).
   *
   * @internal
   */
  testDropBeforeReply: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  /**
   * Internal, tests only: serve the `TestInvokeHook` RPC.
   *
   * @internal
   */
  testInvokeHook: Schema.optionalKey(Schema.Boolean),
  /** End an idle session no client has been attached to for this long. Default 30 minutes. */
  orphanTimeout: Schema.optionalKey(DurationSpec),
  /** How long to keep serving after the session ends, for clients to read the last events. Default 5 seconds. */
  linger: Schema.optionalKey(DurationSpec)
})
/**
 * @since 0.1.0
 * @category models
 */
export type HostSpec = typeof HostSpec.Type

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** `name` in `dir`. Hosts are reached over unix sockets, so paths here are POSIX ones. */
const inDir = (dir: string, name: string): string => (Str.endsWith("/")(dir) ? `${dir}${name}` : `${dir}/${name}`)

/**
 * `$XDG_RUNTIME_DIR/effect-agent`, or `<tmpdir>/effect-agent-<uid>`. The
 * variable is read through `Config`, so a `ConfigProvider` can supply it.
 *
 * @since 0.1.0
 * @category utils
 */
export const defaultDir: Effect.Effect<string> = Effect.map(
  Env.variable("XDG_RUNTIME_DIR"),
  (runtime) =>
    runtime !== undefined && runtime !== ""
      ? inDir(runtime, "effect-agent")
      : inDir(tmpdir(), `effect-agent-${process.getuid?.() ?? "user"}`)
)

/**
 * Create `dir` (mode 0700), or make an existing one 0700: it holds sockets and full transcripts.
 *
 * @internal
 */
export const ensureDir = (dir: string): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
    const info = yield* fs.stat(dir)
    if ((info.mode & 0o077) !== 0) yield* fs.chmod(dir, 0o700)
  })

/**
 * Why `sessionId` cannot safely name a file in a host directory, or null.
 *
 * @internal
 */
export const sessionIdProblem = (sessionId: string): string | null => {
  if (sessionId === "" || sessionId === "." || sessionId === "..") {
    return "sessionId must be a non-empty file-safe identifier"
  }
  if (Str.includes("/")(sessionId) || Str.includes("\\")(sessionId) || Str.includes("\0")(sessionId)) {
    return "sessionId must not contain path separators or NUL bytes"
  }
  return null
}

/**
 * The session's unix socket in `dir`.
 *
 * @since 0.1.0
 * @category utils
 */
export const socketPath = (dir: string, sessionId: string): string => inDir(dir, `${sessionId}.sock`)
/**
 * The session's `Manifest` file in `dir`.
 *
 * @since 0.1.0
 * @category utils
 */
export const manifestPath = (dir: string, sessionId: string): string => inDir(dir, `${sessionId}.json`)
/**
 * The session's host log in `dir`.
 *
 * @since 0.1.0
 * @category utils
 */
export const logPath = (dir: string, sessionId: string): string => inDir(dir, `${sessionId}.log`)
/**
 * The session's events file in `dir`.
 *
 * @since 0.1.0
 * @category utils
 */
export const eventsPath = (dir: string, sessionId: string): string => inDir(dir, `${sessionId}.events.jsonl`)

/**
 * What a running host records in `<dir>/<sessionId>.json`, for `attach` and `list` to find it.
 *
 * @since 0.1.0
 * @category models
 */
export const Manifest = Schema.Struct({
  sessionId: SessionId,
  provider: Provider,
  socket: Schema.String,
  /** The host process's pid. */
  pid: Schema.Finite,
  cwd: Schema.String,
  startedAt: Schema.DateTimeUtcFromMillis
})
/**
 * @since 0.1.0
 * @category models
 */
export type Manifest = typeof Manifest.Type

// ---------------------------------------------------------------------------
// Readiness: one JSON line on the host's stdout
// ---------------------------------------------------------------------------

/**
 * The host opened its session and is serving it on `socket`.
 *
 * @internal
 */
export const Ready = Schema.TaggedStruct("Ready", {
  sessionId: SessionId,
  socket: Schema.String,
  pid: Schema.Finite
})

/**
 * The one line a host writes to stdout: `Ready`, or `Failed` with the error opening the session.
 *
 * @internal
 */
export const ReadyLine = Schema.Union([
  Ready,
  Schema.TaggedStruct("Failed", { error: Schema.Union([SessionNotFound, AgentError]) })
])
/** @internal */
export type ReadyLine = typeof ReadyLine.Type

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

/**
 * A validated `DurationSpec` as a `Duration`.
 *
 * @internal
 */
export const toDuration = (spec: DurationSpec): Duration.Duration => Duration.fromInputUnsafe(spec)
