/**
 * `Agent` backed by `codex app-server` (JSON-RPC over stdio), one app-server
 * process per session.
 *
 * ```ts skip-type-checking
 * import { CodexAgent, CodexAppServer } from "@jpowersdev/effect-agent/codex"
 * CodexAgent.layer().pipe(
 *   Layer.provide(CodexAppServer.layer()),
 *   Layer.provide(NodeServices.layer),
 * )
 * ```
 *
 * Every thread runs with approvals off (`approvalPolicy: "never"`) and, unless
 * `CodexAgent.Options.sandbox` says otherwise, the sandbox off
 * (`sandbox: "danger-full-access"`), without the
 * built-in `codex_apps`, and asks for no configured MCP servers unless
 * `SessionOptions.mcp` is set. Codex 0.162.1 ignores that request for the servers
 * in `config.toml` (and any per-session `mcp_servers` setting), so only `mcp`
 * stops their calls.
 *
 * `status` and `history` each start a short-lived app-server (through the
 * `Launcher`, if any) and stop it before returning. `SessionOptions.hooks`, and
 * tools `disable` can't remove, go through Codex's command hooks (see
 * `CodexHooks`).
 *
 * @since 0.1.0
 */
import {
  Array as Arr,
  Cause,
  Clock,
  type Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  pipe,
  Queue,
  Record,
  Scope,
  Stream
} from "effect"
import { type AccountStatus, Agent, type Capabilities, type Effort, type SessionOptions } from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import type { AgentEvent } from "../AgentEvent.ts"
import { type AgentSession, type SessionClosed, SessionId, SessionNotFound } from "../AgentSession.ts"
import * as Events from "../internal/codex/events.ts"
import * as Hooks from "../internal/codex/hooks.ts"
import * as Prices from "../internal/codex/prices.ts"
import * as PricingRef from "../internal/codex/pricingRef.ts"
import * as P from "../internal/codex/protocol.ts"
import * as SandboxSchema from "../internal/codex/sandboxSchema.ts"
import * as Env from "../internal/env.ts"
import * as Mcp from "../internal/mcp.ts"
import { tmpdir } from "../internal/node.ts"
import * as Session from "../internal/session.ts"
import { MessageId, type SteerOutcome } from "../Message.ts"
import * as Pricing from "../Pricing.ts"
import { ProcessKilled, SpendCapReached, type TurnFailure, TurnId, type TurnSucceeded } from "../Turn.ts"
import type { TokenUsage } from "../Usage.ts"
import type * as Watchdog from "../Watchdog.ts"
import {
  CodexAppServer,
  CodexRpcError,
  type Connection,
  parseUserAgentVersion,
  type ProcessExit
} from "./CodexAppServer.ts"

/**
 * The `Capabilities.provider` name.
 *
 * @since 0.13.0
 * @category constants
 */
export const provider = "codex"

/**
 * Options for `make` and `layer`.
 *
 * @since 0.13.0
 * @category models
 */
export interface Options {
  /**
   * Extra per-thread config overrides (dotted config.toml keys). effect-agent's own settings win on conflict.
   * `open` fails if a session needs hooks and this would stop them (`features.hooks = false`, or any `hooks` key).
   */
  readonly config?: Readonly<Record<string, P.JsonValue>>
  /** Environment variables for every session, status, and history call (`SessionOptions.env` overrides). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Default for `SessionOptions.watchdog.grace` (10 seconds when neither is set). */
  readonly watchdogGrace?: Duration.Input
  /** Codex's sandbox for the commands the agent runs; none (`danger-full-access`) when omitted. See `CodexSandbox`. */
  readonly sandbox?: CodexSandbox
}

/**
 * Codex's sandbox for the commands the agent runs, for
 * `CodexAgent.Options.sandbox`. Approvals are always `never`: nobody is there
 * to approve, so a command the sandbox stops fails, and the model is told.
 *
 * - `danger-full-access`: no sandbox, as when `sandbox` is omitted.
 * - `workspace-write`: commands write only in `cwd`, `/tmp` and `$TMPDIR`
 *   (more roots: `sandbox_workspace_write.writable_roots` in `config`; no temp
 *   dirs: `sandbox_workspace_write.exclude_slash_tmp` and
 *   `exclude_tmpdir_env_var`), with no network unless `config` allows it.
 * - `read-only`: commands write nowhere.
 *
 * In a sandbox Codex asks to approve every MCP call, and with approvals
 * `never` an unapproved one is refused. So a sandbox approves the tools of a
 * session's `mcpServers` (`default_tools_approval_mode = "approve"`;
 * `mcp.allow` is still their check), and says so: `mcpServerTools: "approve"`
 * is required with a sandbox, and has no place without one, where Codex asks
 * for no approval. A server in `config.toml` is callable in a sandbox only if
 * its own config approves its tools.
 *
 * @example
 * ```ts
 * import { CodexAgent } from "@jpowersdev/effect-agent/codex"
 *
 * const options: CodexAgent.Options = {
 *   sandbox: { mode: "workspace-write", mcpServerTools: "approve" }
 * }
 * ```
 *
 * @since 0.8.0
 * @category models
 */
export const CodexSandbox = SandboxSchema.CodexSandbox
/**
 * @since 0.8.0
 * @category models
 */
export type CodexSandbox = typeof CodexSandbox.Type

/**
 * The prices shipped with this release: OpenAI's pricing page on
 * `defaultPricesAsOf` (standard tier, text tokens, short-context rates, USD
 * per million tokens), with no `"*"` entry.
 *
 * @since 0.8.0
 * @category pricing
 */
export const defaultPrices: Pricing.PriceTable = Prices.prices

/**
 * The date `defaultPrices` last changed, as `YYYY-MM-DD`.
 *
 * @since 0.8.0
 * @category pricing
 */
export const defaultPricesAsOf: string = Prices.asOf

/**
 * The prices a Codex session estimates its cost and `spendCapUsd` with, read
 * when it opens; `defaultPrices` unless provided. Codex reports tokens, not
 * cost, so every Codex cost is an estimate (`Cost.source` is `"estimated"`):
 * tokens times these prices. On a plan that doesn't bill per token (a ChatGPT
 * login) that is a budgeting figure, not a bill.
 *
 * A model the table doesn't have is unpriced: its turns report no cost, and
 * `spendCapUsd` is refused for it. Add a `"*"` entry to price every model.
 *
 * @example
 * ```ts
 * import { CodexAgent } from "@jpowersdev/effect-agent/codex"
 * import { Effect } from "effect"
 *
 * // For one session, or a whole program: USD per million tokens
 * const withOurRates = <A, E, R>(self: Effect.Effect<A, E, R>) =>
 *   Effect.provideService(self, CodexAgent.CodexPricing, {
 *     ...CodexAgent.defaultPrices,
 *     "gpt-5.5": { input: 5, cachedInput: 0.5, output: 30 }
 *   })
 * ```
 *
 * @since 0.8.0
 * @category pricing
 */
export const CodexPricing: Context.Reference<Pricing.PriceTable> = PricingRef.CodexPricing

// ---------------------------------------------------------------------------
// SessionOptions -> app-server params (pure)
// ---------------------------------------------------------------------------

/**
 * effect-agent effort -> Codex `model_reasoning_effort`. `max` maps to `xhigh` (Codex's `ultra` also turns on multi-agent).
 *
 * @internal
 */
export const codexEffort = (effort: Effort): string => (effort === "max" ? "xhigh" : effort)

/**
 * `disable.tools` names -> per-thread config that removes them. Verified on
 * 0.162.1 by listing the model's tools with each switch off. Names not in
 * this table (e.g. `apply_patch`, `spawn_agent`) can't be removed per thread,
 * so they are refused when called (see `refusedTools`).
 *
 * @internal
 */
export const toolSwitches: Readonly<Record<string, Readonly<Record<string, P.JsonValue>>>> = {
  shell: { "features.shell_tool": false, "features.unified_exec": false },
  exec_command: { "features.shell_tool": false, "features.unified_exec": false },
  write_stdin: { "features.shell_tool": false, "features.unified_exec": false },
  web_search: { web_search: "disabled" },
  image_generation: { "features.image_generation": false },
  view_image: { "features.view_image": false },
  sleep: { "features.sleep_tool": false },
  goals: { "features.goals": false },
  request_user_input: { "features.default_mode_request_user_input": false }
}

const askUserNote =
  "Do not ask the user with request_user_input or request_user_input_async; choose the most reasonable option yourself and carry on."

const subagentNote =
  "Do not spawn sub-agents or use the collaboration tools (spawn_agent, send_message, followup_task, wait_agent); do the work yourself."

/**
 * The tools that ask the user without waiting for an answer, as of 0.162.1. Each
 * returns `{"accepted":true}` and the turn carries on, so with nobody there the
 * question goes nowhere. A model's catalog entry adds `request_user_input_async`
 * (`experimental_supported_tools`, as the gpt-6 family's do), and no feature takes
 * it away: verified by turning each of Codex's features the other way. They can't
 * be called from code mode's `exec`, so a hook sees every call.
 *
 * @internal
 */
export const askUserTools: ReadonlyArray<string> = ["request_user_input_async", "send_message_to_user_async"]

/**
 * The multi-agent tools of both generations (`features.multi_agent` and
 * `features.multi_agent_v2`), as of 0.162.1.
 *
 * @internal
 */
export const subagentTools: ReadonlyArray<string> = [
  "spawn_agent",
  "send_input",
  "resume_agent",
  "wait_agent",
  "close_agent",
  "followup_task",
  "interrupt_agent",
  "list_agents",
  "send_message"
]

