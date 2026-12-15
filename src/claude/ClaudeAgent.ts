/**
 * `Agent` backed by Claude Code (`@anthropic-ai/claude-agent-sdk`).
 *
 * ```ts skip-type-checking
 * import { NodeServices } from "@effect/platform-node"
 * import { ClaudeAgent, ClaudeSdk } from "@jpowersdev/effect-agent/claude"
 * program.pipe(
 *   Effect.provide(ClaudeAgent.layer().pipe(Layer.provide(ClaudeSdk.layer()), Layer.provide(NodeServices.layer))),
 * )
 * ```
 *
 * The layer needs `FileSystem` and `Path`, which `NodeServices.layer` (or Bun's) provides.
 *
 * Turns are defined by the CLI's `command_lifecycle` frames: a turn starts
 * when one of our messages goes `started` while no turn is running (its
 * `TurnId` is that message's id) and ends at the next `result`. A message that
 * goes `started` while a turn is running has landed in it (`MessageLanded`).
 *
 * Each session's CLI is started through `Launcher` (if provided) in its own
 * process group; `pid` is that process. `SessionOptions.watchdog` interrupts a
 * turn that goes quiet, kills the process if the interrupt doesn't end it
 * within `watchdogGrace`, and ends the turn `Stalled` either way.
 * `SessionOptions.hooks` become SDK hooks (`sdkHooks`).
 *
 * `status` starts an idle CLI (no prompt) and reads `accountInfo()` and the
 * experimental usage API. `history` reads a stored transcript.
 *
 * The pure parts (`buildOptions`, `sdkHooks`, `frameEvents`, `step`,
 * `classifyOutcome`, `accountStatus`, `historyEvents`) are exported for testing.
 *
 * @since 0.1.0
 */
import type {
  AccountInfo,
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  McpServerConfig,
  Options as SdkOptions,
  SDKPartialAssistantMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKUserMessage,
  SessionMessage,
  SettingSource,
  SyncHookJSONOutput
} from "@anthropic-ai/claude-agent-sdk"
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  DateTime,
  type Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  pipe,
  Predicate,
  Record,
  Scope,
  Stream,
  String as Str,
  Tracer
} from "effect"
import { SecureRandom } from "effect/crypto"
import {
  type AccountStatus,
  Agent,
  type BeforeToolResult,
  type Capabilities,
  type Effort,
  type Hooks,
  isToolRefusal,
  type SessionOptions
} from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import type { AgentEvent } from "../AgentEvent.ts"
import { type AgentSession, SessionId, SessionNotFound } from "../AgentSession.ts"
import * as Env from "../internal/env.ts"
import * as Json from "../internal/json.ts"
import * as Mcp from "../internal/mcp.ts"
import { tmpdir } from "../internal/node.ts"
import * as Session from "../internal/session.ts"
import { oneLine } from "../internal/text.ts"
import * as Launcher from "../Launcher.ts"
import { MessageId, type MessageInput } from "../Message.ts"
import {
  AgentFailed,
  AuthFailed,
  ContextExhausted,
  Interrupted,
  ProcessKilled,
  SpendCapReached,
  Stalled,
  StructuredOutputFailed,
  Throttled,
  TurnId,
  type TurnOutcome,
  type TurnSucceeded,
  UsageLimited
} from "../Turn.ts"
import type { TokenUsage } from "../Usage.ts"
import type { LimitWindowKind, LimitWindowStatus } from "../UsageLimit.ts"
import * as ClaudeSdk from "./ClaudeSdk.ts"

/**
 * The `Capabilities.provider` name.
 *
 * @since 0.1.0
 * @category constants
 */
export const provider = "claude"

/**
 * @since 0.1.0
 * @category models
 */
export interface Options {
  /** Filesystem settings to load. Defaults to the CLI default (all sources, so project `CLAUDE.md` loads). MCP isolation holds regardless, unless `SessionOptions.mcp` is set. */
  readonly settingSources?: ReadonlyArray<SettingSource>
  /** Use this `claude` binary instead of the one bundled with the SDK. */
  readonly pathToClaudeCodeExecutable?: string
  /**
   * How tool calls are permitted. `bypassPermissions` (the default) runs every
   * tool that isn't disabled or refused. `dontAsk` runs only what a permission
   * rule allows, from `allowedTools` or the settings files
   * (`settingSources`), and denies the rest: nobody is there to ask.
   * `settings` passes no mode, so the settings files' `permissions.defaultMode`
   * decides, as for `claude -p`: with none, what a rule (or `allowedTools`)
   * doesn't allow is denied. `disable`, `mcp` and `beforeTool` refusals hold in
   * all three.
   */
  readonly permissionMode?: "bypassPermissions" | "dontAsk" | "settings"
  /**
   * Permission rules that allow a tool without asking, in Claude Code's
   * syntax: `Read`, `Bash(git log:*)`, `Edit(/repo/src/**)`,
   * `mcp__task__progress`. Matters unless `permissionMode` bypasses them.
   */
  readonly allowedTools?: ReadonlyArray<string>
  /** Model when `SessionOptions.model` is not set. */
  readonly model?: string
  /**
   * Check that a resumed session exists (`getSessionInfo`) before spawning.
   * Default true; the CLI's own "No conversation found" is still mapped to
   * `SessionNotFound` either way.
   */
  readonly checkResume?: boolean
  /**
   * Applied over the host environment for every process this layer starts
   * (sessions and `status`); `SessionOptions.env` applies on top. `undefined`
   * removes a variable, e.g. `{ CLAUDE_CONFIG_DIR: "/path" }` for another account.
   */
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * Whether the agent can run Bash commands and subagents in the background.
   * Default true, as in the CLI. `false` sets
   * `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`: Bash has no `run_in_background`,
   * so a wait (CI checks, a long build) blocks in the turn. Use it when each
   * turn is a whole job: the turn would end before work left in the background
   * finishes, and the agent would never hear back.
   */
  readonly backgroundTasks?: boolean
  /** Default for `SessionOptions.watchdog.grace` (10 seconds when neither is set). */
  readonly watchdogGrace?: Duration.Input
}

/** An untyped value's fields, to read as unknowns: an object's own, an array's by index, none for anything else. */
const record = (value: unknown): { readonly [key: string]: unknown } =>
  Predicate.isObject(value)
    ? value
    : Arr.isArray(value)
    ? Record.fromEntries(Arr.map(value, (item, i) => [String(i), item]))
    : {}

// ---------------------------------------------------------------------------
// SessionOptions -> SDK Options
// ---------------------------------------------------------------------------

/**
 * Variables a parent agent session sets that would make the child think it is nested.
 *
 * @internal
 */
export const nestingMarkers: ReadonlyArray<string> = Env.nestingMarkers

/**
 * The SDK replaces the child's environment with this, so it starts from the host's.
 *
 * @internal
 */
export const buildEnv = (
  host: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>> = {},
  /** False for a session with `SessionOptions.mcp`, which may use the claude.ai connectors. */
  isolateMcp = true
): Record<string, string> => ({
  ...Env.resolve(host, overrides),
  // MCP isolation: no claude.ai connectors, whatever the caller passed.
  ...(isolateMcp && { ENABLE_CLAUDEAI_MCP_SERVERS: "false" })
})

/**
 * `Effort` as the SDK's `EffortLevel`: `minimal` becomes `low`.
 *
 * @internal
 */
export const toEffortLevel = (effort: Effort): EffortLevel => (effort === "minimal" ? "low" : effort)

/**
 * `SessionOptions.disable` as the SDK's `disallowedTools`.
 *
 * @internal
 */