/**
 * The tools that read MCP resources, which name a server in their arguments
 * rather than in the tool's name, so `mcp.allow` can't allow them.
 *
 * @internal
 */
export const mcpResourceTools: ReadonlyArray<string> = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource"
]

/**
 * Tools to refuse when called. Subagents are always among them when disabled,
 * because the switches can't be relied on: a model's catalog entry can select
 * multi-agent v2 regardless of them (`multi_agent_version`, as `gpt-6.1-sol`
 * does), and a resumed thread keeps the tools it started with (both verified on
 * 0.162.1). Likewise `askUserTools`, whatever the model, and with `mcp`, the
 * `mcpResourceTools` (calls to MCP tools are checked by a hook of their own;
 * see `CodexHooks.mcpCommand`).
 *
 * @internal
 */
export const refusedTools = (options: SessionOptions): ReadonlyArray<string> => [
  ...new Set([
    ...Arr.filter(options.disable?.tools ?? [], (name) => toolSwitches[name] === undefined),
    ...(options.disable?.askUser === true ? askUserTools : []),
    ...(options.disable?.subagents === true ? subagentTools : []),
    ...(options.mcp !== undefined ? mcpResourceTools : [])
  ])
]

/**
 * `SessionSettings.mcpServers` as Codex's `mcp_servers` config, their tools
 * approved where the sandbox says so (`CodexSandbox`).
 */
const codexServers = (
  servers: NonNullable<SessionOptions["mcpServers"]>,
  approve: boolean
): Record<string, P.JsonValue> =>
  pipe(
    servers,
    Record.toEntries,
    Arr.map(([name, s]): [string, P.JsonValue] => [
      name,
      {
        ...(s.type === "http"
          ? { url: s.url, ...(s.headers !== undefined && { http_headers: { ...s.headers } }) }
          : {
            command: s.command,
            ...(s.args !== undefined && { args: [...s.args] }),
            ...(s.env !== undefined && { env: { ...s.env } })
          }),
        ...(approve && { default_tools_approval_mode: "approve" })
      }
    ]),
    Record.fromEntries
  )

/**
 * The request that opens a session's thread: `thread/start` for a new one,
 * `thread/resume` to go on with one, and `thread/fork` (with `fork`) to go on
 * with a copy of one under a new id. All three take the same overrides.
 *
 * @internal
 */
export const threadRequest = (
  options: Pick<SessionOptions, "resume" | "fork">,
  overrides: P.ThreadOverrides
):
  | { readonly method: "thread/start"; readonly params: P.ThreadStartParams }
  | { readonly method: "thread/resume"; readonly params: P.ThreadResumeParams }
  | { readonly method: "thread/fork"; readonly params: P.ThreadForkParams } =>
{
  if (options.resume === undefined) return { method: "thread/start", params: { ...overrides, ephemeral: false } }
  const params = { threadId: options.resume, excludeTurns: true, ...overrides }
  return options.fork === true ? { method: "thread/fork", params } : { method: "thread/resume", params }
}

/**
 * The `turn/start` for one message. Codex takes an output schema per turn, and a session with
 * `SessionOptions.outputSchema` sends it on every one, so each turn is held to it as Claude's are.
 *
 * @internal
 */
export const turnStartParams = (
  options: Pick<SessionOptions, "effort" | "outputSchema">,
  threadId: string,
  message: { readonly input: Parameters<typeof textInput>[0]; readonly messageId: MessageId }
): P.TurnStartParams => ({
  threadId,
  input: textInput(message.input),
  clientUserMessageId: message.messageId,
  ...(options.effort !== undefined ? { effort: codexEffort(options.effort) } : {}),
  ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema } : {})
})

/**
 * Thread overrides shared by `thread/start`, `thread/resume` and `thread/fork`.
 *
 * @internal
 */
export const threadOverrides = (
  options: SessionOptions,
  extraConfig: Readonly<Record<string, P.JsonValue>> = {},
  sandbox: CodexSandbox = { mode: "danger-full-access" }
): P.ThreadOverrides => {
  // Only a sandbox asks to approve MCP calls, and a sandbox always approves mcpServers' tools.
  const approve = sandbox.mode !== "danger-full-access"
  const tools: Record<string, P.JsonValue> = {}
  for (const name of options.disable?.tools ?? []) Object.assign(tools, toolSwitches[name])
  const config: Record<string, P.JsonValue> = {
    ...extraConfig,
    // MCP isolation: no built-in codex_apps (ChatGPT apps/connectors), and no configured servers unless
    // `mcp` lets them load (a hook checks their calls; see `refusedTools`). 0.162.1 ignores
    // `mcp_servers` here for the servers in config.toml, which load regardless.
    // The session's own servers join them: the only ones (but those) without `mcp`, beside the configured ones with it.
    ...((options.mcp === undefined || options.mcpServers !== undefined) &&
      { mcp_servers: codexServers(options.mcpServers ?? {}, approve) }),
    "features.apps": false,
    ...(options.effort !== undefined ? { model_reasoning_effort: codexEffort(options.effort) } : {}),
    // `request_user_input` is already refused in Default mode; this keeps it off if the default changes.
    ...(options.disable?.askUser === true
      ? { "features.default_mode_request_user_input": false, "features.send_message_to_user_async": false }
      : {}),
    // Removes the tools where Codex honors these. Where it doesn't (see `refusedTools`), the refusal hook enforces it.
    ...(options.disable?.subagents === true ? { "features.multi_agent": false, "features.multi_agent_v2": false } : {}),
    ...tools
  }
  const instructions = Arr.filter(
    [
      options.appendSystemPrompt,
      options.disable?.askUser === true ? askUserNote : undefined,
      options.disable?.subagents === true ? subagentNote : undefined
    ],
    (s): s is string => s !== undefined && s !== ""
  )
  return {
    cwd: options.cwd,
    ...(options.model !== undefined ? { model: options.model } : {}),
    approvalPolicy: "never",
    sandbox: sandbox.mode,
    config,
    // Appends to Codex's instructions; `baseInstructions` would replace them.
    ...(instructions.length > 0 ? { developerInstructions: Arr.join(instructions, "\n\n") } : {})
  }
}

/**
 * Host variables that describe a parent agent session.
 *
 * @internal
 */
export const isNestingMarker: (name: string) => boolean = Env.isNestingMarker

/**
 * The env overrides for app-server (applied over the host env by the
 * spawner): nesting markers and Claude Code's credentials removed (Codex
 * would pass them to every command it runs), then `SessionOptions.env`.
 *
 * @internal
 */
export const sessionEnv = (
  host: Readonly<Record<string, string | undefined>>,
  overrides?: Readonly<Record<string, string | undefined>>
): Record<string, string | undefined> => Env.overrides(host, overrides, Env.claudeCredentials)

/**
 * app-server's answers for a thread it has no record of.
 *
 * @internal
 */
export const isSessionNotFoundError = (e: CodexRpcError): boolean =>
  /no rollout found|invalid session id|thread not found|thread not loaded|invalid thread id/i.test(e.message)

/**
 * `turn/steer` failed because the expected turn is no longer running.
 *
 * @internal
 */
export const isStaleSteerError = (e: CodexRpcError): boolean =>
  e.code === P.INVALID_REQUEST && /no active turn|expected active turn id|not steerable/i.test(e.message)

const textInput = (text: string): ReadonlyArray<P.UserInput> => [{ type: "text", text, text_elements: [] }]

const agentError = Session.agentError(provider)
const sessionClosed = Session.sessionClosed(provider)
const timed = Session.timed(provider)

const toAgentError = (what: string) => (e: CodexRpcError | AgentError) =>
  e._tag === "AgentError" ? e : agentError(`${what}: ${e.message}`, e)

// ---------------------------------------------------------------------------
// Turn tracking (pure)
// ---------------------------------------------------------------------------

/**
 * The turn this session is running (or starting: `turnId` is null until
 * `turn/start` answers or `turn/started` arrives).
 *
 * @internal
 */
export interface Run {
  /** Tells runs apart while `turn/start` is in flight. */
  readonly seq: number
  readonly turnId: TurnId | null
  /** Messages sent into this turn whose `userMessage` item hasn't arrived yet. */
  readonly unlanded: ReadonlyArray<MessageId>
  readonly announced: boolean
  readonly interruptRequested: boolean
  readonly spendCap: { readonly capUsd: number; readonly spentUsd: number } | null
  /** The watchdog stopped this turn. */
  readonly stalled: { readonly idleMs: number; readonly inTool: boolean } | null
  readonly agentMessages: ReadonlyArray<{ readonly text: string; readonly phase: string | null }>
  /** commandExecution items started in this turn. */
  readonly commandItems: ReadonlySet<string>
  readonly usageAtStart: TokenUsage
  readonly sawUsage: boolean
}

/**
 * Session state folded by `step`.
 *
 * @internal
 */
export interface State {
  readonly run: Run | null
  readonly nextSeq: number
  /** Thread total before this session's first model call (resumed threads carry history). */
  readonly usageBase: TokenUsage | null
  readonly sessionUsage: TokenUsage
  /** Estimated spend when the cap was reached. */
  readonly capReached: number | null
}

/**
 * `State` before any frame.
 *
 * @internal
 */
export const initialState: State = {
  run: null,
  nextSeq: 1,
  usageBase: null,
  sessionUsage: Events.zeroUsage,
  capReached: null
}

/**
 * Per-frame input to `step`.
 *
 * @internal
 */
export interface StepContext {
  readonly threadId: string
  readonly nowMs: number
  /** `mapNotification`'s own bookkeeping (announced tool calls, heartbeat throttle, rate limits). */
  readonly mapState: Events.MapState
  /** `SessionOptions.spendCapUsd`, when there is a price to estimate spend with. */
  readonly cap: { readonly capUsd: number; readonly price: Pricing.ModelPrice } | null
  /** The session has `SessionOptions.outputSchema`, sent with every `turn/start`. */
  readonly structured?: boolean
}

/**
 * What the session must do for a frame besides emitting events.
 *
 * @internal
 */
export type Command =
  /** The spend cap was reached mid-turn: stop it. */
  | { readonly _tag: "Interrupt"; readonly turnId: TurnId }
  /** Our turn completed: gather what `completeTurn` needs, then end it. */
  | { readonly _tag: "Complete"; readonly turn: P.Turn; readonly raw: P.Incoming }

/**
 * The result of `step`.
 *
 * @internal
 */
export interface Step {
  readonly state: State
  readonly events: ReadonlyArray<AgentEvent>
  readonly commands: ReadonlyArray<Command>
}

const newRun = (state: State, messages: ReadonlyArray<MessageId>): Run => ({
  seq: state.nextSeq,
  turnId: null,
  unlanded: messages,
  announced: false,
  interruptRequested: false,
  spendCap: null,
  stalled: null,
  agentMessages: [],
  commandItems: new Set(),
  usageAtStart: state.sessionUsage,
  sawUsage: false
})

/**
 * A run for `messageId`, about to be sent with `turn/start`.
 *
 * @internal
 */
export const startRun = (state: State, messageId: MessageId): State => ({
  ...state,
  run: newRun(state, [messageId]),
  nextSeq: state.nextSeq + 1
})

const updateRun = (state: State, seq: number, f: (run: Run) => Run): State =>
  state.run === null || state.run.seq !== seq ? state : { ...state, run: f(state.run) }

/**
 * `turn/start` answered: the run's turn id, unless `turn/started` already gave it.
 *
 * @internal
 */
export const runStarted = (state: State, seq: number, turnId: string): State =>
  updateRun(state, seq, (run) => ({ ...run, turnId: run.turnId ?? TurnId.make(turnId) }))

/**
 * `turn/start` failed (or timed out). If app-server announced the turn
 * anyway (`turn/started`), it is running: keep it and return its id.
 * Otherwise no turn is running.
 *
 * @internal
 */
export const runFailed = (state: State, seq: number): { readonly state: State; readonly running: TurnId | null } => {
  const run = state.run
  if (run === null || run.seq !== seq) return { state, running: null }
  if (run.announced && run.turnId !== null) return { state, running: run.turnId }
  return { state: { ...state, run: null }, running: null }
}

/**
 * Whether `steer` can go into the running turn.
 *
 * @internal
 */
export const steerable = (run: Run | null): run is Run & { readonly turnId: TurnId } =>
  run !== null && run.turnId !== null && !run.interruptRequested && run.spendCap === null && run.stalled === null

/**
 * A message steered into the run: it lands when its `userMessage` item arrives.
 *
 * @internal
 */
export const addSteer = (state: State, seq: number, messageId: MessageId): State =>
  updateRun(state, seq, (run) => ({ ...run, unlanded: [...run.unlanded, messageId] }))

/**
 * A steer that didn't go through.
 *
 * @internal
 */
export const removeSteer = (state: State, seq: number, messageId: MessageId): State =>
  updateRun(state, seq, (run) => ({ ...run, unlanded: Arr.filter(run.unlanded, (id) => id !== messageId) }))

/**
 * The caller interrupted the run.
 *
 * @internal
 */
export const markInterrupt = (state: State, seq: number): State =>
  updateRun(state, seq, (run) => ({ ...run, interruptRequested: true }))

/**
 * The watchdog is stopping turn `turnId`; unchanged (and `false`) if that turn isn't running or is already stopping.
 *
 * @internal
 */
export const markStalled = (
  state: State,
  turnId: TurnId,
  stall: { readonly idleMs: number; readonly inTool: boolean }
): { readonly state: State; readonly marked: boolean } => {
  const run = state.run
  if (run === null || run.turnId !== turnId || run.stalled !== null) return { state, marked: false }
  return { state: { ...state, run: { ...run, stalled: stall } }, marked: true }
}

const other = (state: State, raw: P.Incoming): Step => ({ state, events: [{ _tag: "Other", raw }], commands: [] })

const tokenUsage = (
  ctx: StepContext,
  state: State,
  n: P.TokenUsageNotification
): { readonly state: State; readonly commands: ReadonlyArray<Command> } => {
  const total = Events.toTokenUsage(n.tokenUsage.total)
  const usageBase = state.usageBase ?? Events.subtractUsage(total, Events.toTokenUsage(n.tokenUsage.last))
  const sessionUsage = Events.subtractUsage(total, usageBase)
  const run = state.run !== null ? { ...state.run, sawUsage: true } : null
  const next: State = { ...state, usageBase, sessionUsage, run }
  if (ctx.cap === null) return { state: next, commands: [] }
  const spent = Pricing.costOf(ctx.cap.price, sessionUsage)
  if (spent < ctx.cap.capUsd) return { state: next, commands: [] }
  const capped: State = { ...next, capReached: next.capReached ?? spent }
  if (run === null || run.turnId === null || run.spendCap !== null || run.stalled !== null || run.interruptRequested) {
    return { state: capped, commands: [] }
  }
  return {
    state: { ...capped, run: { ...run, spendCap: { capUsd: ctx.cap.capUsd, spentUsd: spent } } },
    commands: [{ _tag: "Interrupt", turnId: run.turnId }]
  }
}

/**
 * Fold one frame from app-server into the session state. A completed turn
 * isn't ended here: `Complete` asks the session to gather what
 * `completeTurn` needs first.
 *
 * @internal
 */
export const step = (ctx: StepContext, state: State, msg: P.Incoming): Step => {
  const params = (typeof msg.params === "object" && msg.params !== null ? msg.params : {}) as {
    readonly threadId?: unknown
  }
  // Subagent threads share the connection; their turns aren't ours.
  if (typeof params.threadId === "string" && params.threadId !== ctx.threadId) return other(state, msg)
  let commands: ReadonlyArray<Command> = []
  // Any other frame (a method protocol.ts doesn't name, or params that aren't an object) goes straight to `mapNotification`.
  if (!("id" in msg && msg.id !== undefined) && P.isKnownNotification(msg)) {
    switch (msg.method) {
      case "turn/started": {
        const turn = msg.params.turn as { readonly id?: unknown } | null | undefined
        if (typeof turn !== "object" || turn === null || typeof turn.id !== "string" || turn.id === "") {
          return other(state, msg)
        }
        const turnId = TurnId.make(turn.id)
        // A turn we didn't start (e.g. app-server continuing one) still gets tracked.
        const run = state.run ?? newRun(state, [])
        const nextSeq = state.run === null ? state.nextSeq + 1 : state.nextSeq
        const current = { ...run, turnId: run.turnId ?? turnId }
        if (current.turnId !== turnId || current.announced) return other({ ...state, run: current, nextSeq }, msg)
        return {
          state: { ...state, nextSeq, run: { ...current, announced: true } },
          events: [{ _tag: "TurnStarted", turnId, raw: msg }],
          commands: []
        }
      }
      case "turn/completed": {
        const turn = msg.params.turn as P.Turn | null | undefined
        if (typeof turn !== "object" || turn === null || typeof turn.id !== "string" || turn.id === "") {
          return other(state, msg)
        }
        const run = state.run
        if (run === null || (run.turnId !== null && run.turnId !== turn.id)) return other(state, msg)
        const turnId = run.turnId ?? TurnId.make(turn.id)
        return {
          state: { ...state, run: { ...run, turnId, announced: true } },
          events: run.announced ? [] : [{ _tag: "TurnStarted", turnId, raw: msg }],
          commands: [{ _tag: "Complete", turn, raw: msg }]
        }
      }
      case "thread/tokenUsage/updated": {
        const next = tokenUsage(ctx, state, msg.params)
        state = next.state
        commands = next.commands
        break
      }
      case "item/started": {
        const item = msg.params.item
        const run = state.run
        if (P.isItem(item, "userMessage")) {
          const messageId = run === null
            ? undefined
            : pipe(
              Arr.findFirst(run.unlanded, (id) => id === item.clientId),
              Option.getOrElse(() => run.unlanded[0])
            )
          if (run === null || messageId === undefined || run.turnId === null) return other(state, msg)
          return {
            state: { ...state, run: { ...run, unlanded: Arr.filter(run.unlanded, (id) => id !== messageId) } },
            events: [{ _tag: "MessageLanded", messageId, turnId: run.turnId, raw: msg }],
            commands: []
          }
        }
        if (item.type === "commandExecution" && run !== null) {
          state = { ...state, run: { ...run, commandItems: new Set(run.commandItems).add(item.id) } }
        }
        break
      }
      case "item/completed": {
        const item = msg.params.item
        if (P.isItem(item, "agentMessage") && state.run !== null) {
          const run = state.run
          state = {
            ...state,
            run: { ...run, agentMessages: [...run.agentMessages, { text: item.text ?? "", phase: item.phase ?? null }] }
          }
        }
        break
      }
    }
  }
  return { state, events: Events.mapNotification(msg, ctx.mapState, ctx.nowMs), commands }
}