export const disallowedTools = (disable: SessionOptions["disable"], mcp?: SessionOptions["mcp"]): Array<string> => {
  const tools = new Set<string>()
  // MCP resources bypass `mcp.allow`; `mcpHooks` refuses them too, should this list go stale.
  if (mcp !== undefined) { for (const t of mcpResourceTools) tools.add(t) }
  if (disable?.askUser === true) tools.add("AskUserQuestion")
  // `Task` is the legacy name of `Agent`; `Workflow` runs multi-agent scripts.
  if (disable?.subagents === true) { for (const t of ["Agent", "Task", "Workflow"]) tools.add(t) }
  for (const t of disable?.tools ?? []) tools.add(t)
  return [...tools]
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/**
 * Runs a hook's effect for the SDK. The session passes `Effect.runPromiseWith`
 * of its own context, so hooks see the caller's services (logger, tracer).
 *
 * @internal
 */
export type RunHook = <A>(effect: Effect.Effect<A>, options: { readonly signal: AbortSignal }) => Promise<A>

/** Run a hook to completion; a failure, defect, throw or abort adds nothing. */
const runHook = (
  run: RunHook,
  hook: () => Effect.Effect<Option.Option<string>>,
  signal: AbortSignal
): Promise<string | undefined> =>
  run(
    Effect.suspend(hook).pipe(
      Effect.map((text) => (Option.isSome(text) && text.value !== "" ? text.value : undefined)),
      Effect.catchCause(() => Effect.undefined)
    ),
    { signal }
  ).catch(() => undefined)

/** `beforeTool` as PreToolUse's answer: a deny for a refusal, else its text as context. Fails open, as `runHook`. */
const runBeforeTool = (
  run: RunHook,
  hook: () => Effect.Effect<BeforeToolResult>,
  signal: AbortSignal
): Promise<SyncHookJSONOutput> =>
  run(
    Effect.suspend(hook).pipe(
      Effect.map((result): SyncHookJSONOutput =>
        isToolRefusal(result)
          ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: result.reason
            }
          }
          : addContext("PreToolUse", Option.isSome(result) && result.value !== "" ? result.value : undefined)
      ),
      Effect.catchCause(() => Effect.succeed({}))
    ),
    { signal }
  ).catch(() => ({}))

/**
 * Tool output as text for `afterTool`: Bash's stdout/stderr, content blocks, or JSON.
 *
 * @internal
 */
export const toolResponseText = (response: unknown): string => {
  if (typeof response === "string") return response
  if (Predicate.isObject(response)) {
    const r = response
    if (typeof r.stdout === "string" || typeof r.stderr === "string") {
      return pipe(
        [r.stdout, r.stderr],
        Arr.filter((x): x is string => typeof x === "string" && x !== ""),
        Arr.join("\n")
      )
    }
    if ("content" in r) return flattenToolContent(r.content)
  }
  return flattenToolContent(response)
}

type ContextEvent = "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "Stop"

const addContext = (hookEventName: ContextEvent, text: string | undefined): SyncHookJSONOutput =>
  text === undefined ? {} : ({ hookSpecificOutput: { hookEventName, additionalContext: text } })

const isHookFor = <E extends HookEvent>(
  input: HookInput,
  event: E
): input is Extract<HookInput, { readonly hook_event_name: E }> => input.hook_event_name === event

const matcher = <E extends HookEvent>(
  event: E,
  handle: (
    input: Extract<HookInput, { readonly hook_event_name: E }>,
    signal: AbortSignal
  ) => Promise<SyncHookJSONOutput>
): Array<HookCallbackMatcher> => [
  {
    hooks: [
      (input, _toolUseId, { signal }) => isHookFor(input, event) ? handle(input, signal) : Promise.resolve({})
    ]
  }
]

/**
 * `SessionOptions.hooks` as SDK hooks: `beforeTool` is PreToolUse (its refusal a
 * deny, which holds under `bypassPermissions`), `afterTool`
 * PostToolUse (and PostToolUseFailure, with `isError`), `beforeStop` Stop.
 * Text a hook returns goes back as `additionalContext`; for Stop the CLI then
 * keeps the turn going so the model can act on it.
 *
 * @internal
 */
export const sdkHooks = (hooks: Hooks, run: RunHook = Effect.runPromise): NonNullable<SdkOptions["hooks"]> => {
  const out: NonNullable<SdkOptions["hooks"]> = {}
  const { beforeTool, afterTool, beforeStop } = hooks
  if (beforeTool !== undefined) {
    out.PreToolUse = matcher(
      "PreToolUse",
      (input, signal) =>
        runBeforeTool(
          run,
          () => beforeTool({ callId: input.tool_use_id, name: input.tool_name, input: input.tool_input ?? {} }),
          signal
        )
    )
  }
  if (afterTool !== undefined) {
    out.PostToolUse = matcher("PostToolUse", (input, signal) =>
      runHook(
        run,
        () =>
          afterTool({
            callId: input.tool_use_id,
            name: input.tool_name,
            input: input.tool_input ?? {},
            output: toolResponseText(input.tool_response),
            isError: false
          }),
        signal
      ).then((text) => addContext("PostToolUse", text)))
    out.PostToolUseFailure = matcher("PostToolUseFailure", (input, signal) =>
      runHook(
        run,
        () =>
          afterTool({
            callId: input.tool_use_id,
            name: input.tool_name,
            input: input.tool_input ?? {},
            output: input.error,
            isError: true
          }),
        signal
      ).then((text) => addContext("PostToolUseFailure", text)))
  }
  if (beforeStop !== undefined) {
    out.Stop = matcher(
      "Stop",
      (_input, signal) => runHook(run, beforeStop, signal).then((text) => addContext("Stop", text))
    )
  }
  return out
}

/**
 * The tools that read MCP resources, which name a server in their input
 * rather than in the tool's name, so `mcp.allow` can't allow them.
 *
 * @internal
 */
export const mcpResourceTools: ReadonlyArray<string> = [
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool"
]

/**
 * `SessionOptions.mcp` as a PreToolUse hook that refuses MCP calls it doesn't
 * allow. It runs in this process, before the call reaches the server, and a
 * hook's deny holds under `bypassPermissions`.
 *
 * @internal
 */
export const mcpHooks = (mcp: NonNullable<SessionOptions["mcp"]>): Array<HookCallbackMatcher> => {
  const policy = Mcp.policy(mcp)
  const resources = new Set(mcpResourceTools)
  return matcher("PreToolUse", (input) => {
    const reason = resources.has(input.tool_name)
      ? `${input.tool_name} reads MCP resources, which mcp.allow can't allow`
      : Mcp.isMcpTool(input.tool_name)
      ? Mcp.refusal(policy, input.tool_name)
      : null
    return Promise.resolve(
      reason === null
        ? {}
        : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: Mcp.refusalMessage(reason)
          }
        }
    )
  })
}

// ---------------------------------------------------------------------------
// SessionOptions -> SDK Options (continued)
// ---------------------------------------------------------------------------

/**
 * SDK `Options` for a session, from `SessionOptions` and the layer's config.
 *
 * @internal
 */