/**
 * What `completeTurn` needs from outside the frame: where the session must look before ending the turn.
 *
 * @internal
 */
export const completionNeeds = (run: Run, turn: P.Turn) => ({
  /** Interrupted with commands started: app-server leaves them running. */
  killCommands: turn.status === "interrupted" && run.commandItems.size > 0,
  /** A usage-limit failure: the reset time is in the rate limits. */
  rateLimits: turn.status === "failed" && Events.errorKind(turn.error?.codexErrorInfo) === "usageLimitExceeded",
  /** An interrupt nobody asked for usually means app-server is shutting down. */
  processExit: turn.status === "interrupted" && !run.interruptRequested && run.spendCap === null && run.stalled === null
})

const turnUsageOf = (
  state: State,
  run: Run
) => (run.sawUsage ? Events.subtractUsage(state.sessionUsage, run.usageAtStart) : null)

const costOf = (price: Pricing.ModelPrice | undefined, state: State) =>
  price !== undefined ? { usd: Pricing.costOf(price, state.sessionUsage), source: "estimated" as const } : null

/**
 * End the running turn from its `turn/completed`.
 *
 * @internal
 */
export const completeTurn = (
  ctx: Pick<StepContext, "cap" | "structured">,
  state: State,
  input: {
    /** The run `Complete` was issued for. */
    readonly seq: number
    readonly turn: P.Turn
    readonly raw: P.Incoming
    readonly price: Pricing.ModelPrice | undefined
    readonly rateLimits: P.GetAccountRateLimitsResponse | null
    readonly processExit: ProcessExit | null
  }
): { readonly state: State; readonly events: ReadonlyArray<AgentEvent> } => {
  const run = state.run
  // Only the run the completion was for: if it was ended meanwhile (app-server died), nothing to do.
  if (run === null || run.seq !== input.seq || run.turnId === null) return { state, events: [] }
  const { turn } = input
  const messages = run.agentMessages.length > 0
    ? run.agentMessages
    : Arr.flatMap(
      turn.items,
      (i) => (P.isItem(i, "agentMessage") ? [{ text: i.text ?? "", phase: i.phase ?? null }] : [])
    )
  const outcome = Events.classifyOutcome(turn, {
    interruptRequested: run.interruptRequested,
    spendCap: run.spendCap,
    capUsd: ctx.cap?.capUsd ?? null,
    processExit: input.processExit,
    finalText: Events.finalTextOf(messages),
    rateLimits: input.rateLimits,
    stalled: run.stalled,
    structured: ctx.structured === true
  })
  return {
    state: { ...state, run: null },
    events: [
      {
        _tag: "TurnEnded",
        turnId: run.turnId,
        outcome,
        usage: turnUsageOf(state, run),
        cost: costOf(input.price, state),
        raw: input.raw
      }
    ]
  }
}

/**
 * app-server died: the running turn ends `dead` (or `Stalled`, if the watchdog killed it).
 *
 * @internal
 */
export const stepExit = (
  state: State,
  dead: ProcessKilled,
  exit: ProcessExit,
  price: Pricing.ModelPrice | undefined
): { readonly state: State; readonly events: ReadonlyArray<AgentEvent> } => {
  const run = state.run
  if (run === null || run.turnId === null) return { state: { ...state, run: null }, events: [] }
  const outcome = run.stalled !== null ? Events.stalledFailure(run.stalled) : dead
  return {
    state: { ...state, run: null },
    events: [
      {
        _tag: "TurnEnded",
        turnId: run.turnId,
        outcome,
        usage: turnUsageOf(state, run),
        cost: costOf(price, state),
        raw: { exit }
      }
    ]
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** A message waiting for its turn: `started` is the turn it started or landed in, or why it never did. */
interface Queued {
  readonly messageId: MessageId
  readonly input: string
  readonly started: Deferred.Deferred<TurnId, AgentError | SessionClosed | TurnFailure>
}

/** A message that never reached a turn, as `send` and `steer` report it. */
const asAgentError = (e: AgentError | SessionClosed | TurnFailure): AgentError | SessionClosed =>
  e._tag === "AgentError" || e._tag === "SessionClosed" ? e : agentError(e.message, e)

/** A failed request's cause as an `AgentError`. */
const causeError = (what: string, cause: Cause.Cause<CodexRpcError | AgentError>): AgentError => {
  const error = Cause.findErrorOption(cause)
  return Option.isSome(error)
    ? toAgentError(what)(error.value)
    : agentError(`${what}: ${Cause.pretty(cause)}`, Cause.squash(cause))
}

/** How a session's lifetime is going (owned by its actor). */
type Life =
  | { readonly _tag: "Open" }
  /** `end` is closing the connection. */
  | { readonly _tag: "Closing" }
  /**
   * The session gave up on app-server (`reason`: it stopped answering; null:
   * a stalled turn's kill, or a lost connection) and waits for the transport
   * to finish ending. Nothing more is started.
   */
  | { readonly _tag: "Failing"; readonly reason: string | null }
  /** Over: `error` is what `end` reports (null: ended cleanly). */
  | { readonly _tag: "Ended"; readonly error: AgentError | null }

/** A request's result as the actor gets it: none if it timed out. */
type Answer<A> = Option.Option<Exit.Exit<A, CodexRpcError | AgentError>>

/** The actor's answer to `send`, `turn` and `steer`. */
type SubmitReply =
  | { readonly _tag: "Unavailable"; readonly error: SessionClosed }
  | { readonly _tag: "CapReached"; readonly spent: number }
  | { readonly _tag: "Queued"; readonly q: Queued; readonly starting: boolean }
  | { readonly _tag: "Landed"; readonly turnId: TurnId }
  | { readonly _tag: "Failed"; readonly error: AgentError }

/** Everything the session's actor handles, one at a time. */
type Input =
  | { readonly _tag: "Frame"; readonly msg: P.Incoming }
  | { readonly _tag: "TransportEnded"; readonly exit: ProcessExit }
  | { readonly _tag: "Started"; readonly seq: number; readonly answer: Answer<P.TurnStartResponse> }
  | {
    readonly _tag: "Completed"
    readonly seq: number
    readonly rateLimits: P.GetAccountRateLimitsResponse | null
    readonly processExit: ProcessExit | null
    /** A request found the connection gone. */
    readonly lost: boolean
  }
  | {
    readonly _tag: "Submit"
    readonly input: string
    readonly front: boolean
    readonly messageId: MessageId
    readonly reply: Deferred.Deferred<SubmitReply>
  }
  | {
    readonly _tag: "Steer"
    readonly input: string
    readonly messageId: MessageId
    readonly reply: Deferred.Deferred<SubmitReply>
  }
  | {
    readonly _tag: "Steered"
    readonly input: string
    readonly messageId: MessageId
    readonly seq: number
    readonly answer: Answer<P.TurnSteerResponse>
    readonly reply: Deferred.Deferred<SubmitReply>
    /** Its entry in `outstanding`. */
    readonly token: object
  }
  | { readonly _tag: "Interrupt"; readonly reply: Deferred.Deferred<TurnId | null, SessionClosed | AgentError> }
  | {
    readonly _tag: "Interrupted"
    readonly turnId: TurnId
    readonly answer: Answer<P.ClientRequests["turn/interrupt"]["result"]>
    readonly reply: Deferred.Deferred<TurnId | null, SessionClosed | AgentError>
    /** Its entry in `outstanding`. */
    readonly token: object
  }
  | { readonly _tag: "Stall"; readonly expiry: Watchdog.Expiry; readonly reply: Deferred.Deferred<boolean> }
  | { readonly _tag: "Kill" }
  | { readonly _tag: "End"; readonly reply: Deferred.Deferred<void, AgentError> }
  | { readonly _tag: "Closed" }

/** A request failed because the connection is gone (the transport's own error), not with app-server's answer. */
const lostIn = (exit: Exit.Exit<unknown, CodexRpcError | AgentError>): boolean =>
  Exit.isFailure(exit) && exit.cause.pipe(Cause.findErrorOption, Option.exists((e) => e._tag === "AgentError"))

/**
 * The flags that make each set of hook flags run, kept for the layer where
 * hooks are on. Where they're off the answer depends on the user's hooks at the
 * time, so it's found for each session.
 */
type TrustCache = Map<string, ReadonlyArray<string>>

const listHooks = (conn: Connection, cwd: string) =>
  timed("hooks/list", conn.request("hooks/list", { cwds: [cwd] })).pipe(
    Effect.mapError(toAgentError("hooks/list failed"))
  )

/**
 * The flags that make `plan`'s hooks run. A hook's hash is only known by asking
 * app-server, on a process of its own so that a recording holds just the
 * session's. A replayed connection runs no commands: nothing to trust.
 */
const findHookFlags = (
  connect: (args: ReadonlyArray<string>) => Effect.Effect<Connection, AgentError, Scope.Scope>,
  cwd: string,
  plan: Hooks.Plan
) => {
  const list = (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function*() {
        const conn = yield* connect(args)
        return conn.pid === null ? null : yield* listHooks(conn, cwd)
      })
    )
  return Effect.gen(function*() {
    const listed = yield* list(plan.flags)
    if (listed === null) return { flags: [], lasting: true }
    const own = Hooks.ownHooks(plan, listed)
    if (own.length === plan.hookCount) return { flags: Hooks.stateFlags(own), lasting: true }
    const all = yield* list([...plan.flags, ...Hooks.hooksOn])
    if (all === null) return { flags: [], lasting: false }
    return {
      flags: [...Hooks.hooksOn, ...Hooks.stateFlags(Hooks.ownHooks(plan, all), Hooks.otherHooks(plan, all))],
      lasting: false
    }
  })
}

/** A connection that will run `plan`'s hooks. Skipped hooks would let refused tools run, so it fails without them. */
const connectWithHooks = (
  connect: (args: ReadonlyArray<string>) => Effect.Effect<Connection, AgentError, Scope.Scope>,
  cwd: string,
  plan: Hooks.Plan,
  cache: TrustCache,
  codexHome: string
) =>
  Effect.gen(function*() {
    const problemOn = (conn: Connection) =>
      conn.pid === null
        ? Effect.succeed(null)
        : listHooks(conn, cwd).pipe(
          Effect.map((listed) => Hooks.notRunnable(plan, listed)),
          Effect.tapError(() => conn.close)
        )
    const key = Arr.join([codexHome, ...plan.flags], "\0")
    const known = cache.get(key)
    if (known !== undefined) {
      const conn = yield* connect([...plan.flags, ...known])
      if ((yield* problemOn(conn)) === null) return conn
      // Hooks were turned off since, or this session's `CODEX_HOME` has them off.
      cache.delete(key)
      yield* conn.close
    }
    const found = yield* findHookFlags(connect, cwd, plan)
    const conn = yield* connect([...plan.flags, ...found.flags])
    const problem = yield* problemOn(conn)
    if (problem !== null) {
      yield* conn.close
      return yield* agentError(`cannot install hooks: ${problem}`, Session.HooksNotRun.make({ message: problem }))
    }
    if (found.lasting) cache.set(key, found.flags)
    return conn
  })

const deathOf = (exit: ProcessExit) =>
  ProcessKilled.make({
    message: `codex app-server exited (${exit.signal ?? `code ${exit.exitCode}`})`,
    signal: exit.signal,
    exitCode: exit.exitCode
  })

const openSession = Effect.fn("CodexAgent.open")(function*(
  server: CodexAppServer["Service"],
  agentOptions: Options,
  options: SessionOptions,
  trustCache: TrustCache,
  sessionScope: Scope.Closeable
) {
  const invalid = Session.optionsProblem(options) ??
    Mcp.serverNameProblem(options.mcpServers, provider) ??
    Session.exactToolNamesProblem(
      options.disable?.tools,
      "disable.tools",
      provider,
      "use hooks.beforeTool with refuseTool() for argument-level rules"
    )
  if (invalid !== null) return yield* agentError(invalid)
  const overrides = threadOverrides(options, agentOptions.config, agentOptions.sandbox)
  const pricing = yield* CodexPricing
  const capUsd = options.spendCapUsd
  if (capUsd !== undefined) {
    if (options.model !== undefined && Pricing.priceFor(pricing, options.model) === undefined) {
      return yield* agentError(`spendCapUsd: no price for model ${options.model}`)
    }
  }

  const scopeClosed = Deferred.makeUnsafe<void>()
  // Registered first so LIFO finalization marks `scopeClosed` only after the hook relay,
  // transport (including recording claim), and actor fibers have all finished tearing down.
  yield* Effect.addFinalizer(() => Effect.sync(() => void Deferred.doneUnsafe(scopeClosed, Exit.void)))

  const hookPlan = Hooks.plan(options.hooks, refusedTools(options), options.mcp !== undefined)
  const stopper = hookPlan !== null ? Hooks.stoppedByConfig(agentOptions.config) : null
  if (stopper !== null) {
    const problem = `CodexAgent.layer's config sets ${stopper}, which would stop them`
    return yield* agentError(`cannot install hooks: ${problem}`, Session.HooksNotRun.make({ message: problem }))
  }
  /** Commands that failed, until `afterTool` asks about them. */
  const failedCalls = new Set<string>()
  const socket = hookPlan?.relay === true
    ? yield* Hooks.serve(
      options.hooks ?? {},
      (callId) => failedCalls.delete(callId),
      options.mcp !== undefined ? Mcp.policy(options.mcp) : undefined
    )
    : null
  const hostEnv = Env.host()
  const baseEnv = sessionEnv(hostEnv, { ...agentOptions.env, ...options.env })
  const codexHome = "CODEX_HOME" in baseEnv ? (baseEnv["CODEX_HOME"] ?? "") : (hostEnv["CODEX_HOME"] ?? "")
  const env = { ...baseEnv, ...(socket !== null && { [Hooks.socketVariable]: socket }) }
  const connect = (args: ReadonlyArray<string>) =>
    server.connect({ cwd: options.cwd, env, ...(args.length > 0 && { args }) })
  const conn: Connection = hookPlan !== null
    ? yield* connectWithHooks(connect, options.cwd, hookPlan, trustCache, codexHome)
    : yield* connect([])
  const version = parseUserAgentVersion(conn.initialize.userAgent)
  // A failed open must not leave app-server running until the caller's scope closes.
  const closeOnError = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.tapError(self, () => conn.close)

  const opening = threadRequest(options, overrides)
  const resumed = opening.method !== "thread/start"
  const started: P.ThreadStartResponse = opening.method === "thread/start"
    ? yield* timed(opening.method, conn.request(opening.method, opening.params)).pipe(
      Effect.mapError(toAgentError("thread/start failed")),
      closeOnError
    )
    : yield* timed(opening.method, conn.request(opening.method, opening.params)).pipe(
      Effect.catchTag("CodexRpcError", (e) =>
        Effect.fail(
          isSessionNotFoundError(e)
            ? SessionNotFound.make({ message: e.message, sessionId: SessionId.make(opening.params.threadId) })
            : agentError(`${opening.method} failed: ${e.message}`, e)
        )),
      closeOnError
    )

  const threadId = started.thread.id
  yield* Effect.annotateCurrentSpan({ provider, sessionId: threadId, resume: resumed })
  const model = started.model ?? started.thread.model ?? null
  const price = Pricing.priceFor(pricing, model)
  if (capUsd !== undefined && price === undefined) {
    yield* conn.close
    return yield* agentError(`spendCapUsd: no price for model ${model ?? "(unknown)"}`)
  }
  const cap = capUsd !== undefined && price !== undefined ? { capUsd, price } : null

  const runtime = yield* Session.make({
    provider,
    watchdog: options.watchdog,
    watchdogGrace: agentOptions.watchdogGrace
  })
  const { turns } = runtime
  const scope = yield* Effect.scope
  yield* runtime.emit({
    _tag: "SessionStarted",
    sessionId: SessionId.make(threadId),
    provider,
    version,
    model,
    resumed,
    raw: { method: opening.method, result: started }
  })

  // ---- the session actor ----
  //
  // One fiber owns all of the state below and handles one input at a time,
  // without waiting on anything outside it: requests run in their own fibers
  // and come back as inputs. So there is no window between deciding on the
  // state and acting on it for another fiber to change it in.

  const mapState = Events.makeMapState(options.stream)
  let state = initialState
  /** Messages waiting for the running turn to end. */
  const queue: Array<Queued> = []
  /** Messages whose turn/start was sent, by run, until their start is settled. */
  const claimed = new Map<number, Queued>()
  /** `end` was called: no new messages; close once the queue and the running turn are done. */
  let endRequested = false
  const endWaiters: Array<Deferred.Deferred<void, AgentError>> = []
  /** app-server's death, once seen (it is final before the transport has finished ending). */
  let dead: ProcessKilled | null = null
  /** The turn whose completion is gathering what it needs, and frames that arrived meanwhile. */
  let completing: { readonly seq: number; readonly turn: P.Turn; readonly raw: P.Incoming } | null = null
  const held: Array<P.Incoming> = []
  let life: Life = { _tag: "Open" }
  /**
   * Callers whose reply went with a request (steer, interrupt), until its
   * answer comes back. If the session's scope closes first, that request's
   * fiber is interrupted and never answers, so the finalizer settles these.
   */
  const outstanding = new Map<object, (error: SessionClosed) => void>()

  const inbox = yield* Queue.unbounded<Input>()
  const tell = (input: Input) => Effect.asVoid(Queue.offer(inbox, input))
  /** Ask the actor, and wait for its answer; at once if the session is over. */
  const ask = <A, E>(
    make: (reply: Deferred.Deferred<A, E>) => Input,
    over: () => Exit.Exit<A, E>
  ): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      if (life._tag === "Ended") return over()
      const reply = Deferred.makeUnsafe<A, E>()
      Queue.offerUnsafe(inbox, make(reply))
      return Deferred.await(reply)
    })
  /** Run `self` in the session's scope, sending its result back to the actor. */
  const launch = <A>(self: Effect.Effect<A>, back?: (a: A) => Input) =>
    (back === undefined ? self : Effect.flatMap(self, (a) => tell(back(a)))).pipe(Effect.forkIn(scope), Effect.asVoid)

  /** A request to app-server, under the request timeout: none if it timed out, else how it ended. */
  const send = <M extends P.ClientMethod>(method: M, params: P.ClientRequests[M]["params"]) =>
    conn.request(method, params).pipe(Effect.exit, Effect.timeoutOption(Session.requestTimeout))

  const capFailure = (spent: number) =>
    SpendCapReached.make({
      message: `estimated spend $${spent.toFixed(4)} reached the cap of $${capUsd}`,
      capUsd: capUsd ?? null,
      spentUsd: spent,
      estimated: true
    })

  /** Why a call can't go in now; null if it can. `interrupt` still can while `end` waits. */
  const unavailable = (forInterrupt = false): SessionClosed | null => {
    switch (life._tag) {
      case "Ended":
        return sessionClosed(
          dead !== null
            ? `session is gone: ${dead.message}`
            : life.error !== null
            ? life.error.message
            : "session has ended"
        )
      case "Failing":
        return sessionClosed(
          `session is gone: ${
            life.reason ?? (dead !== null ? dead.message : "lost the connection to codex app-server")
          }`
        )
      case "Closing":
        return sessionClosed("session has ended")
      case "Open":
        return endRequested && !forInterrupt ? sessionClosed("session has ended") : null
    }
    return life satisfies never
  }

  /** Settle the start of run `seq`'s message (the answer, or the turn's announcement, whichever is first). */
  const settleStart = (seq: number, exit: Exit.Exit<TurnId, AgentError | SessionClosed | TurnFailure>) => {
    const q = claimed.get(seq)
    if (q === undefined) return false
    claimed.delete(seq)
    Deferred.doneUnsafe(q.started, exit)
    return true
  }

  /** Every message still waiting to start (queued, or with its turn/start in flight) fails with `error`. */
  const failWaiting = (error: AgentError | SessionClosed | TurnFailure) => {
    for (const q of queue.splice(0)) Deferred.doneUnsafe(q.started, Exit.fail(error))
    for (const seq of Arr.fromIterable(claimed.keys())) settleStart(seq, Exit.fail(error))
  }

  /** The session gave up on app-server, or lost it: nothing more is started, and the transport's end finishes it. */
  const fail = (reason: string | null) => {
    if (life._tag === "Open") life = { _tag: "Failing", reason }
  }

  /** The session is over: `end` callers get `error` (none: it ended cleanly). */
  const finish = (
    error: AgentError | null,
    streamError: AgentError | null = error,
    waiters?: AgentError | SessionClosed
  ) =>
    Effect.suspend(() => {
      life = { _tag: "Ended", error }
      for (const w of endWaiters.splice(0)) Deferred.doneUnsafe(w, error === null ? Exit.void : Exit.fail(error))
      return runtime.end(streamError, waiters)
    })

  /** Kill the commands an interrupted turn left running (app-server doesn't). Whether the connection was lost meanwhile. */
  const killTurnCommands = (run: Run) =>
    Effect.gen(function*() {
      const list = yield* send("thread/backgroundTerminals/list", { threadId })
      if (Option.isNone(list) || Exit.isFailure(list.value)) return Option.isSome(list) && lostIn(list.value)
      for (const terminal of list.value.value.data) {
        if (!run.commandItems.has(terminal.itemId)) continue
        const done = yield* send("thread/backgroundTerminals/terminate", { threadId, processId: terminal.processId })
        if (Option.isSome(done) && lostIn(done.value)) return true
      }
      return false
    })

  /** Gather what a completed turn needs from outside the frame (a separate fiber: it may wait on app-server). */
  const gatherCompletion = (run: Run, c: Extract<Command, { _tag: "Complete" }>) =>
    Effect.gen(function*() {
      const needs = completionNeeds(run, c.turn)
      let lost = needs.killCommands ? yield* killTurnCommands(run) : false
      let rateLimits: P.GetAccountRateLimitsResponse | null = null
      if (needs.rateLimits && !lost) {
        const read = yield* send("account/rateLimits/read", undefined)
        if (Option.isSome(read)) {
          if (Exit.isSuccess(read.value)) rateLimits = read.value.value
          else lost = lostIn(read.value)
        }
      }
      const processExit = needs.processExit
        ? yield* conn.exit.pipe(Effect.timeoutOption(Duration.seconds(1)), Effect.map(Option.getOrNull))
        : null
      return { _tag: "Completed", seq: run.seq, rateLimits, processExit, lost } satisfies Input
    })

  /** Close the session's child scope from outside the actor once terminal cleanup finishes. */
  const closeSessionScope = () => Effect.forkDetach(Scope.close(sessionScope, Exit.void)).pipe(Effect.asVoid)

  /** Start the next queued message if nothing is running, or close if `end` is waiting and nothing is left. */
  const drive: Effect.Effect<void> = Effect.suspend(() => {
    if (life._tag !== "Open" || dead !== null || state.run !== null) return Effect.void
    if (state.capReached !== null) {
      const failure = capFailure(state.capReached)
      const dropped = queue.splice(0)
      for (const q of dropped) Deferred.doneUnsafe(q.started, Exit.fail(failure))
      if (dropped.length > 0) {
        return runtime
          .emitAll(
            Arr.map(dropped, (q) => ({
              _tag: "MessageDropped" as const,
              messageId: q.messageId,
              reason: failure.message,
              raw: null
            }))
          )
          .pipe(Effect.andThen(drive))
      }
    }
    const q = queue.shift()
    if (q !== undefined) {
      state = startRun(state, q.messageId)
      const seq = state.nextSeq - 1
      claimed.set(seq, q)
      return launch(
        send("turn/start", turnStartParams(options, threadId, q)),
        (answer): Input => ({ _tag: "Started", seq, answer })
      )
    }
    if (!endRequested) return Effect.void
    life = { _tag: "Closing" }
    return launch(conn.close, (): Input => ({ _tag: "Closed" }))
  })

  /** A frame from app-server: fold it into the state; a completed turn first gathers what it needs. */
  const onFrame = (msg: P.Incoming): Effect.Effect<void> =>
    Effect.gen(function*() {
      if (completing !== null) {
        held.push(msg)
        return
      }
      const nowMs = yield* Clock.currentTimeMillis
      const result = step({ threadId, nowMs, mapState, cap }, state, msg)
      state = result.state
      yield* runtime.emitAll(result.events)
      // app-server announced the turn: its message has started, answer or not.
      const run = state.run
      if (run !== null && run.announced && run.turnId !== null) settleStart(run.seq, Exit.succeed(run.turnId))
      for (const c of result.commands) {
        if (c._tag === "Interrupt") {
          yield* launch(send("turn/interrupt", { threadId, turnId: c.turnId }).pipe(Effect.asVoid))
        } else if (state.run !== null) {
          completing = { seq: state.run.seq, turn: c.turn, raw: c.raw }
          yield* launch(gatherCompletion(state.run, c), (input) => input)
        }
      }
    })

  /** End the completing turn with what is known, then take the frames held while it gathered. */
  const complete = (rateLimits: P.GetAccountRateLimitsResponse | null, processExit: ProcessExit | null) =>
    Effect.gen(function*() {
      if (completing === null) return
      const { seq, turn, raw } = completing
      completing = null
      // app-server is gone: final before the turn ends and anyone is told.
      if (processExit !== null) dead ??= deathOf(processExit)
      const done = completeTurn({ cap, structured: options.outputSchema !== undefined }, state, {
        seq,
        turn,
        raw,
        price,
        rateLimits,
        processExit
      })
      state = done.state
      yield* runtime.emitAll(done.events)
      for (const msg of held.splice(0)) yield* onFrame(msg)
    })

  const process = (input: Input): Effect.Effect<void> =>
    Effect.gen(function*() {
      if (life._tag === "Ended") return reject(input)
      switch (input._tag) {
        case "Frame":
          yield* onFrame(input.msg)
          return yield* drive
        case "Completed":
          if (completing?.seq !== input.seq) return undefined
          if (input.lost) fail(null)
          yield* complete(input.rateLimits, input.processExit)
          return yield* drive
        case "Started": {
          const { seq, answer } = input
          if (Option.isSome(answer) && Exit.isSuccess(answer.value)) {
            const rawTurn = (answer.value.value as { readonly turn?: { readonly id?: unknown } | null } | null)?.turn
            if (
              typeof rawTurn === "object" && rawTurn !== null && typeof rawTurn.id === "string" && rawTurn.id !== ""
            ) {
              state = runStarted(state, seq, rawTurn.id)
              settleStart(seq, Exit.succeed(TurnId.make(rawTurn.id)))
              return undefined
            }
            if (!claimed.has(seq)) return undefined
            const q = claimed.get(seq)
            state = runFailed(state, seq).state
            const error = agentError("turn/start failed: invalid response (missing turn.id)")
            settleStart(seq, Exit.fail(error))
            if (q !== undefined) {
              yield* runtime.emit({ _tag: "MessageDropped", messageId: q.messageId, reason: error.message, raw: null })
            }
            fail("codex app-server returned an invalid turn/start response")
            return yield* launch(conn.kill)
          }
          // `turn/started` already settled it: the turn ran (or runs), whatever this answer is.
          if (!claimed.has(seq)) return undefined
          const q = claimed.get(seq)
          state = runFailed(state, seq).state
          if (Option.isSome(answer) && Exit.isFailure(answer.value)) {
            const exit = answer.value
            const error = causeError("turn/start failed", exit.cause)
            settleStart(seq, Exit.fail(error))
            if (q !== undefined) {
              yield* runtime.emit({ _tag: "MessageDropped", messageId: q.messageId, reason: error.message, raw: null })
            }
            // An error answer: the next message goes. The connection gone: wait for the transport to end.
            if (lostIn(exit)) fail(null)
            return yield* drive
          }
          // No answer, and no `turn/started`: whether that turn will run can't be known, and
          // starting another could run two at once. app-server has stopped answering: stop it.
          const error = agentError(
            `turn/start: no answer within ${Duration.format(Session.requestTimeout)}; stopping codex app-server`
          )
          settleStart(seq, Exit.fail(error))
          if (q !== undefined) {
            yield* runtime.emit({ _tag: "MessageDropped", messageId: q.messageId, reason: error.message, raw: null })
          }
          fail("codex app-server stopped answering")
          yield* Effect.logError(error.message)
          return yield* launch(conn.kill)
        }
        case "Submit": {
          const error = unavailable()
          if (error !== null) return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
          if (state.capReached !== null && !input.front) {
            return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "CapReached", spent: state.capReached }))
          }
          const q: Queued = { messageId: input.messageId, input: input.input, started: Deferred.makeUnsafe() }
          if (input.front) queue.unshift(q)
          else queue.push(q)
          yield* drive
          return Deferred.doneUnsafe(
            input.reply,
            Exit.succeed({ _tag: "Queued", q, starting: claimed.get(state.run?.seq ?? -1) === q })
          )
        }
        case "Steer": {
          const error = unavailable()
          if (error !== null) return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
          if (state.capReached !== null) {
            return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "CapReached", spent: state.capReached }))
          }
          const run = state.run
          if (!steerable(run)) {
            return yield* process({
              _tag: "Submit",
              input: input.input,
              front: true,
              messageId: input.messageId,
              reply: input.reply
            })
          }
          state = addSteer(state, run.seq, input.messageId)
          const steering = send("turn/steer", {
            threadId,
            input: textInput(input.input),
            expectedTurnId: run.turnId,
            clientUserMessageId: input.messageId
          })
          const token = {}
          outstanding.set(
            token,
            (e) => Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error: e }))
          )
          return yield* launch(
            steering,
            (answer): Input => ({ ...input, _tag: "Steered", seq: run.seq, answer, token })
          )
        }
        case "Steered": {
          outstanding.delete(input.token)
          const { answer, reply } = input
          if (Option.isSome(answer) && Exit.isSuccess(answer.value)) {
            return Deferred.doneUnsafe(
              reply,
              Exit.succeed({ _tag: "Landed", turnId: TurnId.make(answer.value.value.turnId) })
            )
          }
          state = removeSteer(state, input.seq, input.messageId)
          if (Option.isNone(answer)) {
            return Deferred.doneUnsafe(
              reply,
              Exit.succeed({
                _tag: "Failed",
                error: agentError(`turn/steer: no answer within ${Duration.format(Session.requestTimeout)}`)
              })
            )
          }
          const exit = answer.value
          if (Exit.isSuccess(exit)) return undefined
          const failure = Cause.findErrorOption(exit.cause)
          // The turn ended first: this message starts the next turn, ahead of anything queued.
          if (Option.isSome(failure) && failure.value._tag === "CodexRpcError" && isStaleSteerError(failure.value)) {
            return yield* process({
              _tag: "Submit",
              input: input.input,
              front: true,
              messageId: input.messageId,
              reply
            })
          }
          if (lostIn(exit)) fail(null)
          return Deferred.doneUnsafe(
            reply,
            Exit.succeed({ _tag: "Failed", error: causeError("turn/steer failed", exit.cause) })
          )
        }
        case "Interrupt": {
          const error = unavailable(true)
          if (error !== null) return Deferred.doneUnsafe(input.reply, Exit.fail(error))
          const run = state.run
          if (run === null || run.turnId === null) return Deferred.doneUnsafe(input.reply, Exit.succeed(null))
          if (run.interruptRequested) return Deferred.doneUnsafe(input.reply, Exit.succeed(run.turnId))
          state = markInterrupt(state, run.seq)
          const turnId = run.turnId
          const token = {}
          outstanding.set(token, (e) => Deferred.doneUnsafe(input.reply, Exit.fail(e)))
          return yield* launch(send("turn/interrupt", { threadId, turnId }), (answer): Input => ({
            _tag: "Interrupted",
            turnId,
            answer,
            reply: input.reply,
            token
          }))
        }
        case "Interrupted": {
          outstanding.delete(input.token)
          const { answer, reply } = input
          if (Option.isNone(answer)) {
            return Deferred.doneUnsafe(
              reply,
              Exit.fail(agentError(`turn/interrupt: no answer within ${Duration.format(Session.requestTimeout)}`))
            )
          }
          const exit = answer.value
          // An error answer: already finished, so the turn ends on its own.
          if (Exit.isSuccess(exit) || !lostIn(exit)) return Deferred.doneUnsafe(reply, Exit.succeed(input.turnId))
          fail(null)
          return Deferred.doneUnsafe(reply, Exit.fail(causeError("turn/interrupt failed", exit.cause)))
        }
        case "Stall": {
          const marked = markStalled(state, input.expiry.turnId, input.expiry)
          state = marked.state
          return Deferred.doneUnsafe(input.reply, Exit.succeed(marked.marked && life._tag === "Open"))
        }
        case "Kill":
          if (life._tag !== "Open" && life._tag !== "Closing") return undefined
          life = { _tag: "Failing", reason: null }
          return yield* launch(conn.kill)
        case "End":
          switch (life._tag) {
            case "Failing":
              // Already a failure; with a reason, it is known now.
              if (life.reason !== null) {
                return Deferred.doneUnsafe(input.reply, Exit.fail(agentError(`session is gone: ${life.reason}`)))
              }
              endWaiters.push(input.reply)
              return undefined
            case "Closing":
              endWaiters.push(input.reply)
              return undefined
            case "Open":
              endRequested = true
              endWaiters.push(input.reply)
              return yield* drive
          }
          return undefined
        case "Closed":
          if (life._tag === "Closing") {
            return yield* finish(null).pipe(Effect.andThen(closeSessionScope()))
          }
          return undefined
        case "TransportEnded": {
          // Our own close: app-server has exited, but the close still cleans up (stops what
          // it left running, flushes the recording). `Closed` ends the session once it has.
          if (life._tag === "Closing") return undefined
          // A turn completing as app-server goes: it ends with what is known.
          if (completing !== null) yield* complete(null, input.exit)
          const death = (dead ??= deathOf(input.exit))
          const ended = stepExit(state, death, input.exit, price)
          state = ended.state
          yield* runtime.emitAll(ended.events)
          failWaiting(death)
          const reason = life._tag === "Failing" ? life.reason : null
          return yield* finish(agentError(`session is gone: ${reason ?? death.message}`), agentError(death.message))
            .pipe(Effect.andThen(closeSessionScope()))
        }
      }
      return undefined
    })

  /** An input that arrived after the end: its caller is told the session is over. */
  const reject = (input: Input) => {
    const error = unavailable(input._tag === "Interrupt") ?? sessionClosed("session has ended")
    switch (input._tag) {
      case "Submit":
      case "Steer":
      case "Steered":
        return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
      case "Interrupt":
      case "Interrupted":
        return Deferred.doneUnsafe(input.reply, Exit.fail(error))
      case "Stall":
        return Deferred.doneUnsafe(input.reply, Exit.succeed(false))
      case "End":
        return Deferred.doneUnsafe(
          input.reply,
          life._tag === "Ended" && life.error !== null ? Exit.fail(life.error) : Exit.void
        )
    }
    return undefined
  }

  // Closing the session's scope: the actor has been interrupted (waiting for an input) by now, so
  // this is the only one touching the state. A failure already recorded stays the ending.
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      // Inputs the actor didn't get to: their callers are told the session is over.
      const left: Array<Input> = []
      for (
        let next = Queue.takeUnsafe(inbox);
        next !== undefined && Exit.isSuccess(next);
        next = Queue.takeUnsafe(inbox)
      ) {
        left.push(next.value)
      }
      const settleOutstanding = () => {
        const error = unavailable(true) ?? sessionClosed("session closed")
        for (const settle of outstanding.values()) settle(error)
        outstanding.clear()
      }
      if (life._tag === "Ended") {
        for (const input of left) reject(input)
        settleOutstanding()
        return Effect.void
      }
      const failure = life._tag === "Failing" || dead !== null
        ? agentError(
          `session is gone: ${
            (life._tag === "Failing" ? life.reason : null) ?? dead?.message ?? "lost the connection to codex app-server"
          }`
        )
        : null
      const waiting = failure ?? sessionClosed("session closed")
      failWaiting(waiting)
      return finish(failure, failure, waiting).pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const input of left) reject(input)
            settleOutstanding()
          })
        )
      )
    })
  )

  // Interruptible only while waiting for an input: once one is taken it is handled, so its
  // caller's reply can't be dropped between the take and the handling.
  yield* Effect.uninterruptibleMask((restore) => restore(Queue.take(inbox)).pipe(Effect.flatMap(process))).pipe(
    Effect.forever,
    Effect.forkScoped
  )
  yield* conn.incoming.pipe(
    Stream.runForEach((msg) =>
      Effect.suspend(() => {
        const failed = options.hooks?.afterTool !== undefined ? Hooks.failedCallId(msg) : null
        if (failed !== null) failedCalls.add(failed)
        return tell({ _tag: "Frame", msg })
      })
    ),
    Effect.andThen(conn.exit),
    Effect.flatMap((exit) => tell({ _tag: "TransportEnded", exit })),
    Effect.forkScoped
  )

  // A stalled turn is interrupted (its completion then terminates its commands, as for
  // any interrupt). If it hasn't ended within the grace period, app-server is
  // unresponsive: kill it, which ends the turn (still `Stalled`) and the session.
  yield* runtime.supervise({
    stall: (expiry) => ask<boolean, never>((reply) => ({ _tag: "Stall", expiry, reply }), () => Exit.succeed(false)),
    interrupt: (expiry) => timed("turn/interrupt", conn.request("turn/interrupt", { threadId, turnId: expiry.turnId })),
    kill: tell({ _tag: "Kill" })
  })

  // ---- public API: each call asks the actor ----

  const over = <A>(): Exit.Exit<A, SessionClosed | AgentError> =>
    Exit.fail(unavailable(true) ?? sessionClosed("session has ended"))

  const submit = (input: string) =>
    ask<SubmitReply, never>(
      (reply) => ({ _tag: "Submit", input, front: false, messageId: Session.newMessageId(), reply }),
      () => Exit.succeed({ _tag: "Unavailable", error: unavailable() ?? sessionClosed("session has ended") })
    )

  const sendMessage = Effect.fn("CodexAgent.send")(function*(input: string) {
    const r = yield* submit(input)
    if (r._tag === "Unavailable") return yield* r.error
    if (r._tag === "CapReached") return yield* agentError(capFailure(r.spent).message)
    if (r._tag !== "Queued") return yield* agentError("unexpected answer")
    // A message that started a turn reports a failed `turn/start`; a queued one returns at once.
    if (r.starting || (yield* Deferred.isDone(r.q.started))) {
      yield* Deferred.await(r.q.started).pipe(Effect.mapError(asAgentError))
    }
    return r.q.messageId
  })

  const turn = Effect.fn("CodexAgent.turn")(function*(input: string) {
    const r = yield* submit(input)
    if (r._tag === "Unavailable") return yield* r.error
    if (r._tag === "CapReached") return yield* capFailure(r.spent)
    if (r._tag !== "Queued") return yield* agentError("unexpected answer")
    const turnId = yield* Deferred.await(r.q.started)
    const outcome = yield* turns.outcome(turnId)
    if (outcome._tag === "Succeeded") return outcome satisfies TurnSucceeded
    return yield* outcome
  })

  const steer = Effect.fn("CodexAgent.steer")(function*(input: string) {
    const messageId = Session.newMessageId()
    const r = yield* ask<SubmitReply, never>(
      (reply) => ({ _tag: "Steer", input, messageId, reply }),
      () => Exit.succeed({ _tag: "Unavailable", error: unavailable() ?? sessionClosed("session has ended") })
    )
    switch (r._tag) {
      case "Unavailable":
        return yield* r.error
      case "CapReached":
        return yield* agentError(capFailure(r.spent).message)
      case "Failed":
        return yield* r.error
      case "Landed":
        return { _tag: "Landed", messageId, turnId: r.turnId } satisfies SteerOutcome
      case "Queued": {
        const turnId = yield* Deferred.await(r.q.started).pipe(Effect.mapError(asAgentError))
        return { _tag: "StartedNewTurn", messageId: r.q.messageId, turnId } satisfies SteerOutcome
      }
    }
    return r satisfies never
  })

  const interrupt = Effect.gen(function*() {
    const turnId = yield* ask<TurnId | null, SessionClosed | AgentError>(
      (reply) => ({ _tag: "Interrupt", reply }),
      over
    )
    if (turnId !== null) yield* turns.outcome(turnId).pipe(Effect.ignore)
  }).pipe(Effect.withSpan("CodexAgent.interrupt"))

  // Ending an ended session reports how it ended, after its scoped resources have closed.
  const end: Effect.Effect<void, AgentError> = ask<void, AgentError>(
    (reply) => ({ _tag: "End", reply }),
    () => (life._tag === "Ended" && life.error !== null ? Exit.fail(life.error) : Exit.void)
  ).pipe(
    Effect.tap(() => Deferred.await(scopeClosed)),
    Effect.tapError(() => (life._tag === "Ended" ? Deferred.await(scopeClosed) : Effect.void)),
    Effect.withSpan("CodexAgent.end")
  )

  return {
    sessionId: SessionId.make(threadId),
    provider,
    transcriptPath: Option.fromNullishOr(started.thread.path),
    pid: Effect.map(conn.exited, (exited) => (Option.isSome(exited) ? Option.none() : Option.fromNullishOr(conn.pid))),
    subscribe: runtime.subscribe,
    events: Stream.unwrap(runtime.subscribe),
    send: sendMessage,
    turn,
    steer,
    interrupt,
    end
  } satisfies AgentSession
})