export const buildOptions = (
  run: SessionOptions,
  config: Options,
  sessionId: SessionId,
  hostEnv: Readonly<Record<string, string | undefined>> = Env.host(),
  runHookEffect?: RunHook
): SdkOptions => {
  const model = run.model ?? config.model
  const disallowed = disallowedTools(run.disable, run.mcp)
  const hooks = run.hooks !== undefined ? sdkHooks(run.hooks, runHookEffect) : undefined
  return {
    cwd: run.cwd,
    env: buildEnv(
      hostEnv,
      {
        ...config.env,
        ...run.env,
        ...(config.backgroundTasks === false && { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" })
      },
      run.mcp === undefined
    ),
    ...(run.mcp !== undefined
      ? { hooks: { ...hooks, PreToolUse: [...mcpHooks(run.mcp), ...(hooks?.PreToolUse ?? [])] } }
      : hooks !== undefined
      ? { hooks }
      : {}),
    // A fork is the one resume that takes an id: the copy's.
    ...(run.resume === undefined
      ? { sessionId }
      : run.fork === true
      ? { resume: run.resume, forkSession: true, sessionId }
      : { resume: run.resume }),
    ...(model !== undefined && { model }),
    ...(run.effort !== undefined && { effort: toEffortLevel(run.effort) }),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...(run.appendSystemPrompt !== undefined && { append: run.appendSystemPrompt })
    },
    ...(config.permissionMode === "settings"
      ? {}
      : config.permissionMode === "dontAsk"
      ? { permissionMode: "dontAsk" as const }
      : { permissionMode: "bypassPermissions" as const, allowDangerouslySkipPermissions: true }),
    ...(config.allowedTools !== undefined && { allowedTools: [...config.allowedTools] }),
    ...(disallowed.length > 0 && { disallowedTools: disallowed }),
    // MCP isolation, unless `mcp` lets the machine's own servers and connectors load (checked by `mcpHooks`).
    ...(run.mcp === undefined &&
      { strictMcpConfig: true, mcpServers: {}, settings: { disableClaudeAiConnectors: true } }),
    // The session's own servers: the only ones without `mcp`, beside the machine's with it.
    ...(run.mcpServers !== undefined && { mcpServers: toSdkServers(run.mcpServers) }),
    ...(config.settingSources !== undefined && { settingSources: [...config.settingSources] }),
    ...(run.spendCapUsd !== undefined && { maxBudgetUsd: run.spendCapUsd }),
    // The session's: Claude Code takes it when it starts, and holds every turn to it.
    // Only then does Claude Code send `stream_event` frames, one for every few words.
    ...((run.stream?.text === true || run.stream?.thinking === true) && { includePartialMessages: true }),
    ...(run.outputSchema !== undefined && { outputFormat: { type: "json_schema" as const, schema: run.outputSchema } }),
    ...(config.pathToClaudeCodeExecutable !== undefined && {
      pathToClaudeCodeExecutable: config.pathToClaudeCodeExecutable
    })
  }
}

/** `SessionSettings.mcpServers` in the SDK's shape (the same fields, as mutable arrays). */
const toSdkServers = (servers: NonNullable<SessionOptions["mcpServers"]>): Record<string, McpServerConfig> =>
  pipe(
    servers,
    Record.toEntries,
    Arr.map(([name, s]): [string, McpServerConfig] => [
      name,
      s.type === "http"
        ? { type: "http", url: s.url, ...(s.headers !== undefined && { headers: { ...s.headers } }) }
        : {
          type: "stdio",
          command: s.command,
          ...(s.args !== undefined && { args: [...s.args] }),
          ...(s.env !== undefined && { env: { ...s.env } })
        }
    ]),
    Record.fromEntries
  )

/**
 * Options for `status`'s idle query: the same isolation as a session, nothing persisted.
 *
 * @internal
 */
export const buildStatusOptions = (
  config: Options,
  cwd: string,
  hostEnv: Readonly<Record<string, string | undefined>> = Env.host()
): SdkOptions => ({
  cwd,
  env: buildEnv(hostEnv, config.env),
  strictMcpConfig: true,
  mcpServers: {},
  settings: { disableClaudeAiConnectors: true },
  persistSession: false,
  ...(config.settingSources !== undefined && { settingSources: [...config.settingSources] }),
  ...(config.pathToClaudeCodeExecutable !== undefined && {
    pathToClaudeCodeExecutable: config.pathToClaudeCodeExecutable
  })
})

/**
 * The transcript location for `SessionOptions`, honouring a `CLAUDE_CONFIG_DIR` override in `env`.
 *
 * @internal
 */
export const location = (
  run: SessionOptions,
  sessionId: SessionId,
  config: Options = {}
): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> => {
  const env = { ...config.env, ...run.env }
  // Without an override, `transcriptPath` reads the variable itself; explicit `undefined` or `""` clears it (`null`).
  const override = env.CLAUDE_CONFIG_DIR
  return ClaudeSdk.transcriptPath(
    run.cwd,
    sessionId,
    "CLAUDE_CONFIG_DIR" in env ? (override !== undefined && override !== "" ? override : null) : undefined
  )
}

/**
 * The CLI's text for resuming a session it has no record of. The one place it is recognized.
 *
 * @internal
 */
export const sessionNotFound = (text: string, sessionId: SessionId): SessionNotFound | undefined =>
  Str.includes("No conversation found with session ID")(text)
    ? SessionNotFound.make({ message: text, sessionId })
    : undefined

// ---------------------------------------------------------------------------
// Frame -> events
// ---------------------------------------------------------------------------

/**
 * One line for a tool call: the command, path, pattern or URL it acts on.
 *
 * @internal
 */
export const toolSummary = (name: string, input: unknown): string => {
  const i = record(input)
  const pick = (...keys: ReadonlyArray<string>) => {
    for (const k of keys) {
      if (typeof i[k] === "string" && i[k] !== "") {
        const line = oneLine(i[k])
        if (line !== "") return line
      }
    }
    return undefined
  }
  const summary = (() => {
    switch (name) {
      case "Bash":
      case "PowerShell":
        return pick("command")
      case "Read":
      case "Write":
      case "Edit":
      case "MultiEdit":
        return pick("file_path")
      case "NotebookEdit":
        return pick("notebook_path", "file_path")
      case "Grep":
      case "Glob":
        return pick("pattern")
      case "WebFetch":
        return pick("url")
      case "WebSearch":
        return pick("query")
      case "Agent":
      case "Task":
        return pick("description")
      default:
        return undefined
    }
  })()
  return summary ?? oneLine(name)
}

/**
 * Tool output as text: strings as-is, text blocks joined, other blocks named.
 *
 * @internal
 */
export const flattenToolContent = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Arr.isArray(content)) return content === undefined || content === null ? "" : Json.stringify(content)
  return pipe(
    content,
    Arr.map((block) => {
      const b = record(block)
      if (b.type === "text" && typeof b.text === "string") return b.text
      return `[${typeof b.type === "string" ? b.type : "content"}]`
    }),
    Arr.join("\n")
  )
}

/**
 * A rate-limit window label as a `LimitWindowKind`.
 *
 * @internal
 */
export const normalizeWindow = (label: string): LimitWindowKind =>
  label === "five_hour" ? "five_hour" : label === "seven_day" ? "weekly" : "other"

const secondsToDateTime = (seconds: unknown): DateTime.Utc | null =>
  typeof seconds === "number" && Number.isFinite(seconds) ? DateTime.makeUnsafe(seconds * 1000) : null

/** A display name's family, e.g. `Fable` → `fable`, `Opus 5` → `opus`. */
const modelFamily = (displayName: string): string =>
  pipe(displayName, Str.trim, Str.split(/\s+/), Arr.headNonEmpty, Str.toLowerCase)

/**
 * The model a window label caps: `seven_day_opus` → `opus`, `model_scoped:Fable` → `fable`; none for account-wide windows.
 *
 * @internal
 */
export const modelOfLabel = (label: string): Option.Option<string> => {
  if (Str.startsWith("model_scoped:")(label)) return Option.some(modelFamily(Str.slice("model_scoped:".length)(label)))
  const perModel = /^seven_day_(opus|sonnet|haiku|fable)$/.exec(label)
  return perModel !== null ? Option.some(perModel[1]) : Option.none()
}

const limitWindow = (label: string, w: { readonly utilization?: unknown; readonly resetsAt?: unknown }) => ({
  window: normalizeWindow(label),
  label,
  usedPercent: typeof w.utilization === "number" ? Math.round(w.utilization * 10000) / 100 : null,
  resetsAt: secondsToDateTime(w.resetsAt),
  model: modelOfLabel(label)
})

/**
 * Windows from a `rate_limit_info`. Prefers the undocumented `unifiedWindows`
 * (`utilization` is a fraction, `resetsAt` unix seconds); falls back to the
 * single documented window.
 *
 * @internal
 */
export const limitWindows = (info: SDKRateLimitInfo): Array<LimitWindowStatus> => {
  const unified = Predicate.hasProperty(info, "unifiedWindows") ? info.unifiedWindows : undefined
  if (typeof unified === "object" && unified !== null) {
    return pipe(
      record(unified),
      Record.toEntries,
      Arr.flatMap(([label, w]) => (typeof w === "object" && w !== null ? [limitWindow(label, w)] : []))
    )
  }
  return info.rateLimitType !== undefined ? [limitWindow(info.rateLimitType, info)] : []
}

const isHeartbeat = (frame: { readonly type: string; readonly subtype?: unknown }) =>
  frame.type === "tool_progress" ||
  // The ones `streamEvents` doesn't turn into deltas: a model at work.
  frame.type === "stream_event" ||
  (frame.type === "system" &&
    (frame.subtype === "thinking_tokens" || frame.subtype === "status" || frame.subtype === "task_progress"))

/**
 * A `stream_event` frame as delta events, for the kinds `SessionOptions.stream` asks for, and
 * the message each stream is on after it. A frame that is no delta has no events (and is a
 * heartbeat).
 *
 * A text block's key is its API message and its place in it; the `assistant` frame with the
 * whole block follows its last delta.
 *
 * @internal
 */
export const streamEvents = (
  frame: SDKPartialAssistantMessage,
  streams: Readonly<Record<string, string>>,
  stream: SessionOptions["stream"],
  turnId: TurnId | null
): { readonly events: Array<AgentEvent>; readonly streams: Readonly<Record<string, string>> } => {
  const { event } = frame
  const parent = frame.parent_tool_use_id ?? ""
  if (event.type === "message_start") {
    return {
      events: [],
      streams: streams[parent] === event.message.id ? streams : { ...streams, [parent]: event.message.id }
    }
  }
  // A block may start with some of its text, before any delta.
  const piece = event.type === "content_block_delta"
    ? event.delta.type === "text_delta"
      ? { tag: "TextDelta" as const, index: event.index, text: event.delta.text }
      : event.delta.type === "thinking_delta"
      ? { tag: "ThinkingDelta" as const, index: event.index, text: event.delta.thinking }
      : null
    : event.type === "content_block_start"
    ? event.content_block.type === "text"
      ? { tag: "TextDelta" as const, index: event.index, text: event.content_block.text }
      : event.content_block.type === "thinking"
      ? { tag: "ThinkingDelta" as const, index: event.index, text: event.content_block.thinking }
      : null
    : null
  if (piece === null || piece.text === "") return { events: [], streams }
  if (piece.tag === "TextDelta" ? stream?.text !== true : stream?.thinking !== true) return { events: [], streams }
  // A stream joined after its `message_start` (there is none to join, but the frame's own id is as good a name).
  const key = `${streams[parent] ?? frame.uuid}:${piece.index}`
  return { events: [{ _tag: piece.tag, turnId, key, text: piece.text, raw: frame }], streams }
}

/** The API message an `assistant` frame is part of. */
const messageIdOf = (frame: ClaudeSdk.Frame): string | undefined => {
  const id = frame.type === "assistant" ? record(frame.message).id : undefined
  return typeof id === "string" ? id : undefined
}

/**
 * Where an `assistant` frame's blocks sit in their API message. The CLI sends
 * a message one block to a frame, each frame's `content` starting at 0, so
 * the block's index (the one its stream events carry) is a count of the
 * blocks before it. `blocks` is that count, by `parent_tool_use_id`.
 *
 * @internal
 */
export const blockBase = (
  blocks: State["blocks"],
  frame: ClaudeSdk.Frame
): { readonly base: number; readonly blocks: State["blocks"] } => {
  const id = messageIdOf(frame)
  if (frame.type !== "assistant" || id === undefined) return { base: 0, blocks }
  const parent = frame.parent_tool_use_id ?? ""
  const seen = blocks[parent]
  const base = seen?.id === id ? seen.next : 0
  const count = Arr.isArray(frame.message?.content) ? frame.message.content.length : 0
  return { base, blocks: { ...blocks, [parent]: { id, next: base + count } } }
}

/**
 * Events for frames whose mapping does not depend on turn state. `base` is
 * the index of an `assistant` frame's first block in its message (`blockBase`). Lifecycle,
 * `init` and `result` frames are handled by `step`; heartbeats are throttled there.
 *
 * @internal
 */
export const frameEvents = (frame: ClaudeSdk.Frame, turnId: TurnId | null, base = 0): Array<AgentEvent> => {
  const raw = frame
  switch (frame.type) {
    case "assistant": {
      const content = Arr.isArray(frame.message?.content) ? frame.message.content : []
      const id = messageIdOf(frame)
      const events = Arr.flatMap(content, (block, index): Array<AgentEvent> => {
        if (block.type === "text") {
          return [{
            _tag: "Text",
            turnId,
            ...(id === undefined ? {} : { key: `${id}:${base + index}` }),
            text: block.text,
            raw
          }]
        }
        if (block.type === "tool_use") {
          return [
            {
              _tag: "ToolCall",
              turnId,
              callId: block.id,
              name: block.name,
              summary: toolSummary(block.name, block.input),
              input: block.input,
              raw
            }
          ]
        }
        return []
      })
      return events.length > 0 ? events : [{ _tag: "Other", raw }]
    }
    case "user": {
      const content = frame.message?.content
      const events = Arr.isArray(content)
        ? Arr.flatMap(content, (block): Array<AgentEvent> =>
          block.type === "tool_result"
            ? [
              {
                _tag: "ToolResult",
                turnId,
                callId: block.tool_use_id,
                isError: block.is_error === true,
                output: flattenToolContent(block.content),
                raw
              }
            ]
            : [])
        : []
      return events.length > 0 ? events : [{ _tag: "Other", raw }]
    }
    case "rate_limit_event":
      return [{ _tag: "LimitsUpdated", windows: limitWindows(frame.rate_limit_info), raw }]
    case "system": {
      if (frame.subtype === "api_retry") {
        return [
          {
            _tag: "Retrying",
            turnId,
            attempt: frame.attempt,
            maxAttempts: frame.max_retries,
            delayMs: frame.retry_delay_ms,
            message: `${frame.error}${frame.error_status !== null ? ` (${frame.error_status})` : ""}`,
            raw
          }
        ]
      }
      if (frame.subtype === "compact_boundary") {
        return [{ _tag: "Compacted", turnId, trigger: frame.compact_metadata?.trigger ?? null, raw }]
      }
      return isHeartbeat(frame) ? [{ _tag: "Heartbeat", turnId, raw }] : [{ _tag: "Other", raw }]
    }
    default:
      return isHeartbeat(frame) ? [{ _tag: "Heartbeat", turnId, raw }] : [{ _tag: "Other", raw }]
  }
}

// ---------------------------------------------------------------------------
// Outcome classification
// ---------------------------------------------------------------------------

/**
 * How the CLI process died.
 *
 * @internal
 */
export interface ProcessFailure {
  readonly message: string
  readonly signal: string | null
  readonly exitCode: number | null
}

/**
 * The watchdog stopped the turn: how long it had been quiet, and whether a tool was running.
 *
 * @internal
 */
export interface Stall {
  readonly idleMs: number
  readonly inTool: boolean
}

/**
 * What `classifyOutcome` knows about a turn.
 *
 * @internal
 */
export interface OutcomeInput {
  readonly turnId: TurnId
  /** The turn's `result`, or null when the process died first. */
  readonly result: SDKResultMessage | null
  /** The assistant `error` seen during the turn (`SDKAssistantMessageError`). */
  readonly assistantError: string | null
  /** The latest rate-limit info: the assistant's `api_error_params` for this turn, else the latest `rate_limit_event`. */
  readonly rateLimit: SDKRateLimitInfo | null
  readonly interruptRequested: boolean
  readonly processError: ProcessFailure | null
  /** `SessionOptions.spendCapUsd`. */
  readonly capUsd: number | null
  /** Set when the watchdog stopped this turn. */
  readonly stalled?: Stall | null
  /** The session has `SessionOptions.outputSchema`, so a turn that succeeds has a `structured_output`. */
  readonly structured?: boolean
}

const stalledError = (stall: Stall, killed: boolean) =>
  Stalled.make({
    message: `no events for ${(stall.idleMs / 1000).toFixed(1)}s${stall.inTool ? " while a tool was running" : ""}; ${
      killed ? "Claude Code did not stop after an interrupt and was killed" : "the turn was interrupted"
    }`,
    idleMs: stall.idleMs,
    inTool: stall.inTool
  })

/**
 * Whether paid extra usage can take over from a rate limit; null when the info does not say.
 *
 * @internal
 */
export const overageAvailable = (info: SDKRateLimitInfo): boolean | null => {
  if (info.isUsingOverage === true || info.overageInUse === true) return true
  if (info.overageStatus === "allowed" || info.overageStatus === "allowed_warning") return true
  if (info.overageStatus === "rejected" || info.overageDisabledReason !== undefined) return false
  return null
}

const resultMessage = (result: SDKResultMessage): string => {
  if (result.subtype === "success") return result.result ?? ""
  return Arr.isArray(result.errors) && result.errors.length > 0 ? Arr.join(result.errors, "; ") : result.subtype
}

/**
 * How a turn ended, from its `result` (or the process failure) and what was seen during it.
 *
 * @internal
 */
export const classifyOutcome = (input: OutcomeInput): TurnOutcome => {
  const { result, turnId } = input
  const stall = input.stalled ?? null
  if (input.processError !== null || result === null) {
    // We killed it ourselves after a stall: that is the turn's story, not the kill.
    if (stall !== null) return stalledError(stall, true)
    const p = input.processError ?? { message: "Claude Code exited mid-turn", signal: null, exitCode: null }
    return ProcessKilled.make({ message: p.message, signal: p.signal, exitCode: p.exitCode })
  }
  const ok = result.subtype === "success" && !result.is_error
  if (stall !== null && !ok) return stalledError(stall, false)
  // An interrupted turn ends `error_during_execution` / `aborted_streaming` with diagnostics in
  // `errors`: classify by the fact that we asked for it, not by the text.
  if (input.interruptRequested && !ok) return Interrupted.make({ message: "interrupted" })
  if (ok) {
    const finalText = result.result ?? ""
    if (input.structured !== true) return { _tag: "Succeeded", turnId, finalText }
    return Option.match(Json.asJson(result.structured_output), {
      // `undefined` is no answer; Claude Code retries for one, so this is a turn it didn't hold to the schema.
      onNone: () =>
        StructuredOutputFailed.make({ message: "the turn succeeded without an answer in the session's outputSchema" }),
      onSome: (structured): TurnOutcome => ({ _tag: "Succeeded", turnId, finalText, structured })
    })
  }

  const message = resultMessage(result)
  if (result.subtype === "error_max_structured_output_retries") {
    return StructuredOutputFailed.make({
      message: `no answer fit the session's outputSchema after Claude Code's retries: ${message}`
    })
  }
  if (result.subtype === "error_max_budget_usd") {
    return SpendCapReached.make({
      message,
      capUsd: input.capUsd,
      spentUsd: result.total_cost_usd,
      estimated: false
    })
  }
  const rl = input.rateLimit
  if (rl !== null && rl.status === "rejected") {
    return UsageLimited.make({
      message,
      window: normalizeWindow(rl.rateLimitType ?? "other"),
      resetsAt: secondsToDateTime(rl.resetsAt),
      overageAvailable: overageAvailable(rl)
    })
  }
  if (input.assistantError === "authentication_failed") return AuthFailed.make({ message })
  if (result.terminal_reason === "prompt_too_long") return ContextExhausted.make({ message })
  if (input.assistantError === "overloaded" || input.assistantError === "rate_limit") {
    return Throttled.make({ message, retriesLeft: 0 })
  }
  return AgentFailed.make({
    message,
    kind: result.terminal_reason ?? (result.subtype === "success" ? input.assistantError : null) ?? result.subtype
  })
}