// ---------------------------------------------------------------------------
// status and history: short-lived app-servers
// ---------------------------------------------------------------------------

/**
 * `Agent.status`: `account/read` and `account/rateLimits/read` on a short-lived app-server.
 *
 * @internal
 */
export const readStatus = (
  server: CodexAppServer["Service"],
  env?: Readonly<Record<string, string | undefined>>
): Effect.Effect<AccountStatus, AgentError> =>
  Effect.scoped(
    Effect.gen(function*() {
      const conn = yield* server.connect({ cwd: tmpdir(), env: sessionEnv(Env.host(), env) })
      const account = yield* timed("account/read", conn.request("account/read", {})).pipe(
        Effect.mapError(toAgentError("account/read failed"))
      )
      // Not signed in (or an API-key account) fails with -32600; that just means no windows.
      const limits = account.account === null
        ? null
        : yield* timed("account/rateLimits/read", conn.request("account/rateLimits/read", undefined)).pipe(
          Effect.catchTag("CodexRpcError", (e) =>
            e.code === P.INVALID_REQUEST
              ? Effect.succeed(null)
              : Effect.fail(agentError(`account/rateLimits/read failed: ${e.message}`, e)))
        )
      const now = yield* Clock.currentTimeMillis
      yield* conn.close
      return Events.accountStatus(account, limits, now)
    })
  ).pipe(Effect.withSpan("CodexAgent.status"))