/**
 * This turn's tokens (`result.usage` is per turn in streaming-input mode); null if the CLI omitted it.
 *
 * @internal
 */
export const turnUsage = (result: SDKResultMessage): TokenUsage | null => {
  const u = result.usage as
    | (Partial<SDKResultMessage["usage"]> & {
      readonly output_tokens_details?: { readonly thinking_tokens?: number } | null
    })
    | undefined
  if (u === undefined || u === null) return null
  const cacheRead = u.cache_read_input_tokens ?? 0
  const totalOutput = u.output_tokens ?? 0
  const rawThinking = u.output_tokens_details?.thinking_tokens
  const reasoningTokens = typeof rawThinking === "number" && Number.isFinite(rawThinking) && rawThinking >= 0
    ? rawThinking
    : null
  return {
    inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cacheRead,
    cachedInputTokens: cacheRead,
    outputTokens: reasoningTokens !== null ? Math.max(0, totalOutput - reasoningTokens) : totalOutput,
    reasoningTokens
  }
}

// ---------------------------------------------------------------------------
// Turn tracking (pure)
// ---------------------------------------------------------------------------

/**
 * The running turn, as tracked by `step`.
 *
 * @internal
 */
export interface TurnState {
  readonly turnId: TurnId
  readonly messages: ReadonlyArray<string>
  readonly interruptRequested: boolean
  readonly assistantError: string | null
  readonly rateLimit: SDKRateLimitInfo | null
  /** Set by `markStalled` when the watchdog stops the turn. */
  readonly stalled?: Stall | null
}

/**
 * Session state folded by `step`.
 *
 * @internal
 */
export interface State {
  readonly started: boolean
  /** Events from before the first `init` frame, emitted right after `SessionStarted`. */
  readonly held: ReadonlyArray<AgentEvent>
  readonly turn: TurnState | null
  /** Latest `rate_limit_event`. */
  readonly rateLimit: SDKRateLimitInfo | null
  readonly lastHeartbeatMs: number | null
  /** Whether the CLI sends `command_lifecycle` frames (CLIs before `msg_lifecycle_v1` don't). */
  readonly lifecycle: boolean
  /**
   * Messages that already landed in a turn. The CLI later reports an interrupted
   * turn's own message as `cancelled`; that is not a dropped message.
   */
  readonly landed: ReadonlySet<string>
  /**
   * The API message each stream is writing, by `parent_tool_use_id` ("" for the
   * session's own): `message_start` names it, and its deltas don't.
   */
  readonly streams: Readonly<Record<string, string>>
  /** How many blocks of the message each stream is on have arrived whole (`blockBase`). */
  readonly blocks: Readonly<Record<string, { readonly id: string; readonly next: number }>>
}

/**
 * `State` before any frame.
 *
 * @internal
 */
export const initialState: State = {
  started: false,
  held: [],
  turn: null,
  rateLimit: null,
  lastHeartbeatMs: null,
  lifecycle: false,
  landed: new Set(),
  streams: {},
  blocks: {}
}

const withLanded = (state: State, id: string): State => ({ ...state, landed: new Set(state.landed).add(id) })

/**
 * Per-frame input to `step`.
 *
 * @internal
 */
export interface StepContext {
  readonly sessionId: SessionId
  readonly resumed: boolean
  readonly capUsd: number | null
  /** The session has `SessionOptions.outputSchema`. */
  readonly structured?: boolean
  /** `SessionOptions.stream`: which `stream_event` frames become delta events. */
  readonly stream?: SessionOptions["stream"]
  readonly nowMs: number
  /** The oldest message sent but not yet landed, for CLIs without lifecycle frames. */
  readonly nextPending?: string | null
}

/**
 * The result of `step`: the new state, and events to emit (messages the CLI
 * cancelled, discarded or refused are `MessageDropped` events).
 *
 * @internal
 */
export interface Step {
  readonly state: State
  readonly events: ReadonlyArray<AgentEvent>
}

const heartbeatIntervalMs = 1000

const newTurn = (turnId: string): TurnState => ({
  turnId: TurnId.make(turnId),
  messages: [turnId],
  interruptRequested: false,
  assistantError: null,
  rateLimit: null
})

const endTurn = (
  ctx: StepContext,
  state: State,
  turn: TurnState,
  result: SDKResultMessage | null,
  processError: ProcessFailure | null,
  raw: unknown
): Step => ({
  state: { ...state, turn: null },
  events: [
    {
      _tag: "TurnEnded",
      turnId: turn.turnId,
      outcome: classifyOutcome({
        turnId: turn.turnId,
        result,
        assistantError: turn.assistantError,
        rateLimit: turn.rateLimit ?? state.rateLimit,
        interruptRequested: turn.interruptRequested,
        processError,
        capUsd: ctx.capUsd,
        stalled: turn.stalled ?? null,
        structured: ctx.structured === true
      }),
      usage: result !== null ? turnUsage(result) : null,
      cost: result !== null && typeof result.total_cost_usd === "number"
        ? { usd: result.total_cost_usd, source: "reported" }
        : null,
      raw
    }
  ]
})

/**
 * Fold one frame into the session state. Events before the first `init`
 * (the first message's lifecycle frames) are held so `SessionStarted` comes first.
 *
 * @internal
 */
export const step = (ctx: StepContext, state: State, frame: ClaudeSdk.Frame): Step => {
  const seen = blockBase(state.blocks, frame)
  const stepped = stepFrame(ctx, state, frame, seen.base)
  const next = seen.blocks === state.blocks ? stepped : { ...stepped, state: { ...stepped.state, blocks: seen.blocks } }
  if (state.started) return next
  if (next.state.started) {
    return { ...next, state: { ...next.state, held: [] }, events: [...next.events, ...state.held] }
  }
  // Not started yet: hold, unless the turn just ended without an init (a startup failure).
  if (Arr.some(next.events, (e) => e._tag === "TurnEnded")) {
    return { ...next, state: { ...next.state, held: [] }, events: [...state.held, ...next.events] }
  }
  return { ...next, state: { ...next.state, held: [...state.held, ...next.events] }, events: [] }
}

/** A message that starts a turn also lands in it, as with Codex. */
const startEvents = (messageId: string, turnId: TurnId, raw: unknown): ReadonlyArray<AgentEvent> => [
  { _tag: "TurnStarted", turnId, raw },
  { _tag: "MessageLanded", messageId: MessageId.make(messageId), turnId, raw }
]