/**
 * Reads the stored turns with `thread/turns/list`, which works on threads
 * that aren't loaded: no `thread/resume`, so the thread is not touched.
 *
 * @internal
 */
export const readHistory = (
  server: CodexAppServer["Service"],
  sessionId: SessionId,
  options: { readonly cwd: string },
  env?: Readonly<Record<string, string | undefined>>
): Effect.Effect<ReadonlyArray<AgentEvent>, SessionNotFound | AgentError> =>
  Effect.scoped(
    Effect.gen(function*() {
      const conn = yield* server.connect({ cwd: options.cwd, env: sessionEnv(Env.host(), env) })
      const turns: Array<P.Turn> = []
      const seenCursors = new Set<string>()
      let cursor: string | null = null
      let exhausted = true
      for (let page = 0; page < 10_000; page++) {
        const result: P.ThreadTurnsListResponse = yield* timed(
          "thread/turns/list",
          conn.request("thread/turns/list", {
            threadId: sessionId,
            sortDirection: "asc",
            itemsView: "full",
            limit: 100,
            cursor
          })
        ).pipe(
          Effect.catchTag("CodexRpcError", (e) =>
            Effect.fail(
              isSessionNotFoundError(e)
                ? SessionNotFound.make({ message: e.message, sessionId })
                : agentError(`thread/turns/list failed: ${e.message}`, e)
            ))
        )
        turns.push(...result.data)
        if (result.nextCursor === null) {
          exhausted = false
          break
        }
        if (seenCursors.has(result.nextCursor)) {
          return yield* agentError(`thread/turns/list failed: pagination repeated cursor ${result.nextCursor}`)
        }
        seenCursors.add(result.nextCursor)
        cursor = result.nextCursor
      }
      if (exhausted) return yield* agentError("thread/turns/list failed: pagination exceeded 10000 pages")
      yield* conn.close
      return Events.historyEvents(turns)
    })
  ).pipe(Effect.withSpan("CodexAgent.history"))