const stepFrame = (ctx: StepContext, state: State, frame: ClaudeSdk.Frame, base: number): Step => {
  const raw = frame
  const lifecycle = ClaudeSdk.decodeLifecycle(frame)
  if (lifecycle !== undefined) {
    if (!state.lifecycle) state = { ...state, lifecycle: true }
    const id = lifecycle.command_uuid
    switch (lifecycle.state) {
      case "started": {
        if (state.turn === null) {
          const turn = newTurn(id)
          return { state: withLanded({ ...state, turn }, id), events: startEvents(id, turn.turnId, raw) }
        }
        if (state.turn.messages.includes(id)) return { state, events: [{ _tag: "Other", raw }] }
        const turn = { ...state.turn, messages: [...state.turn.messages, id] }
        return {
          state: withLanded({ ...state, turn }, id),
          events: [{ _tag: "MessageLanded", messageId: MessageId.make(id), turnId: turn.turnId, raw }]
        }
      }
      case "cancelled":
      case "discarded":
      case "refused":
        if (state.landed.has(id)) return { state, events: [{ _tag: "Other", raw }] }
        return {
          state,
          events: [{ _tag: "MessageDropped", messageId: MessageId.make(id), reason: lifecycle.state, raw }]
        }
      default:
        return { state, events: [{ _tag: "Other", raw }] }
    }
  }

  // Turn content with no turn running: a startup-failure result, or a CLI without lifecycle
  // frames (then bind it to our oldest pending message).
  if ((frame.type === "assistant" && (frame.parent_tool_use_id ?? null) === null) || frame.type === "result") {
    if (state.turn === null) {
      const id = frame.user_message_uuid ?? (state.lifecycle ? undefined : ctx.nextPending) ?? frame.uuid ?? "unknown"
      const turn = newTurn(id)
      const rest = stepFrame(ctx, withLanded({ ...state, turn }, id), frame, base)
      return { ...rest, events: [...startEvents(id, turn.turnId, raw), ...rest.events] }
    }
  }

  switch (frame.type) {
    case "system": {
      if (frame.subtype === "init") {
        if (state.started) return { state, events: [{ _tag: "Other", raw }] }
        return {
          state: { ...state, started: true },
          events: [
            {
              _tag: "SessionStarted",
              sessionId: ctx.sessionId,
              provider,
              version: frame.claude_code_version ?? null,
              model: frame.model ?? null,
              resumed: ctx.resumed,
              raw
            }
          ]
        }
      }
      break
    }
    case "assistant": {
      const turn = state.turn
      const error = frame.error
      if (turn !== null && error !== undefined && (frame.parent_tool_use_id ?? null) === null) {
        // `api_error_params` is not in the SDK's types; its `rate_limit_info` is trusted as a typed `rate_limit_event`'s is.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const info = record(record(frame).api_error_params).rate_limit_info as SDKRateLimitInfo | null | undefined
        const next: State = {
          ...state,
          turn: { ...turn, assistantError: error, rateLimit: info ?? turn.rateLimit }
        }
        return { state: next, events: frameEvents(frame, turn.turnId, base) }
      }
      break
    }
    case "rate_limit_event":
      return {
        state: { ...state, rateLimit: frame.rate_limit_info },
        events: frameEvents(frame, state.turn?.turnId ?? null)
      }
    case "result":
      if (state.turn !== null) return endTurn(ctx, state, state.turn, frame, null, raw)
      break
  }

  const turnId = state.turn?.turnId ?? null
  if (frame.type === "stream_event") {
    const streamed = streamEvents(frame, state.streams, ctx.stream, turnId)
    if (streamed.events.length > 0) return { state, events: streamed.events }
    if (streamed.streams !== state.streams) return stepFrame(ctx, { ...state, streams: streamed.streams }, frame, base)
  }
  if (isHeartbeat(frame)) {
    if (state.lastHeartbeatMs !== null && ctx.nowMs - state.lastHeartbeatMs < heartbeatIntervalMs) {
      return { state, events: [] }
    }
    return { state: { ...state, lastHeartbeatMs: ctx.nowMs }, events: [{ _tag: "Heartbeat", turnId, raw }] }
  }
  return { state, events: frameEvents(frame, turnId, base) }
}

/**
 * The process ended: a running turn ends `ProcessKilled`.
 *
 * @internal
 */
export const stepExit = (ctx: StepContext, state: State, error: ProcessFailure | null): Step => {
  const held = { ...state, held: [] }
  if (state.turn === null) return { state: held, events: state.held }
  const ended = endTurn(
    ctx,
    held,
    state.turn,
    null,
    error ?? { message: "Claude Code exited mid-turn", signal: null, exitCode: null },
    error
  )
  return { ...ended, events: [...state.held, ...ended.events] }
}

/**
 * The CLI's exit code reflects its last result, so after a turn that ended in
 * a failure (an interrupt, a spend cap, ...) even a clean shutdown exits 1.
 * That is a normal end, not a crash, when we asked for it and no turn was running.
 *
 * @internal
 */
export const isCleanExitAfterFailedTurn = (
  error: { readonly exitCode: number | null; readonly signal: string | null },
  context: { readonly endRequested: boolean; readonly turnRunning: boolean; readonly lastTurnFailed: boolean }
): boolean =>
  context.endRequested && !context.turnRunning && context.lastTurnFailed && error.exitCode === 1 &&
  error.signal === null

/**
 * Mark the running turn as interrupted by us.
 *
 * @internal
 */
export const markInterrupt = (state: State): State =>
  state.turn === null ? state : { ...state, turn: { ...state.turn, interruptRequested: true } }

/**
 * Mark the running turn as stopped by the watchdog (if it is still `turnId`).
 *
 * @internal
 */
export const markStalled = (state: State, turnId: TurnId, stall: Stall): State =>
  state.turn === null || state.turn.turnId !== turnId
    ? state
    : { ...state, turn: { ...state.turn, interruptRequested: true, stalled: stall } }

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

const agentError = Session.agentError(provider)
const isUuid = (text: string): text is `${string}-${string}-${string}-${string}-${string}` =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)

const sessionClosed = Session.sessionClosed(provider)
const timed = Session.timed(provider)

const fromSdkError = (e: ClaudeSdk.ClaudeSdkError) => agentError(`${e.operation}: ${e.message}`, e)

/** How the frame stream ended. */
type Ending =
  | { readonly _tag: "Exited" }
  | { readonly _tag: "Died"; readonly error: ClaudeSdk.ClaudeSdkError }
  | { readonly _tag: "Defect"; readonly cause: unknown }
  | { readonly _tag: "Closed" }