/**
 * The Codex `Agent`, on top of a `CodexAppServer`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const make = (options: Options = {}) =>
  Effect.gen(function*() {
    const server = yield* CodexAppServer
    // For the hook relay's socket directory: sessions then need no services of their own.
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const trustCache: TrustCache = new Map()
    const capabilities: Effect.Effect<Capabilities, AgentError> = server.version.pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((version) => ({
        provider,
        version,
        steer: true,
        queue: true,
        resume: true,
        fork: true,
        cost: "estimated" as const,
        structuredOutput: true,
        stream: true,
        spendCap: "estimated" as const,
        resetTimes: true,
        hooks: true,
        refuseTool: true,
        reattach: false,
        // request_user_input is off in Default mode. Tools with no switch, askUserTools and subagents are refused by a hook.
        disable: { askUser: true, subagents: true, tools: "any" }
      }))
    )
    return Agent.of({
      provider,
      capabilities,
      open: (runOptions) =>
        // What a failed open acquired goes with it, not when the caller's scope closes.
        Effect.scope.pipe(
          Effect.flatMap(Scope.fork),
          Effect.flatMap((scope) =>
            openSession(server, options, runOptions, trustCache, scope).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, paths),
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
            )
          )
        ),
      status: (statusOptions = {}) => readStatus(server, { ...options.env, ...statusOptions.env }),
      history: (sessionId, historyOptions) => readHistory(server, sessionId, historyOptions, options.env)
    })
  })

/**
 * `Agent` backed by `codex app-server`; requires `CodexAppServer`, and a
 * `FileSystem` and `Path` (`NodeServices.layer`, `BunServices.layer`).
 *
 * @example
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { CodexAgent, CodexAppServer } from "@jpowersdev/effect-agent/codex"
 * import { Layer } from "effect"
 *
 * // Cost is estimated from `CodexPricing` (this release's prices unless provided).
 * const layer = CodexAgent.layer().pipe(
 *   Layer.provide(CodexAppServer.layer()),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (
  options: Options = {}
): Layer.Layer<Agent, never, CodexAppServer | FileSystem.FileSystem | Path.Path> => Layer.effect(Agent, make(options))