const openSession = Effect.fn("ClaudeAgent.open")(function*(
  sdk: ClaudeSdk.ClaudeSdk["Service"],
  config: Options,
  run: SessionOptions,
  prepareWrap: (context: Launcher.LaunchContext) => Effect.Effect<Launcher.Wrap, AgentError, Scope.Scope>
) {
  const forked = run.resume !== undefined && run.fork === true
  // A fork is a new session: the id the CLI is told to give the copy.
  const sessionId = run.resume !== undefined && !forked ? run.resume : SessionId.make(SecureRandom.uuidV4Unsafe())
  yield* Effect.annotateCurrentSpan({ provider, sessionId, resume: run.resume !== undefined, fork: forked })
  const problem = Session.optionsProblem(run) ?? Mcp.serverNameProblem(run.mcpServers, "claude")
  if (problem !== null) return yield* agentError(problem)
  const transcript = yield* location(run, sessionId, config)

  if (run.resume !== undefined && config.checkResume !== false) {
    // The session resumed (for a fork, the one copied) is what has to exist.
    const resumedTranscript = forked ? yield* location(run, run.resume, config) : transcript
    const exists = yield* sdk.sessionExists({ sessionId: run.resume, cwd: run.cwd, transcript: resumedTranscript })
    if (!exists) {
      return yield* SessionNotFound.make({
        message: `No Claude Code session ${run.resume} for ${run.cwd}`,
        sessionId: run.resume
      })
    }
  }

  const wrap = yield* prepareWrap({ provider, cwd: run.cwd })
  // Hooks run on the SDK's promises, but in this session's context (logger, tracer, services);
  // not as children of this `open` span, which is long over by the time a hook runs.
  const context = yield* Effect.context()
  const runHookEffect: RunHook = Effect.runPromiseWith(Context.omit(Tracer.ParentSpan)(context))
  const query = yield* sdk
    .open(buildOptions(run, config, sessionId, Env.host(), runHookEffect), { wrap })
    .pipe(Effect.mapError((e) => sessionNotFound(e.message, run.resume ?? sessionId) ?? fromSdkError(e)))
  const runtime = yield* Session.make({ provider, watchdog: run.watchdog, watchdogGrace: config.watchdogGrace })
  const { turns } = runtime

  const ctx = {
    sessionId,
    resumed: run.resume !== undefined,
    capUsd: run.spendCapUsd ?? null,
    structured: run.outputSchema !== undefined,
    stream: run.stream
  }
  let state = initialState
  /** Set as soon as the frame stream ends, so calls made while the last turn resolves already fail. */
  let closed: { readonly error: AgentError | null } | null = null
  /** For telling a clean `end` after a failed turn from a crash (see `isCleanExitAfterFailedTurn`). */
  let endRequested = false
  let lastTurnFailed = false

  const apply = (result: Step) =>
    Effect.suspend(() => {
      state = result.state
      return Effect.forEach(
        result.events,
        (event) => {
          if (event._tag === "TurnEnded") lastTurnFailed = event.outcome._tag !== "Succeeded"
          return runtime.emit(event)
        },
        { concurrency: 1, discard: true }
      )
    })

  const finish = (reported: Ending) =>
    Effect.gen(function*() {
      if (closed !== null) return
      const ending: Ending = reported._tag === "Died" &&
          isCleanExitAfterFailedTurn(reported.error, { endRequested, turnRunning: state.turn !== null, lastTurnFailed })
        ? { _tag: "Exited" }
        : reported
      const error = ending._tag === "Died"
        ? fromSdkError(ending.error)
        : ending._tag === "Defect"
        ? agentError(`bug while reading Claude Code frames: ${String(ending.cause)}`, ending.cause)
        : null
      closed = { error }
      // A bug on our side (the frames are no longer read): stop the CLI rather than leave it
      // running, unread, until the scope closes.
      if (ending._tag === "Defect") yield* query.close
      if (ending._tag !== "Closed") {
        const failure: ProcessFailure | null = ending._tag === "Died"
          ? { message: ending.error.message, signal: ending.error.signal, exitCode: ending.error.exitCode }
          : ending._tag === "Defect"
          ? { message: error!.message, signal: null, exitCode: null }
          : null
        yield* apply(stepExit({ ...ctx, nowMs: 0 }, state, failure))
      }
      yield* runtime.end(error)
    })

  const consumer = yield* query.frames.pipe(
    Stream.runForEach((frame) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((nowMs) => apply(step({ ...ctx, nowMs, nextPending: turns.oldestUnlanded() }, state, frame)))
      )
    ),
    Effect.matchCauseEffect({
      onSuccess: () => finish({ _tag: "Exited" }),
      onFailure: (cause) => {
        const failed = Cause.findErrorOption(cause)
        if (Option.isSome(failed)) return finish({ _tag: "Died", error: failed.value })
        const defect = Arr.findFirst(cause.reasons, Cause.isDieReason)
        return finish(Option.isSome(defect) ? { _tag: "Defect", cause: defect.value.defect } : { _tag: "Closed" })
      }
    }),
    Effect.onInterrupt(() => finish({ _tag: "Closed" })),
    Effect.forkScoped
  )

  // A stalled turn is interrupted; if it hasn't ended after the grace period,
  // the process is killed (and the session ends with it).
  yield* runtime.supervise({
    stall: (expiry) =>
      Effect.sync(() => {
        if (closed !== null || state.turn?.turnId !== expiry.turnId) return false
        state = markStalled(state, expiry.turnId, { idleMs: expiry.idleMs, inTool: expiry.inTool })
        return true
      }),
    interrupt: () => query.interrupt,
    kill: query.kill
  })

  const unavailable = () =>
    closed === null
      ? null
      : sessionClosed(closed.error !== null ? `session has ended: ${closed.error.message}` : "session has ended")
  const ensureOpen = Effect.suspend(() => {
    const error = unavailable()
    return error === null ? Effect.void : Effect.fail(error)
  })

  const submit = (input: MessageInput, priority: "next" | "later") =>
    Effect.gen(function*() {
      // The SDK types a uuid by its shape; a UUIDv4 has it.
      const uuid = SecureRandom.uuidV4Unsafe()
      if (!isUuid(uuid)) return yield* Effect.die(`not a uuid: ${uuid}`)
      const id = MessageId.make(uuid)
      // Check and register in one step, so `finish` either fails this message or we see `closed`.
      yield* Effect.suspend(() => {
        const error = unavailable()
        if (error !== null) return Effect.fail(error)
        turns.expect(id)
        return Effect.void
      })
      const message: SDKUserMessage = {
        type: "user",
        message: { role: "user", content: input },
        parent_tool_use_id: null,
        uuid,
        priority
      }
      yield* query.send(message).pipe(
        Effect.mapError(fromSdkError),
        Effect.tapError(() => Effect.sync(() => turns.withdraw(id)))
      )
      return id
    })

  const priority = () => (state.turn !== null || turns.busy() ? "later" : "next")

  const send = Effect.fn("ClaudeAgent.send")((input: MessageInput) => Effect.suspend(() => submit(input, priority())))

  const turn = Effect.fn("ClaudeAgent.turn")(function*(input: MessageInput) {
    const id = yield* Effect.suspend(() => submit(input, priority()))
    const outcome = yield* turns.landing(id).pipe(Effect.flatMap(turns.outcome))
    if (outcome._tag === "Succeeded") return outcome satisfies TurnSucceeded
    return yield* outcome
  })

  const steer = Effect.fn("ClaudeAgent.steer")(function*(input: MessageInput) {
    const running = state.turn?.turnId ?? null
    const id = yield* submit(input, "next")
    const turnId = yield* turns.landing(id)
    return running !== null && turnId === running
      ? ({ _tag: "Landed", messageId: id, turnId } as const)
      : ({ _tag: "StartedNewTurn", messageId: id, turnId } as const)
  })

  const interrupt = ensureOpen.pipe(
    Effect.andThen(
      Effect.sync(() => {
        const turnId = state.turn?.turnId ?? null
        state = markInterrupt(state)
        return turnId
      })
    ),
    Effect.flatMap((turnId) =>
      timed("interrupt", query.interrupt.pipe(Effect.mapError(fromSdkError))).pipe(
        Effect.andThen(turnId !== null ? turns.outcome(turnId).pipe(Effect.ignore) : Effect.void)
      )
    ),
    Effect.withSpan("ClaudeAgent.interrupt")
  )

  // Ending an ended session reports how it ended.
  const end = Effect.sync(() => {
    endRequested = true
  }).pipe(
    Effect.andThen(query.endInput),
    Effect.andThen(Fiber.await(consumer)),
    Effect.andThen(
      Effect.suspend(() => (closed !== null && closed.error !== null ? Effect.fail(closed.error) : Effect.void))
    ),
    Effect.withSpan("ClaudeAgent.end")
  )

  const session: AgentSession = {
    sessionId,
    provider,
    transcriptPath: Option.some(transcript),
    pid: Effect.succeed(query.pid),
    subscribe: runtime.subscribe,
    events: Stream.unwrap(runtime.subscribe),
    send,
    turn,
    steer,
    interrupt,
    end
  }
  return session
})

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

const isSet = (value: string | undefined) => value !== undefined && value !== "" && value !== "none"

/**
 * Whether the CLI has credentials. Signed out, `accountInfo()` is just
 * `{ tokenSource: "none", apiProvider: "firstParty" }`; an OAuth login adds
 * `email`, an API key `apiKeySource`. Third-party providers (Bedrock, Vertex,
 * a gateway) authenticate outside the CLI, so they count as signed in.
 *
 * @internal
 */
export const signedIn = (account: AccountInfo): boolean =>
  (account.apiProvider !== undefined && account.apiProvider !== "firstParty") ||
  isSet(account.email) ||
  isSet(account.apiKeySource) ||
  isSet(account.tokenSource)

const isoToDateTime = (iso: unknown): DateTime.Utc | null =>
  typeof iso === "string" ? DateTime.make(iso).pipe(Option.map(DateTime.toUtc), Option.getOrNull) : null

const percent = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

/**
 * Windows from the usage API's `rate_limits`: every named window
 * (`five_hour`, `seven_day`, `seven_day_opus`, ...; `utilization` is already
 * 0-100, `resets_at` ISO), plus `model_scoped` entries labelled
 * `model_scoped:<name>`. Falls back to the `limits[]` list when no named
 * window is present.
 *
 * @internal
 */
export const usageWindows = (rateLimits: unknown): Array<LimitWindowStatus> => {
  if (typeof rateLimits !== "object" || rateLimits === null) return []
  const r = record(rateLimits)
  const windows: Array<LimitWindowStatus> = []
  for (const [label, value] of Record.toEntries(r)) {
    if (label === "extra_usage" || typeof value !== "object" || value === null || Arr.isArray(value)) continue
    const w = record(value)
    if (!("utilization" in w) || !("resets_at" in w)) continue
    windows.push({
      window: normalizeWindow(label),
      label,
      usedPercent: percent(w.utilization),
      resetsAt: isoToDateTime(w.resets_at),
      model: modelOfLabel(label)
    })
  }
  if (Arr.isArray(r.model_scoped)) {
    for (const scoped of r.model_scoped) {
      const value = record(scoped)
      if (typeof value.display_name !== "string") continue
      windows.push({
        window: "other",
        label: `model_scoped:${value.display_name}`,
        usedPercent: percent(value.utilization),
        resetsAt: isoToDateTime(value.resets_at),
        model: Option.some(modelFamily(value.display_name))
      })
    }
  }
  if (windows.length === 0 && Arr.isArray(r.limits)) {
    for (const limit of r.limits) {
      const value = record(limit)
      if (typeof value.kind !== "string") continue
      const model = record(record(value.scope).model).display_name
      const window: LimitWindowKind = value.kind === "session"
        ? "five_hour"
        : value.kind === "weekly_all"
        ? "weekly"
        : "other"
      windows.push({
        window,
        label: typeof model === "string" ? `model_scoped:${model}` : value.kind,
        usedPercent: percent(value.percent),
        resetsAt: isoToDateTime(value.resets_at),
        model: typeof model === "string" ? Option.some(modelFamily(model)) : Option.none()
      })
    }
  }
  return windows
}

/**
 * `AccountStatus` from what an idle CLI reported. `usage_limited` when an
 * account-wide window is at 100% and paid extra usage can't take over;
 * `spend_limited` when extra usage says its spend limit is reached and it is
 * what meters this account (no plan window reports usage). A plan account
 * whose extra usage is exhausted is still usable while its windows have room.
 *
 * @internal
 */
export const accountStatus = (snapshot: ClaudeSdk.StatusSnapshot, checkedAt: DateTime.Utc): AccountStatus => {
  const usage = snapshot.usage
  const windows = usageWindows(usage?.rate_limits)
  const extra = (usage?.rate_limits as { readonly extra_usage?: Record<string, unknown> | null } | null | undefined)
    ?.extra_usage
  const spendReached = extra?.spend_limit_reached === true
  const overage = extra?.is_enabled === true && !spendReached
  // A full per-model window stops only that model, so it doesn't make the account unusable.
  const accountWide = Arr.filter(windows, (w) => Option.isNone(w.model))
  const reason: AccountStatus["reason"] = !signedIn(snapshot.account)
    ? "unauthenticated"
    : Arr.some(accountWide, (w) => (w.usedPercent ?? 0) >= 100) && !overage
    ? "usage_limited"
    : spendReached && !Arr.some(accountWide, (w) => w.usedPercent !== null)
    ? "spend_limited"
    : null
  const plan = usage?.subscription_type ?? snapshot.account.subscriptionType ?? null
  return { provider, usable: reason === null, reason, windows, plan, checkedAt }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/** The CLI's marker for an interrupted turn, e.g. `[Request interrupted by user for tool use]`. */
const interruptMarker = /^\[Request interrupted by user/

/** A real prompt's text: string content, or blocks with no `tool_result` (images count, as no text). */
const promptText = (content: unknown): string | null => {
  if (typeof content === "string") return content
  if (!Arr.isArray(content) || content.length === 0) return null
  const blocks = Arr.map(content, record)
  if (Arr.some(blocks, (b) => b.type === "tool_result")) return null
  return pipe(
    blocks,
    Arr.flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : [])),
    Arr.join("\n")
  )
}

/** Output the CLI records for a local command (`/compact`, ...); not a prompt. */
const localCommandOutput = /^<local-command-(stdout|stderr|caveat)>/

/** A local command as typed: `<command-name>/compact</command-name>...<command-args>x</command-args>` is `/compact x`. */
const localCommand = (text: string): string => {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]
  if (name === undefined) return text
  const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1] ?? ""
  return Str.trim(`${name} ${args}`)
}

const historyTags: ReadonlySet<AgentEvent["_tag"]> = new Set(["Text", "ToolCall", "ToolResult", "Compacted"])

/**
 * A transcript (`getSessionMessages`) as events. Each prompt starts a turn
 * (its uuid, which for messages sent through this library is the `MessageId`,
 * is the `TurnId`) unless the CLI recorded it as delivered into the running
 * turn (`isQueuedCommand`, a steer); a local command such as `/compact` is
 * shown as typed, and its output skipped. The CLI's interrupt marker ends the turn
 * `Interrupted`; nothing else in a transcript records how a turn ended, so
 * other turns have no `TurnEnded`.
 *
 * @internal
 */
export const historyEvents = (messages: ReadonlyArray<SessionMessage>): Array<AgentEvent> => {
  const events: Array<AgentEvent> = []
  let turnId: TurnId | null = null
  let lastStop: unknown = null
  let blocks: State["blocks"] = {}
  for (const m of messages) {
    const raw = m
    const flags = m as SessionMessage & {
      readonly isMeta?: boolean
      readonly is_meta?: boolean
      readonly isCompactSummary?: boolean
      readonly isQueuedCommand?: boolean
    }
    const meta = flags.isMeta === true || flags.is_meta === true || flags.isCompactSummary === true
    const message = (typeof m.message === "object" && m.message !== null ? m.message : {}) as {
      readonly content?: unknown
      readonly stop_reason?: unknown
    }
    if (m.type === "user" && m.parent_tool_use_id === null && !meta) {
      const content = promptText(message.content)
      if (content !== null && localCommandOutput.test(Str.trim(content))) continue
      const text = content === null ? null : localCommand(content)
      if (text !== null) {
        if (interruptMarker.test(Str.trim(text))) {
          if (turnId !== null) {
            events.push({
              _tag: "TurnEnded",
              turnId,
              outcome: Interrupted.make({ message: Str.trim(text) }),
              usage: null,
              cost: null,
              raw
            })
            turnId = null
          }
          continue
        }
        const steered = turnId !== null && flags.isQueuedCommand === true && lastStop !== "end_turn"
        if (!steered) {
          turnId = TurnId.make(m.uuid)
          events.push({ _tag: "TurnStarted", turnId, raw })
        }
        events.push({ _tag: "UserMessage", turnId, messageId: MessageId.make(m.uuid), text, raw })
        continue
      }
    }
    if (m.type === "assistant" && m.parent_tool_use_id === null) lastStop = message.stop_reason ?? null
    // A transcript message is a frame as the CLI stored it; the SDK types it loosely (`message: unknown`).
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const frame = m as ClaudeSdk.Frame
    const seen = blockBase(blocks, frame)
    blocks = seen.blocks
    for (const event of frameEvents(frame, turnId, seen.base)) {
      if (historyTags.has(event._tag)) events.push({ ...event, raw })
    }
  }
  return events
}

/**
 * `Capabilities` for a Claude Code CLI version (null when unknown).
 *
 * @since 0.1.0
 * @category constructors
 */
export const capabilities = (version: string | null): Capabilities => ({
  provider,
  version,
  steer: true,
  queue: true,
  resume: true,
  fork: true,
  cost: "reported",
  structuredOutput: true,
  stream: true,
  spendCap: "native",
  resetTimes: true,
  hooks: true,
  refuseTool: true,
  reattach: false,
  disable: { askUser: true, subagents: true, tools: "any" }
})

/**
 * `Agent` backed by Claude Code; requires `ClaudeSdk`, and a `FileSystem`
 * and `Path` (`NodeServices.layer`, `BunServices.layer`) to find a session's
 * transcript.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (
  options: Options = {}
): Layer.Layer<Agent, never, ClaudeSdk.ClaudeSdk | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    Agent,
    Effect.gen(function*() {
      const sdk = yield* ClaudeSdk.ClaudeSdk
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const launcher = yield* Effect.serviceOption(Launcher.Launcher)
      const prepareWrap = Launcher.prepareWithFallback(launcher)
      /** Run with the layer's file services, so sessions need none of their own. */
      const files = Context.make(FileSystem.FileSystem, fs).pipe(Context.add(Path.Path, paths))
      const withFiles = Effect.provideContext(files)
      return Agent.of({
        provider,
        capabilities: (options.pathToClaudeCodeExecutable !== undefined ? Effect.succeed(null) : sdk.version).pipe(
          Effect.map(capabilities)
        ),
        open: (run) =>
          // What a failed open acquired (e.g. a Launcher scope) goes with it, not when the caller's scope closes.
          Effect.scope.pipe(
            Effect.flatMap(Scope.fork),
            Effect.flatMap((scope) =>
              withFiles(openSession(sdk, options, run, prepareWrap)).pipe(
                Scope.provide(scope),
                Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
              )
            )
          ),
        status: Effect.fn("ClaudeAgent.status")(
          function*(statusOptions = {}) {
            const cwd = tmpdir()
            const wrap = yield* prepareWrap({ provider, cwd })
            const config = { ...options, env: { ...options.env, ...statusOptions.env } }
            const snapshot = yield* timed(
              "status",
              sdk.status(buildStatusOptions(config, cwd), { wrap }).pipe(Effect.mapError(fromSdkError))
            )
            const now = yield* DateTime.now
            return accountStatus(snapshot, now)
          },
          Effect.scoped
        ),
        history: Effect.fn("ClaudeAgent.history")(function*(sessionId, { cwd }) {
          const transcript = yield* withFiles(location({ cwd }, sessionId, options))
          const history = yield* timed(
            "history",
            sdk.history({ sessionId, cwd, transcript }).pipe(Effect.mapError(fromSdkError))
          )
          if (history === null) {
            return yield* SessionNotFound.make({ message: `No Claude Code session ${sessionId} for ${cwd}`, sessionId })
          }
          return historyEvents(history.messages)
        })
      })
    })
  )
