/**
 * `Agent` backed by `agy acp` (Agent Client Protocol JSON-RPC over stdio),
 * one process per session.
 *
 * ```ts skip-type-checking
 * import { AntigravityAgent, AntigravityAcp } from "@jpowersdev/effect-agent/antigravity"
 * AntigravityAgent.layer().pipe(
 *   Layer.provide(AntigravityAcp.layer()),
 *   Layer.provide(NodeServices.layer),
 * )
 * ```
 *
 * By default each session runs with `--dangerously-skip-permissions` (matching
 * Claude's `bypassPermissions` and Codex's `approvalPolicy: "never"`). Pass
 * `permissionMode: "dontAsk"` to decline unapproved permission prompts instead,
 * or `sandbox: true` to enable Antigravity's OS terminal sandbox.
 *
 * `status` and `history` each start a short-lived `agy acp` process (through
 * the `Launcher`, if any) and stop it before returning.
 *
 * @since 0.12.0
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
  Predicate,
  Queue,
  Record,
  Scope,
  Stream,
  String as Str
} from "effect"
import { SecureRandom } from "effect/crypto"
import { type AccountStatus, Agent, type Capabilities, type Effort, type SessionOptions } from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import type { AgentEvent } from "../AgentEvent.ts"
import { type AgentSession, type SessionClosed, SessionId, SessionNotFound } from "../AgentSession.ts"
import * as Events from "../internal/antigravity/events.ts"
import * as Hooks from "../internal/antigravity/hooks.ts"
import * as Prices from "../internal/antigravity/prices.ts"
import * as PricingRef from "../internal/antigravity/pricingRef.ts"
import * as P from "../internal/antigravity/protocol.ts"
import * as Env from "../internal/env.ts"
import * as Mcp from "../internal/mcp.ts"
import { homedir, tmpdir } from "../internal/node.ts"
import * as Session from "../internal/session.ts"
import { MessageId, type SteerOutcome } from "../Message.ts"
import * as Pricing from "../Pricing.ts"
import { ProcessKilled, SpendCapReached, type TurnFailure, TurnId, type TurnSucceeded } from "../Turn.ts"
import type { Cost, TokenUsage } from "../Usage.ts"
import type * as Watchdog from "../Watchdog.ts"
import {
  AntigravityAcp,
  AntigravityRpcError,
  type Connection,
  defaultServerRequestHandler,
  pickPermissionOption,
  type ProcessExit
} from "./AntigravityAcp.ts"

/**
 * The `Capabilities.provider` name.
 *
 * @since 0.12.0
 * @category constants
 */
export const provider = "antigravity"

/**
 * Antigravity execution modes supported by `agy acp`.
 *
 * @since 0.12.0
 * @category models
 */
export type AntigravityMode = "default" | "accept-edits" | "auto" | "plan"

/**
 * Options for `make` and `layer`.
 *
 * @since 0.12.0
 * @category models
 */
export interface Options {
  /**
   * How tool calls are permitted. `bypassPermissions` (the default) passes
   * `--dangerously-skip-permissions` and approves any remaining permission
   * requests. `dontAsk` omits the flag and declines any permission request
   * that isn't already allowed by Antigravity's settings or `mode`.
   */
  readonly permissionMode?: "bypassPermissions" | "dontAsk"
  /** Enable Antigravity's OS terminal sandbox (`--sandbox`). Default false. */
  readonly sandbox?: boolean
  /** ACP session mode (`session/set_mode`), e.g. `"default"`, `"accept-edits"`, `"auto"`, `"plan"`. */
  readonly mode?: AntigravityMode
  /** Custom agent name (`--agent`). */
  readonly agent?: string
  /** Extra directories added to the workspace (`--add-dir`, repeatable). */
  readonly addDirs?: ReadonlyArray<string>
  /** Pass `--disable-telemetry` to `agy acp`. */
  readonly disableTelemetry?: boolean
  /** Extra environment variables for `agy acp`; `SessionOptions.env` overrides these. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Default for `SessionOptions.watchdog.grace` (10 seconds when neither is set). */
  readonly watchdogGrace?: Duration.Input
}

/**
 * Default token prices shipped with this release (USD per million tokens),
 * with no `"*"` entry.
 *
 * @since 0.12.0
 * @category pricing
 */
export const defaultPrices: Pricing.PriceTable = Prices.prices

/**
 * The date `defaultPrices` last changed, as `YYYY-MM-DD`.
 *
 * @since 0.12.0
 * @category pricing
 */
export const defaultPricesAsOf: string = Prices.asOf

/**
 * Token prices used to estimate Antigravity cost and `spendCapUsd` when ACP
 * does not report cost directly. Provide your own via `Effect.provideService`
 * or `Layer.succeed`.
 *
 * @example
 * ```ts
 * import { AntigravityAgent } from "@jpowersdev/effect-agent/antigravity"
 * import { Effect } from "effect"
 *
 * const withOurRates = <A, E, R>(self: Effect.Effect<A, E, R>) =>
 *   Effect.provideService(self, AntigravityAgent.AntigravityPricing, {
 *     ...AntigravityAgent.defaultPrices,
 *     "gemini-4-neon": { input: 2, cachedInput: 0.2, output: 12 }
 *   })
 * ```
 *
 * @since 0.12.0
 * @category pricing
 */
export const AntigravityPricing: Context.Reference<Pricing.PriceTable> = PricingRef.AntigravityPricing

// ---------------------------------------------------------------------------
// Options -> ACP params (pure)
// ---------------------------------------------------------------------------

const askUserNote = "Do not call ask_question; choose the most reasonable option yourself and carry on."

const subagentNote = "Do not invoke subagents or use swarm/subagent tools; do the work yourself."

/**
 * Extra CLI flags after `agy acp` for a session.
 *
 * @internal
 */
export const acpArgs = (options: Options): ReadonlyArray<string> => [
  ...(options.permissionMode !== "dontAsk" ? ["--dangerously-skip-permissions"] : []),
  ...(options.sandbox === true ? ["--sandbox"] : []),
  ...(options.agent !== undefined ? ["--agent", options.agent] : []),
  ...Arr.flatMap(options.addDirs ?? [], (dir) => ["--add-dir", dir]),
  ...(options.disableTelemetry === true ? ["--disable-telemetry"] : [])
]

/**
 * `SessionOptions.mcpServers` in ACP `McpServer[]` shape.
 *
 * @internal
 */
export const acpMcpServers = (servers: SessionOptions["mcpServers"]): ReadonlyArray<P.AcpMcpServer> =>
  pipe(
    servers ?? {},
    Record.toEntries,
    Arr.map(([name, s]): P.AcpMcpServer =>
      s.type === "http"
        ? {
          type: "http",
          name,
          url: s.url,
          headers: Arr.map(Record.toEntries(s.headers ?? {}), ([k, v]) => ({ name: k, value: v }))
        }
        : {
          name,
          command: s.command,
          args: [...(s.args ?? [])],
          env: Arr.map(Record.toEntries(s.env ?? {}), ([k, v]) => ({ name: k, value: v }))
        }
    )
  )

/**
 * Text to append to Antigravity's system prompt via `_meta.antigravity.systemPrompt.append`.
 *
 * @internal
 */
export const appendPromptOf = (options: Pick<SessionOptions, "appendSystemPrompt" | "disable">): string | null => {
  const parts = Arr.filter(
    [
      options.appendSystemPrompt,
      options.disable?.askUser === true ? askUserNote : undefined,
      options.disable?.subagents === true ? subagentNote : undefined
    ],
    (s): s is string => s !== undefined && s !== ""
  )
  return parts.length > 0 ? Arr.join(parts, "\n\n") : null
}

/**
 * The ACP request that opens a session: `session/new`, `session/resume`, or `session/fork`.
 *
 * @internal
 */
export const openSessionRequest = (
  options: SessionOptions,
  addDirs?: ReadonlyArray<string>
):
  | { readonly method: "session/new"; readonly params: P.SessionNewParams }
  | { readonly method: "session/resume"; readonly params: P.SessionResumeParams }
  | { readonly method: "session/fork"; readonly params: P.SessionForkParams } =>
{
  const mcpServers = acpMcpServers(options.mcpServers)
  const append = appendPromptOf(options)
  const common = {
    cwd: options.cwd,
    mcpServers,
    ...(addDirs !== undefined && addDirs.length > 0 ? { additionalDirectories: [...addDirs] } : {}),
    ...(append !== null ? { _meta: { antigravity: { systemPrompt: { append } } } } : {})
  }
  if (options.resume === undefined) return { method: "session/new", params: common }
  if (options.fork === true) return { method: "session/fork", params: { sessionId: options.resume, ...common } }
  return { method: "session/resume", params: { sessionId: options.resume, ...common } }
}

const flattenChoices = (option: P.ConfigOption | undefined): ReadonlyArray<P.ConfigOptionChoice> =>
  Arr.flatMap(option?.options ?? [], (entry) => ("options" in entry ? [...entry.options] : [entry]))

// Ordered from lowest to highest: none(0), minimal(1), low(2), medium(3), high(4), xhigh(5), max(6).
// Each list puts an exact match first, then remaining levels by distance (preferring lower on ties).
const thoughtCandidates: Readonly<Record<Effort, ReadonlyArray<string>>> = {
  minimal: ["minimal", "none", "low", "medium", "high", "xhigh", "max"],
  low: ["low", "minimal", "medium", "none", "high", "xhigh", "max"],
  medium: ["medium", "low", "high", "minimal", "xhigh", "none", "max"],
  high: ["high", "medium", "xhigh", "low", "max", "minimal", "none"],
  xhigh: ["xhigh", "high", "max", "medium", "low", "minimal", "none"],
  max: ["max", "xhigh", "high", "medium", "low", "minimal", "none"]
}

const defaultThoughtLevel: Readonly<Record<Effort, string>> = {
  minimal: "none",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max"
}

/**
 * Map `effect-agent` `Effort` to an Antigravity `thought_level` value,
 * picking an exact match when advertised, otherwise the closest supported option.
 *
 * @internal
 */
export const thoughtLevelFor = (effort: Effort, available?: ReadonlyArray<string>): string => {
  if (available === undefined || available.length === 0) return defaultThoughtLevel[effort]
  const set = new Set(available)
  const fallback = effort === "high" || effort === "xhigh" || effort === "max"
    ? available[available.length - 1]
    : available[0]
  return Option.getOrElse(Arr.findFirst(thoughtCandidates[effort], (c) => set.has(c)), () => fallback)
}

/**
 * Env overrides for `agy acp`: host nesting markers and Claude credentials
 * removed, then layer env, then per-session `SessionOptions.env`.
 *
 * @internal
 */
export const sessionEnv = (
  host: Readonly<Record<string, string | undefined>>,
  layerEnv?: Readonly<Record<string, string | undefined>>,
  runEnv?: Readonly<Record<string, string | undefined>>
): Record<string, string | undefined> => Env.overrides(host, { ...layerEnv, ...runEnv }, Env.claudeCredentials)

/**
 * Effective `HOME` after applying `overrides` over `host`, preserving explicit
 * removal (`{ HOME: undefined }` or `{ HOME: "" }` yields `undefined`), and
 * falling back to `os.homedir()` when the host environment leaves `HOME` unset
 * or empty.
 *
 * @internal
 */
export const resolveHome = (
  host: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>>
): string | undefined => {
  if ("HOME" in overrides) {
    const value = overrides["HOME"]
    return value !== undefined && value !== "" ? value : undefined
  }
  const hostHome = host["HOME"]
  if (hostHome !== undefined && hostHome !== "") return hostHome
  const fallback = homedir()
  return fallback !== "" ? fallback : undefined
}

/**
 * Whether an ACP RPC error means the requested session does not exist.
 *
 * @internal
 */
export const isSessionNotFoundError = (e: AntigravityRpcError): boolean =>
  e.code === P.RESOURCE_NOT_FOUND ||
  /session not found|unknown session|no session found|session.*does not exist|failed to read session.*(?:enoent|no such file|not found)/i
    .test(
      e.message
    )

/**
 * Whether an ACP RPC error means the user is not authenticated.
 *
 * @internal
 */
export const isAuthError = (e: AntigravityRpcError): boolean =>
  e.code === P.AUTH_REQUIRED || /authentication required|unauthenticated/i.test(e.message)

const isStaleSteerError = (e: AntigravityRpcError): boolean =>
  /no active turn|turn.*(ended|completed|finished|not running)|not currently running/i.test(e.message)

const agentError = Session.agentError(provider)
const sessionClosed = Session.sessionClosed(provider)
const timed = Session.timed(provider)

const toAgentError = (what: string) => (e: AntigravityRpcError | AgentError) =>
  e._tag === "AgentError" ? e : agentError(`${what}: ${e.message}`, e)

const causeError = (what: string, cause: Cause.Cause<AntigravityRpcError | AgentError>): AgentError => {
  const err = Cause.findErrorOption(cause)
  return Option.isSome(err) ? toAgentError(what)(err.value) : agentError(`${what}: ${Cause.pretty(cause)}`)
}

const lostIn = (exit: Exit.Exit<unknown, AntigravityRpcError | AgentError>): boolean =>
  Exit.isFailure(exit) && exit.cause.pipe(Cause.findErrorOption, Option.exists((e) => e._tag === "AgentError"))

const deathOf = (exit: ProcessExit) =>
  ProcessKilled.make({
    message: `agy acp exited (${exit.signal ?? `code ${exit.exitCode}`})`,
    signal: exit.signal,
    exitCode: exit.exitCode
  })

/** Server request handler for a session: approve or decline `session/request_permission`. */
const permissionHandler =
  (permissionMode: "bypassPermissions" | "dontAsk") =>
  (request: P.ServerRequest): Effect.Effect<unknown, AntigravityRpcError> => {
    if (P.isRequestPermission(request)) {
      const kinds = permissionMode === "dontAsk" ? ["reject_once", "reject_always"] : ["allow_once", "allow_always"]
      return Effect.succeed<P.RequestPermissionResponse>(pickPermissionOption(request.params.options, kinds))
    }
    return defaultServerRequestHandler(request)
  }

/** Env-based auth method when `agy acp` reports `-32000 Authentication required`. */
const autoAuthMethod = (
  host: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>>
): string | null => {
  const resolved = { ...host, ...overrides }
  if (typeof resolved["GEMINI_API_KEY"] === "string" && resolved["GEMINI_API_KEY"] !== "") return "gemini-api-key"
  if (typeof resolved["GOOGLE_CLOUD_PROJECT"] === "string" && resolved["GOOGLE_CLOUD_PROJECT"] !== "") {
    return "agent-platform"
  }
  return null
}

/** Run `call`; if `agy acp` asks for auth and env credentials are available, authenticate once and retry. */
const withAutoAuth = <A>(
  conn: Connection,
  envOverrides: Readonly<Record<string, string | undefined>>,
  call: () => Effect.Effect<A, AntigravityRpcError | AgentError>
): Effect.Effect<A, AntigravityRpcError | AgentError> =>
  call().pipe(
    Effect.catchTag("AntigravityRpcError", (e) => {
      if (!isAuthError(e)) return Effect.fail(e)
      const methodId = autoAuthMethod(Env.host(), envOverrides)
      if (methodId === null) return Effect.fail(e)
      return timed("authenticate", conn.request("authenticate", { methodId })).pipe(Effect.andThen(call()))
    })
  )

const unsupportedHooks = (hooks: SessionOptions["hooks"]): ReadonlyArray<string> =>
  hooks === undefined
    ? []
    : Arr.filter(["afterTool", "beforeStop"] as const, (k) => hooks[k] !== undefined)

const validateOptions = (options: SessionOptions): AgentError | null => {
  const common = Session.optionsProblem(options) ??
    Mcp.serverNameProblem(options.mcpServers, provider) ??
    Session.exactToolNamesProblem(
      options.disable?.tools,
      "disable.tools",
      provider,
      "use hooks.beforeTool with refuseTool() for argument-level rules"
    )
  if (common !== null) return agentError(common)
  if (options.outputSchema !== undefined) {
    return agentError("outputSchema: Antigravity ACP does not support structured output schemas")
  }
  const unsupported = unsupportedHooks(options.hooks)
  if (unsupported.length > 0) {
    const message = `Antigravity ACP only supports hooks.beforeTool for tool refusal (${
      Arr.join(unsupported, ", ")
    } not supported; PreToolUse cannot inject context)`
    return agentError(`cannot install hooks: ${message}`, Session.HooksNotRun.make({ message }))
  }
  return null
}

const currentModelOf = (opened: P.SessionConfigResponse): string | null => {
  if (typeof opened.models?.currentModelId === "string" && opened.models.currentModelId !== "") {
    return opened.models.currentModelId
  }
  const opt = Arr.findFirst(opened.configOptions ?? [], (o) => o.id === "model" || o.category === "model")
  if (Option.isSome(opt) && typeof opt.value.currentValue === "string" && opt.value.currentValue !== "") {
    return opt.value.currentValue
  }
  return null
}

const effortSuffix = /-(?:none|minimal|low|medium|high|xhigh|max)$/i

const ownPrice = (table: Pricing.PriceTable, key: string): Pricing.ModelPrice | undefined =>
  Record.has(table, key) ? table[key] : undefined

/**
 * Strip an effort suffix (`-none`, `-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-max`)
 * when looking up a combined Antigravity slug in a price table keyed by base model.
 *
 * @internal
 */
export const priceForModel = (table: Pricing.PriceTable, model: string | null): Pricing.ModelPrice | undefined => {
  if (model === null) return ownPrice(table, "*")
  const exact = ownPrice(table, model)
  if (exact !== undefined) return exact
  const stripped = Str.replace(effortSuffix, "")(model)
  return (stripped !== model ? ownPrice(table, stripped) : undefined) ?? ownPrice(table, "*")
}

const applySessionConfig = (
  conn: Connection,
  sessionId: string,
  opened: P.SessionConfigResponse,
  options: Pick<SessionOptions, "model" | "effort">,
  mode: AntigravityMode | undefined
): Effect.Effect<{ readonly model: string | null; readonly pricingModel: string | null }, AgentError> =>
  Effect.gen(function*() {
    let configOptions: ReadonlyArray<P.ConfigOption> = opened.configOptions ?? []
    let model = currentModelOf(opened)

    if (options.model !== undefined) {
      const requested = options.model
      const modelOption = Option.getOrUndefined(
        Arr.findFirst(configOptions, (o) => o.id === "model" || o.category === "model")
      )
      const baseChoices = flattenChoices(modelOption)
      const isBaseModel = Arr.some(baseChoices, (c) => c.value === requested)
      const isAvailableSlug = Arr.some(opened.models?.availableModels ?? [], (m) => m.modelId === requested)

      if (isBaseModel && modelOption !== undefined) {
        const res = yield* timed(
          "session/set_config_option",
          conn.request("session/set_config_option", { sessionId, configId: modelOption.id, value: requested })
        ).pipe(Effect.mapError(toAgentError("session/set_config_option (model) failed")))
        if (res.configOptions != null) configOptions = res.configOptions
        model = requested
      } else if (isAvailableSlug) {
        yield* timed("session/set_model", conn.request("session/set_model", { sessionId, modelId: requested })).pipe(
          Effect.mapError(toAgentError("session/set_model failed"))
        )
        model = requested
      } else if (modelOption !== undefined) {
        const res = yield* timed(
          "session/set_config_option",
          conn.request("session/set_config_option", { sessionId, configId: modelOption.id, value: requested })
        ).pipe(
          Effect.catchTag(
            "AntigravityRpcError",
            () =>
              timed("session/set_model", conn.request("session/set_model", { sessionId, modelId: requested })).pipe(
                Effect.as<P.SetConfigOptionResponse>({})
              )
          ),
          Effect.mapError(toAgentError("selecting model failed"))
        )
        if (res.configOptions != null) configOptions = res.configOptions
        model = requested
      } else {
        yield* timed("session/set_model", conn.request("session/set_model", { sessionId, modelId: requested })).pipe(
          Effect.mapError(toAgentError("session/set_model failed"))
        )
        model = requested
      }
    }

    let appliedThought: string | undefined = undefined
    if (options.effort !== undefined) {
      const thoughtOption = Option.getOrUndefined(
        Arr.findFirst(configOptions, (o) => o.id === "thought_level" || o.category === "thought_level")
      )
      const choices = Arr.map(flattenChoices(thoughtOption), (c) => c.value)
      const value = thoughtLevelFor(options.effort, choices)
      const configId = thoughtOption?.id ?? "thought_level"
      const res = yield* timed(
        "session/set_config_option",
        conn.request("session/set_config_option", { sessionId, configId, value })
      ).pipe(Effect.mapError(toAgentError("session/set_config_option (thought_level) failed")))
      appliedThought = value
      if (res.configOptions != null) {
        configOptions = res.configOptions
        const updatedThought = Arr.findFirst(
          configOptions,
          (o) => o.id === "thought_level" || o.category === "thought_level"
        )
        if (
          Option.isSome(updatedThought) && typeof updatedThought.value.currentValue === "string" &&
          updatedThought.value.currentValue !== ""
        ) {
          appliedThought = updatedThought.value.currentValue
        }
        if (model === null) {
          const updatedOpt = Arr.findFirst(configOptions, (o) => o.id === "model" || o.category === "model")
          if (
            Option.isSome(updatedOpt) && typeof updatedOpt.value.currentValue === "string" &&
            updatedOpt.value.currentValue !== ""
          ) {
            model = updatedOpt.value.currentValue
          }
        }
      }
    }

    // Resolve the effective combined slug (e.g. `gemini-3.1-pro` + active `thought_level: "high"` -> `gemini-3.1-pro-high`,
    // or `gemini-3.1-pro-low` + explicit `effort: "high"` -> `gemini-3.1-pro-high`) so SessionStarted and
    // effort-keyed price tables both see the active model, including config-only sessions where `models` is absent.
    let pricingModel: string | null = null
    if (model !== null) {
      const base = Str.replace(effortSuffix, "")(model)
      const shouldResolveCombined = appliedThought !== undefined || base === model
      if (shouldResolveCombined) {
        const currentThoughtOpt = Option.getOrUndefined(
          Arr.findFirst(configOptions, (o) => o.id === "thought_level" || o.category === "thought_level")
        )
        const openedCurrentId = typeof opened.models?.currentModelId === "string"
          ? opened.models.currentModelId
          : undefined
        const openedSuffix = openedCurrentId !== undefined && Str.replace(effortSuffix, "")(openedCurrentId) === base
          ? effortSuffix.exec(openedCurrentId)?.[0]
          : undefined
        const openedThought = openedSuffix !== undefined ? Str.slice(1)(openedSuffix) : undefined
        const activeThought = appliedThought ??
          (typeof currentThoughtOpt?.currentValue === "string" && currentThoughtOpt.currentValue !== ""
            ? currentThoughtOpt.currentValue
            : undefined) ??
          openedThought
        if (activeThought !== undefined) {
          const candidate = `${base}-${activeThought}`
          pricingModel = candidate
          const hasCandidate = openedCurrentId === candidate ||
            Arr.some(opened.models?.availableModels ?? [], (m) => m.modelId === candidate)
          if ((appliedThought !== undefined && base !== model) || hasCandidate) {
            model = candidate
          }
        }
      }
    }

    if (mode !== undefined) {
      yield* timed("session/set_mode", conn.request("session/set_mode", { sessionId, modeId: mode })).pipe(
        Effect.mapError(toAgentError("session/set_mode failed"))
      )
    }

    return { model, pricingModel }
  })

// ---------------------------------------------------------------------------
// Session actor
// ---------------------------------------------------------------------------

interface Queued {
  readonly messageId: MessageId
  readonly input: string
  readonly started: Deferred.Deferred<TurnId, AgentError | SessionClosed | TurnFailure>
}

const asAgentError = (e: AgentError | SessionClosed | TurnFailure): AgentError | SessionClosed =>
  e._tag === "AgentError" || e._tag === "SessionClosed" ? e : agentError(e.message, e)

const hasTokens = (u: TokenUsage): boolean =>
  u.inputTokens > 0 || u.cachedInputTokens > 0 || u.outputTokens > 0 || (u.reasoningTokens ?? 0) > 0

interface PendingSteer {
  readonly seq: number
  readonly turnId: TurnId
  readonly messageId: MessageId
  readonly params: P.PromptParams
  readonly reply: Deferred.Deferred<SubmitReply>
  readonly done: Deferred.Deferred<Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>>
  readonly token: object
}

interface Run {
  readonly seq: number
  readonly turnId: TurnId
  readonly interruptRequested: boolean
  readonly spendCap: { readonly capUsd: number; readonly spentUsd: number; readonly estimated: boolean } | null
  readonly stalled: { readonly idleMs: number; readonly inTool: boolean } | null
  readonly usageAtStart: TokenUsage
  readonly usageVersionAtStart: number
  readonly turnUsage: TokenUsage
  readonly sawUsage: boolean
  readonly pendingSteers: number
  readonly pendingCompletion: Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError> | null
  readonly promptDone: Deferred.Deferred<Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>>
}

type Life =
  | { readonly _tag: "Open" }
  | { readonly _tag: "Closing" }
  | { readonly _tag: "Failing"; readonly reason: string | null }
  | { readonly _tag: "Ended"; readonly error: AgentError | null }

type SubmitReply =
  | { readonly _tag: "Unavailable"; readonly error: SessionClosed }
  | { readonly _tag: "CapReached"; readonly spent: number; readonly estimated: boolean }
  | { readonly _tag: "Queued"; readonly q: Queued; readonly starting: boolean }
  | { readonly _tag: "Landed"; readonly turnId: TurnId }
  | { readonly _tag: "Failed"; readonly error: AgentError }

type ActorInput =
  | { readonly _tag: "Frame"; readonly msg: P.Incoming }
  | { readonly _tag: "TransportEnded"; readonly exit: ProcessExit }
  | {
    readonly _tag: "PromptFinished"
    readonly seq: number
    readonly exit: Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>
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
    readonly seq: number
    readonly turnId: TurnId
    readonly input: string
    readonly messageId: MessageId
    readonly params: P.PromptParams
    readonly exit: Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>
    readonly reply: Deferred.Deferred<SubmitReply>
    readonly token: object
  }
  | { readonly _tag: "Interrupt"; readonly reply: Deferred.Deferred<TurnId | null, SessionClosed | AgentError> }
  | { readonly _tag: "Stall"; readonly expiry: Watchdog.Expiry; readonly reply: Deferred.Deferred<boolean> }
  | { readonly _tag: "Kill" }
  | { readonly _tag: "End"; readonly reply: Deferred.Deferred<void, AgentError> }
  | { readonly _tag: "Closed" }

const openSession = Effect.fn("AntigravityAgent.open")(function*(
  server: AntigravityAcp["Service"],
  agentOptions: Options,
  options: SessionOptions,
  sessionScope: Scope.Closeable
) {
  const invalid = validateOptions(options)
  if (invalid !== null) return yield* invalid

  const pricing = yield* AntigravityPricing
  const capUsd = options.spendCapUsd

  const scopeClosed = Deferred.makeUnsafe<void>()
  // Registered first so LIFO finalization marks `scopeClosed` only after the temp dir,
  // hook relay socket, transport, and actor fibers have all finished tearing down.
  yield* Effect.addFinalizer(() => Effect.sync(() => void Deferred.doneUnsafe(scopeClosed, Exit.void)))

  const hostEnv = Env.host()
  const baseEnv = sessionEnv(hostEnv, agentOptions.env, options.env)
  const resolvedHome = resolveHome(hostEnv, baseEnv)
  const prepared = yield* Hooks.prepareGeminiDir(options, resolvedHome)
  const env = {
    ...baseEnv,
    ...(prepared.socketPath !== null ? { [Hooks.socketVariable]: prepared.socketPath } : {})
  }
  const inbox = yield* Queue.unbounded<ActorInput>()
  const tell = (input: ActorInput) => Effect.asVoid(Queue.offer(inbox, input))
  const mode = agentOptions.permissionMode ?? "bypassPermissions"

  const conn: Connection = yield* server.connect({
    cwd: options.cwd,
    env,
    args: [...acpArgs(agentOptions), "--gemini-dir", prepared.geminiDir],
    onServerRequest: permissionHandler(mode),
    onIncoming: (msg) => tell({ _tag: "Frame", msg })
  })
  const closeOnError = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.tapError(self, () => conn.close)

  const version = typeof conn.initialize.agentInfo?.version === "string" && conn.initialize.agentInfo.version !== ""
    ? conn.initialize.agentInfo.version
    : null

  const opening = openSessionRequest(options, agentOptions.addDirs)
  const resumed = opening.method !== "session/new"
  const started: P.SessionOpenResponse | P.SessionResumeResponse = opening.method === "session/new"
    ? yield* timed(opening.method, withAutoAuth(conn, env, () => conn.request(opening.method, opening.params))).pipe(
      Effect.mapError(toAgentError("session/new failed")),
      closeOnError
    )
    : yield* timed(
      opening.method,
      withAutoAuth(conn, env, () =>
        opening.method === "session/fork"
          ? conn.request("session/fork", opening.params)
          : conn.request("session/resume", opening.params))
    ).pipe(
      Effect.catchTag("AntigravityRpcError", (e) =>
        Effect.fail(
          isSessionNotFoundError(e)
            ? SessionNotFound.make({ message: e.message, sessionId: SessionId.make(opening.params.sessionId) })
            : e.code === P.METHOD_NOT_FOUND && opening.method === "session/fork"
            ? agentError(`fork: this agy version (${version ?? "unknown"}) does not support session/fork`, e)
            : agentError(`${opening.method} failed: ${e.message}`, e)
        )),
      closeOnError
    )

  // ACP v1 allows `session/resume` to omit `sessionId` from its response; keep the requested ID.
  const sessionId = opening.method === "session/resume" ? opening.params.sessionId : started.sessionId
  if (typeof sessionId !== "string" || sessionId === "") {
    yield* conn.close
    return yield* agentError(`${opening.method} did not return a sessionId`)
  }
  yield* Effect.annotateCurrentSpan({ provider, sessionId, resume: resumed })

  const { model, pricingModel } = yield* applySessionConfig(conn, sessionId, started, options, agentOptions.mode).pipe(
    closeOnError
  )
  const price = (pricingModel !== null ? ownPrice(pricing, pricingModel) : undefined) ?? priceForModel(pricing, model)
  if (capUsd !== undefined && price === undefined) {
    yield* conn.close
    return yield* agentError(`spendCapUsd: no price for model ${model ?? "(unknown)"}`)
  }

  const runtime = yield* Session.make({
    provider,
    watchdog: options.watchdog,
    watchdogGrace: agentOptions.watchdogGrace
  })
  const { turns } = runtime
  const scope = yield* Effect.scope
  yield* runtime.emit({
    _tag: "SessionStarted",
    sessionId: SessionId.make(sessionId),
    provider,
    version,
    model,
    resumed,
    raw: { method: opening.method, result: started }
  })

  // ---- session actor state ----
  const mapState = Events.makeMapState(options.stream, prepared.knownServers)
  let run: Run | null = null
  let nextSeq = 1
  let sessionUsage: TokenUsage = Events.zeroUsage
  let usageVersion = 0
  let lastPairedUsageVersion = 0
  let reportedCost: {
    readonly usd: number
    readonly usageAtReport: TokenUsage
    readonly turnSeq: number | null
    readonly hasUsage: boolean
  } | null = null
  let capReached: { readonly spentUsd: number; readonly estimated: boolean } | null = null
  const queue: Array<Queued> = []
  const outstanding = new Map<object, (error: SessionClosed) => void>()
  const activeSteers = new Map<object, PendingSteer>()
  let endRequested = false
  const endWaiters: Array<Deferred.Deferred<void, AgentError>> = []
  let dead: ProcessKilled | null = null
  let life: Life = { _tag: "Open" }

  const failOutstanding = (error: SessionClosed) => {
    for (const fail of outstanding.values()) fail(error)
    outstanding.clear()
  }

  // Only the first-registered finalizer on `sessionScope` signals `scopeClosed`,
  // so concurrent `Scope.close` calls can never resolve `scopeClosed` before
  // all finalizers finish running.
  const closeSessionScope = () => Effect.forkDetach(Scope.close(sessionScope, Exit.void)).pipe(Effect.asVoid)

  const ask = <A, E>(
    make: (reply: Deferred.Deferred<A, E>) => ActorInput,
    over: () => Exit.Exit<A, E>
  ): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      if (life._tag === "Ended") return over()
      const reply = Deferred.makeUnsafe<A, E>()
      Queue.offerUnsafe(inbox, make(reply))
      return Deferred.await(reply)
    })

  const launch = <A>(self: Effect.Effect<A>, back?: (a: A) => ActorInput) =>
    (back === undefined ? self : Effect.flatMap(self, (a) => tell(back(a)))).pipe(Effect.forkIn(scope), Effect.asVoid)

  const currentCost = (): Cost | null => {
    if (reportedCost !== null) {
      if (!reportedCost.hasUsage && run !== null && reportedCost.turnSeq === run.seq) {
        return { usd: reportedCost.usd, source: "reported" }
      }
      const delta = Events.subtractUsage(sessionUsage, reportedCost.usageAtReport)
      if (!hasTokens(delta)) return { usd: reportedCost.usd, source: "reported" }
      if (price !== undefined) return { usd: reportedCost.usd + Pricing.costOf(price, delta), source: "estimated" }
      return { usd: reportedCost.usd, source: "reported" }
    }
    if (price !== undefined) return { usd: Pricing.costOf(price, sessionUsage), source: "estimated" }
    return null
  }

  const capFailure = (spent: number, estimated: boolean) =>
    SpendCapReached.make({
      message: `${estimated ? "estimated " : ""}spend $${spent.toFixed(4)} reached the cap of $${capUsd}`,
      capUsd: capUsd ?? null,
      spentUsd: spent,
      estimated
    })

  const checkSpendCap = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (capUsd === undefined) return Effect.void
      const cost = currentCost()
      if (cost === null || cost.usd < capUsd) return Effect.void
      const estimated = cost.source === "estimated"
      capReached ??= { spentUsd: cost.usd, estimated }
      if (run === null || run.spendCap !== null || run.stalled !== null || run.interruptRequested) return Effect.void
      run = { ...run, spendCap: { capUsd, spentUsd: cost.usd, estimated } }
      return launch(conn.notify("session/cancel", { sessionId }).pipe(Effect.ignore))
    })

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
          `session is gone: ${life.reason ?? (dead !== null ? dead.message : "lost the connection to agy acp")}`
        )
      case "Closing":
        return sessionClosed("session has ended")
      case "Open":
        return endRequested && !forInterrupt ? sessionClosed("session has ended") : null
    }
    return life satisfies never
  }

  const failWaiting = (error: AgentError | SessionClosed | TurnFailure) => {
    for (const q of queue.splice(0)) Deferred.doneUnsafe(q.started, Exit.fail(error))
  }

  const finish = (
    error: AgentError | null,
    streamError: AgentError | null = error,
    waiters?: AgentError | SessionClosed
  ) =>
    Effect.suspend(() => {
      life = { _tag: "Ended", error }
      return runtime.end(streamError, waiters).pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const w of endWaiters.splice(0)) Deferred.doneUnsafe(w, error === null ? Exit.void : Exit.fail(error))
          })
        )
      )
    })

  const drive: Effect.Effect<void> = Effect.suspend(() => {
    if (life._tag !== "Open" || dead !== null || run !== null) return Effect.void
    if (capReached !== null && queue.length > 0) {
      const failure = capFailure(capReached.spentUsd, capReached.estimated)
      const dropped = queue.splice(0)
      for (const q of dropped) Deferred.doneUnsafe(q.started, Exit.fail(failure))
      const droppedEvents: ReadonlyArray<AgentEvent> = Arr.map(dropped, (q) => ({
        _tag: "MessageDropped",
        messageId: q.messageId,
        reason: "spend_cap_reached",
        raw: { capUsd: failure.capUsd, spentUsd: failure.spentUsd, estimated: failure.estimated }
      }))
      return runtime.emitAll(droppedEvents).pipe(Effect.andThen(drive))
    }
    const q = queue.shift()
    if (q !== undefined) {
      const seq = nextSeq++
      const turnId = TurnId.make(SecureRandom.uuidV4Unsafe())
      const promptDone = Deferred.makeUnsafe<Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>>()
      Events.resetTurnBuffers(mapState)
      run = {
        seq,
        turnId,
        interruptRequested: false,
        spendCap: null,
        stalled: null,
        usageAtStart: sessionUsage,
        usageVersionAtStart: usageVersion,
        turnUsage: Events.zeroUsage,
        sawUsage: false,
        pendingSteers: 0,
        pendingCompletion: null,
        promptDone
      }
      const promptParams: P.PromptParams = {
        sessionId,
        prompt: [{ type: "text", text: q.input }],
        messageId: q.messageId
      }
      Deferred.doneUnsafe(q.started, Exit.succeed(turnId))
      return runtime
        .emitAll([
          { _tag: "TurnStarted", turnId, raw: promptParams },
          { _tag: "MessageLanded", messageId: q.messageId, turnId, raw: promptParams }
        ])
        .pipe(
          Effect.andThen(
            launch(
              conn.request("session/prompt", promptParams).pipe(
                Effect.exit,
                Effect.onExit((fiberExit) =>
                  Effect.sync(() => {
                    const settled: Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError> =
                      Exit.isSuccess(fiberExit)
                        ? fiberExit.value
                        : Exit.fail(agentError("session/prompt interrupted"))
                    Deferred.doneUnsafe(promptDone, Exit.succeed(settled))
                  })
                )
              ),
              (exit): ActorInput => ({ _tag: "PromptFinished", seq, exit })
            )
          )
        )
    }
    if (!endRequested) return Effect.void
    life = { _tag: "Closing" }
    return launch(
      conn.request("session/close", { sessionId }).pipe(
        Effect.timeoutOption(Duration.seconds(5)),
        Effect.ignore,
        Effect.andThen(conn.close)
      ),
      (): ActorInput => ({ _tag: "Closed" })
    )
  })

  const onUsageUpdate = (u: P.UsageUpdateNotification): Effect.Effect<void> =>
    Effect.suspend(() => {
      const hasCostObject = Predicate.isObject(u.cost) && !Arr.isArray(u.cost)
      const usdAmount = hasCostObject &&
          typeof u.cost.currency === "string" &&
          Str.toUpperCase(u.cost.currency) === "USD" &&
          typeof u.cost.amount === "number" &&
          Number.isFinite(u.cost.amount) &&
          u.cost.amount >= 0
        ? u.cost.amount
        : null
      // Discard an entire stale/regressing USD report before touching sessionUsage so its older
      // counters cannot inflate the estimated delta against a newer pending cost report.
      if (usdAmount !== null && reportedCost !== null && usdAmount < reportedCost.usd) {
        return Effect.void
      }
      let cumulativeUpdated = false
      const cumulativeRaw = Predicate.isObject(u.cumulativeUsage) && !Arr.isArray(u.cumulativeUsage)
        ? u.cumulativeUsage
        : null
      if (cumulativeRaw !== null) {
        const merged = Events.mergeCumulativeUsage(sessionUsage, cumulativeRaw)
        if (merged.updated) {
          cumulativeUpdated = true
          sessionUsage = merged.usage
          if (merged.changed) usageVersion++
          if (run !== null) {
            run = {
              ...run,
              turnUsage: Events.subtractUsage(sessionUsage, run.usageAtStart),
              sawUsage: true
            }
            // If a cost-only USD update arrived earlier in this same turn, pair its baseline
            // with the first standalone usage snapshot that actually advances counters so
            // unchanged duplicates or reports carrying their own `cost` do not consume it.
            if (
              !hasCostObject && merged.changed && reportedCost !== null && reportedCost.turnSeq === run.seq &&
              !reportedCost.hasUsage
            ) {
              reportedCost = { ...reportedCost, usageAtReport: sessionUsage, hasUsage: true }
              lastPairedUsageVersion = usageVersion
            }
          }
        }
      }
      const reportMerged = cumulativeUpdated && cumulativeRaw !== null
        ? Events.mergeCumulativeUsage(reportedCost?.usageAtReport ?? Events.zeroUsage, cumulativeRaw)
        : null
      if (
        usdAmount !== null &&
        (reportedCost === null ||
          usdAmount > reportedCost.usd ||
          (usdAmount === reportedCost.usd &&
            reportMerged !== null &&
            (!reportedCost.hasUsage || reportMerged.changed)))
      ) {
        const pairedWithExisting = cumulativeUpdated ||
          (run !== null && usageVersion > run.usageVersionAtStart && usageVersion > lastPairedUsageVersion)
        // When the report carries explicit cumulativeUsage, anchor its baseline to the
        // coverage it actually reports (not a higher local sessionUsage from later updates)
        // so delayed USD reports neither erase already-counted tokens nor ignore expanded coverage.
        const usageAtReport = reportMerged !== null ? reportMerged.usage : sessionUsage
        reportedCost = {
          usd: usdAmount,
          usageAtReport,
          turnSeq: run?.seq ?? null,
          hasUsage: pairedWithExisting
        }
        if (pairedWithExisting) lastPairedUsageVersion = usageVersion
      }
      return checkSpendCap()
    })

  const onTokenUsage = (u: P.TokenUsageNotification): Effect.Effect<void> =>
    Effect.suspend(() => {
      const delta = Events.tokenUsageFromUpdate(u)
      if (delta === null) return Effect.void
      sessionUsage = Events.addUsage(sessionUsage, delta)
      if (hasTokens(delta)) usageVersion++
      if (run !== null) {
        run = {
          ...run,
          turnUsage: Events.addUsage(run.turnUsage, delta),
          sawUsage: true
        }
        // If a cost-only USD update arrived earlier in this same turn, pair its baseline
        // with the first non-zero token delta so zero-token updates do not consume the report.
        if (hasTokens(delta) && reportedCost !== null && reportedCost.turnSeq === run.seq && !reportedCost.hasUsage) {
          reportedCost = { ...reportedCost, usageAtReport: sessionUsage, hasUsage: true }
          lastPairedUsageVersion = usageVersion
        }
      }
      return checkSpendCap()
    })

  const onFrame = (msg: P.Incoming): Effect.Effect<void> =>
    Effect.gen(function*() {
      // Ignore notifications for other sessions (e.g. subagent sessions on the same connection).
      if (P.isSessionUpdateNotification(msg) && msg.params.sessionId !== sessionId) {
        yield* runtime.emit({ _tag: "Other", raw: msg })
        return
      }
      if (P.isSessionUpdateNotification(msg) && P.isKnownUpdate(msg.params.update)) {
        const update = msg.params.update
        if (update.sessionUpdate === "usage_update") yield* onUsageUpdate(update)
        else if (update.sessionUpdate === "token_usage") yield* onTokenUsage(update)
      }
      const nowMs = yield* Clock.currentTimeMillis
      const mapped = Events.mapNotification(msg, run?.turnId ?? null, mapState, nowMs)
      yield* runtime.emitAll(mapped)
    })

  const completePrompt = (
    seq: number,
    exit: Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      if (run === null || run.seq !== seq) return
      const active = run
      // If transport died (`AgentError` loss), wait for `TransportEnded` to emit `ProcessKilled` cleanly.
      if (lostIn(exit)) {
        if (life._tag === "Open") life = { _tag: "Failing", reason: null }
        return
      }
      const flushed = Events.flushText(mapState, active.turnId)
      yield* runtime.emitAll(flushed)
      const finalText = Events.finalTextOf(mapState)

      let turnUsage: TokenUsage | null = active.sawUsage ? active.turnUsage : null
      let spendCap = active.spendCap

      const sealPendingCost = () => {
        if (reportedCost !== null && reportedCost.turnSeq === active.seq && !reportedCost.hasUsage) {
          reportedCost = { ...reportedCost, usageAtReport: sessionUsage, hasUsage: true }
          lastPairedUsageVersion = usageVersion
        }
      }

      if (Exit.isSuccess(exit)) {
        const res = exit.value
        const reported = res.usage != null ? Events.usageOf(res.usage) : null
        if (reported !== null) {
          const expected = Events.addUsage(active.usageAtStart, reported)
          const prevSession = sessionUsage
          sessionUsage = !active.sawUsage
            ? expected
            : {
              inputTokens: Math.max(sessionUsage.inputTokens, expected.inputTokens),
              cachedInputTokens: Math.max(sessionUsage.cachedInputTokens, expected.cachedInputTokens),
              outputTokens: Math.max(sessionUsage.outputTokens, expected.outputTokens),
              reasoningTokens: sessionUsage.reasoningTokens === null && expected.reasoningTokens === null
                ? null
                : Math.max(sessionUsage.reasoningTokens ?? 0, expected.reasoningTokens ?? 0)
            }
          if (
            sessionUsage.inputTokens > prevSession.inputTokens ||
            sessionUsage.cachedInputTokens > prevSession.cachedInputTokens ||
            sessionUsage.outputTokens > prevSession.outputTokens ||
            (sessionUsage.reasoningTokens ?? 0) > (prevSession.reasoningTokens ?? 0)
          ) {
            usageVersion++
          }
          turnUsage = !active.sawUsage
            ? reported
            : {
              inputTokens: Math.max(active.turnUsage.inputTokens, reported.inputTokens),
              cachedInputTokens: Math.max(active.turnUsage.cachedInputTokens, reported.cachedInputTokens),
              outputTokens: Math.max(active.turnUsage.outputTokens, reported.outputTokens),
              reasoningTokens: active.turnUsage.reasoningTokens === null && reported.reasoningTokens === null
                ? null
                : Math.max(active.turnUsage.reasoningTokens ?? 0, reported.reasoningTokens ?? 0)
            }
        }
        // If a cost-only USD update arrived earlier in this same turn (before token counts),
        // seal this turn's finalized usage into the report's baseline so it is not double-charged
        // while still estimating subsequent turns' tokens.
        sealPendingCost()
        // Check spend cap against final turn usage/cost even if no mid-turn usage_update arrived.
        if (capUsd !== undefined && spendCap === null) {
          const cost = currentCost()
          if (cost !== null && cost.usd >= capUsd) {
            const estimated = cost.source === "estimated"
            capReached ??= { spentUsd: cost.usd, estimated }
            spendCap = { capUsd, spentUsd: cost.usd, estimated }
          }
        }
        const outcome = spendCap !== null && res.stopReason === "end_turn"
          ? SpendCapReached.make({
            message: `${spendCap.estimated ? "estimated " : ""}spend $${
              spendCap.spentUsd.toFixed(4)
            } reached the cap of $${spendCap.capUsd}`,
            capUsd: spendCap.capUsd,
            spentUsd: spendCap.spentUsd,
            estimated: spendCap.estimated
          })
          : Events.classifyResponse(res, {
            turnId: active.turnId,
            finalText,
            interruptRequested: active.interruptRequested,
            spendCap,
            stalled: active.stalled,
            processExit: null
          })
        run = null
        Events.resetTurnBuffers(mapState)
        yield* runtime.emit({
          _tag: "TurnEnded",
          turnId: active.turnId,
          outcome,
          usage: turnUsage,
          cost: currentCost(),
          raw: res
        })
        return
      }

      // Also seal any cost-only USD baseline when a turn ends via RPC error so later turns still price incremental tokens.
      sealPendingCost()
      const failure = Cause.findErrorOption(exit.cause)
      const outcome = Option.isSome(failure) && failure.value._tag === "AntigravityRpcError"
        ? Events.classifyRpcError(failure.value, {
          turnId: active.turnId,
          finalText,
          interruptRequested: active.interruptRequested,
          spendCap,
          stalled: active.stalled,
          processExit: null
        })
        : Events.classifyRpcError(
          AntigravityRpcError.make({
            method: "session/prompt",
            code: P.INTERNAL_ERROR,
            message: Cause.pretty(exit.cause)
          }),
          {
            turnId: active.turnId,
            finalText,
            interruptRequested: active.interruptRequested,
            spendCap,
            stalled: active.stalled,
            processExit: null
          }
        )
      run = null
      Events.resetTurnBuffers(mapState)
      const rawError = Option.isSome(failure) && failure.value._tag === "AntigravityRpcError"
        ? {
          error: {
            code: failure.value.code,
            message: failure.value.message,
            ...(failure.value.data !== undefined ? { data: failure.value.data } : {})
          }
        }
        : { error: Cause.pretty(exit.cause) }
      yield* runtime.emit({
        _tag: "TurnEnded",
        turnId: active.turnId,
        outcome,
        usage: turnUsage,
        cost: currentCost(),
        raw: rawError
      })
    })

  const reject = (input: ActorInput) => {
    const error = unavailable(input._tag === "Interrupt") ?? sessionClosed("session has ended")
    switch (input._tag) {
      case "Submit":
      case "Steer":
        return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
      case "Steered":
        outstanding.delete(input.token)
        return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
      case "Interrupt":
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

  const process = (input: ActorInput): Effect.Effect<void> =>
    Effect.gen(function*() {
      if (life._tag === "Ended") return reject(input)
      switch (input._tag) {
        case "Frame":
          yield* onFrame(input.msg)
          return yield* drive
        case "PromptFinished":
          if (run === null || run.seq !== input.seq) return undefined
          if (lostIn(input.exit)) {
            if (life._tag === "Open") life = { _tag: "Failing", reason: null }
            return undefined
          }
          if (run.pendingSteers > 0) {
            run = { ...run, pendingCompletion: input.exit }
            return undefined
          }
          yield* completePrompt(input.seq, input.exit)
          return yield* drive
        case "Submit": {
          const error = unavailable()
          if (error !== null) return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
          if (capReached !== null && !input.front) {
            return Deferred.doneUnsafe(
              input.reply,
              Exit.succeed({ _tag: "CapReached", spent: capReached.spentUsd, estimated: capReached.estimated })
            )
          }
          const q: Queued = { messageId: input.messageId, input: input.input, started: Deferred.makeUnsafe() }
          const wasIdle = run === null && queue.length === 0
          if (input.front) queue.unshift(q)
          else queue.push(q)
          yield* drive
          return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Queued", q, starting: wasIdle }))
        }
        case "Steer": {
          const error = unavailable()
          if (error !== null) return Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error }))
          if (capReached !== null) {
            return Deferred.doneUnsafe(
              input.reply,
              Exit.succeed({ _tag: "CapReached", spent: capReached.spentUsd, estimated: capReached.estimated })
            )
          }
          if (
            run === null ||
            run.interruptRequested ||
            run.spendCap !== null ||
            run.stalled !== null ||
            run.pendingCompletion !== null
          ) {
            return yield* process({
              _tag: "Submit",
              input: input.input,
              front: true,
              messageId: input.messageId,
              reply: input.reply
            })
          }
          const seq = run.seq
          const turnId = run.turnId
          const steerParams: P.PromptParams = {
            sessionId,
            prompt: [{ type: "text", text: input.input }],
            messageId: input.messageId
          }
          const token = {}
          const steerDone = Deferred.makeUnsafe<Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError>>()
          activeSteers.set(token, {
            seq,
            turnId,
            messageId: input.messageId,
            params: steerParams,
            reply: input.reply,
            done: steerDone,
            token
          })
          outstanding.set(token, (err) =>
            Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Unavailable", error: err })))
          run = { ...run, pendingSteers: run.pendingSteers + 1 }
          return yield* launch(
            conn.request("session/prompt", steerParams).pipe(
              Effect.exit,
              Effect.onExit((fiberExit) =>
                Effect.sync(() => {
                  const settled: Exit.Exit<P.PromptResponse, AntigravityRpcError | AgentError> =
                    Exit.isSuccess(fiberExit)
                      ? fiberExit.value
                      : Exit.fail(agentError("steer interrupted"))
                  Deferred.doneUnsafe(steerDone, Exit.succeed(settled))
                })
              )
            ),
            (exit): ActorInput => ({
              _tag: "Steered",
              seq,
              turnId,
              input: input.input,
              messageId: input.messageId,
              params: steerParams,
              exit,
              reply: input.reply,
              token
            })
          )
        }
        case "Steered": {
          activeSteers.delete(input.token)
          const sameTurn = run !== null && run.seq === input.seq
          if (sameTurn && run !== null) {
            run = { ...run, pendingSteers: Math.max(0, run.pendingSteers - 1) }
          }
          if (Exit.isSuccess(input.exit)) {
            outstanding.delete(input.token)
            if (sameTurn) {
              yield* runtime.emit({
                _tag: "MessageLanded",
                messageId: input.messageId,
                turnId: input.turnId,
                raw: input.params
              })
            }
            Deferred.doneUnsafe(input.reply, Exit.succeed({ _tag: "Landed", turnId: input.turnId }))
            if (run !== null && run.seq === input.seq && run.pendingSteers === 0 && run.pendingCompletion !== null) {
              yield* completePrompt(run.seq, run.pendingCompletion)
              return yield* drive
            }
            return undefined
          }
          // Steer failed: finalize any deferred turn completion first before deciding whether to queue or fail.
          if (run !== null && run.seq === input.seq && run.pendingSteers === 0 && run.pendingCompletion !== null) {
            yield* completePrompt(run.seq, run.pendingCompletion)
          }
          if (lostIn(input.exit)) {
            if (life._tag === "Open") life = { _tag: "Failing", reason: null }
            // Keep the steer in `outstanding` so `TransportEnded` (or scope teardown) settles it with `SessionClosed`.
            return undefined
          }
          outstanding.delete(input.token)
          const failure = Cause.findErrorOption(input.exit.cause)
          if (
            Option.isSome(failure) && failure.value._tag === "AntigravityRpcError" && isStaleSteerError(failure.value)
          ) {
            yield* process({
              _tag: "Submit",
              input: input.input,
              front: true,
              messageId: input.messageId,
              reply: input.reply
            })
            return yield* drive
          }
          Deferred.doneUnsafe(
            input.reply,
            Exit.succeed({ _tag: "Failed", error: causeError("steer failed", input.exit.cause) })
          )
          return yield* drive
        }
        case "Interrupt": {
          const error = unavailable(true)
          if (error !== null) return Deferred.doneUnsafe(input.reply, Exit.fail(error))
          if (run === null) return Deferred.doneUnsafe(input.reply, Exit.succeed(null))
          const turnId = run.turnId
          if (!run.interruptRequested) {
            run = { ...run, interruptRequested: true }
            yield* launch(conn.notify("session/cancel", { sessionId }).pipe(Effect.ignore))
          }
          return Deferred.doneUnsafe(input.reply, Exit.succeed(turnId))
        }
        case "Stall": {
          if (run === null || run.turnId !== input.expiry.turnId || run.stalled !== null || life._tag !== "Open") {
            return Deferred.doneUnsafe(input.reply, Exit.succeed(false))
          }
          run = { ...run, stalled: { idleMs: input.expiry.idleMs, inTool: input.expiry.inTool } }
          return Deferred.doneUnsafe(input.reply, Exit.succeed(true))
        }
        case "Kill":
          if (life._tag !== "Open" && life._tag !== "Closing") return undefined
          life = { _tag: "Failing", reason: null }
          return yield* launch(conn.kill)
        case "End":
          switch (life._tag) {
            case "Failing":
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
            yield* finish(null)
            return yield* closeSessionScope()
          }
          return undefined
        case "TransportEnded": {
          if (life._tag === "Closing") return undefined
          const death = (dead ??= deathOf(input.exit))
          // Preserve any steer responses that settled before the process exited so their
          // `MessageLanded` events precede `TurnEnded` and callers do not get `SessionClosed`.
          const steers = [...activeSteers.values()]
          activeSteers.clear()
          for (const steer of steers) {
            const steerExit = yield* Deferred.await(steer.done)
            if (Exit.isSuccess(steerExit)) {
              outstanding.delete(steer.token)
              if (run !== null && run.seq === steer.seq) {
                run = { ...run, pendingSteers: Math.max(0, run.pendingSteers - 1) }
                yield* runtime.emit({
                  _tag: "MessageLanded",
                  messageId: steer.messageId,
                  turnId: steer.turnId,
                  raw: steer.params
                })
              }
              Deferred.doneUnsafe(steer.reply, Exit.succeed({ _tag: "Landed", turnId: steer.turnId }))
            } else if (!lostIn(steerExit)) {
              const failure = Cause.findErrorOption(steerExit.cause)
              if (
                !(Option.isSome(failure) && failure.value._tag === "AntigravityRpcError" &&
                  isStaleSteerError(failure.value))
              ) {
                outstanding.delete(steer.token)
                Deferred.doneUnsafe(
                  steer.reply,
                  Exit.succeed({ _tag: "Failed", error: causeError("steer failed", steerExit.cause) })
                )
              }
            }
          }
          if (run !== null) {
            const active = run
            // If the prompt already received its RPC response before the process exited,
            // finish the turn with that response rather than overwriting it with ProcessKilled.
            const promptExit = yield* Deferred.await(active.promptDone)
            if (!lostIn(promptExit)) {
              yield* completePrompt(active.seq, promptExit)
            } else {
              const flushed = Events.flushText(mapState, active.turnId)
              const outcome = active.stalled !== null ? Events.stalledFailure(active.stalled) : death
              run = null
              Events.resetTurnBuffers(mapState)
              yield* runtime.emitAll([
                ...flushed,
                {
                  _tag: "TurnEnded",
                  turnId: active.turnId,
                  outcome,
                  usage: active.sawUsage ? active.turnUsage : null,
                  cost: currentCost(),
                  raw: { exit: input.exit }
                }
              ])
            }
          }
          failWaiting(death)
          failOutstanding(sessionClosed(`session is gone: ${death.message}`))
          const reason = life._tag === "Failing" ? life.reason : null
          yield* finish(agentError(`session is gone: ${reason ?? death.message}`), agentError(death.message))
          return yield* closeSessionScope()
        }
      }
      return undefined
    })

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      activeSteers.clear()
      const left: Array<ActorInput> = []
      for (
        let next = Queue.takeUnsafe(inbox);
        next !== undefined && Exit.isSuccess(next);
        next = Queue.takeUnsafe(inbox)
      ) {
        left.push(next.value)
      }
      if (life._tag === "Ended") {
        failOutstanding(unavailable(true) ?? sessionClosed("session has ended"))
        for (const input of left) reject(input)
        return Effect.void
      }
      const failure = life._tag === "Failing" || dead !== null
        ? agentError(
          `session is gone: ${
            (life._tag === "Failing" ? life.reason : null) ?? dead?.message ?? "lost the connection to agy acp"
          }`
        )
        : null
      const waiting = failure ?? sessionClosed("session closed")
      failWaiting(waiting)
      failOutstanding(unavailable(true) ?? sessionClosed("session closed"))
      return finish(failure, failure, waiting).pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const input of left) reject(input)
          })
        )
      )
    })
  )

  yield* Effect.uninterruptibleMask((restore) => restore(Queue.take(inbox)).pipe(Effect.flatMap(process))).pipe(
    Effect.forever,
    Effect.forkScoped
  )

  yield* conn.exit.pipe(
    Effect.flatMap((exit) => tell({ _tag: "TransportEnded", exit })),
    Effect.forkScoped
  )

  yield* runtime.supervise({
    stall: (expiry) => ask<boolean, never>((reply) => ({ _tag: "Stall", expiry, reply }), () => Exit.succeed(false)),
    interrupt: () => conn.notify("session/cancel", { sessionId }),
    kill: tell({ _tag: "Kill" })
  })

  // ---- public AgentSession ----

  const over = <A>(): Exit.Exit<A, SessionClosed | AgentError> =>
    Exit.fail(unavailable(true) ?? sessionClosed("session has ended"))

  const submit = (input: string) =>
    ask<SubmitReply, never>(
      (reply) => ({ _tag: "Submit", input, front: false, messageId: Session.newMessageId(), reply }),
      () => Exit.succeed({ _tag: "Unavailable", error: unavailable() ?? sessionClosed("session has ended") })
    )

  const sendMessage = Effect.fn("AntigravityAgent.send")(function*(input: string) {
    const r = yield* submit(input)
    if (r._tag === "Unavailable") return yield* r.error
    if (r._tag === "CapReached") return yield* agentError(capFailure(r.spent, r.estimated).message)
    if (r._tag !== "Queued") return yield* agentError("unexpected answer")
    if (r.starting || (yield* Deferred.isDone(r.q.started))) {
      yield* Deferred.await(r.q.started).pipe(Effect.mapError(asAgentError))
    }
    return r.q.messageId
  })

  const turn = Effect.fn("AntigravityAgent.turn")(function*(input: string) {
    const r = yield* submit(input)
    if (r._tag === "Unavailable") return yield* r.error
    if (r._tag === "CapReached") return yield* capFailure(r.spent, r.estimated)
    if (r._tag !== "Queued") return yield* agentError("unexpected answer")
    const turnId = yield* Deferred.await(r.q.started)
    const outcome = yield* turns.outcome(turnId)
    if (outcome._tag === "Succeeded") return outcome satisfies TurnSucceeded
    return yield* outcome
  })

  const steer = Effect.fn("AntigravityAgent.steer")(function*(input: string) {
    const messageId = Session.newMessageId()
    const r = yield* ask<SubmitReply, never>(
      (reply) => ({ _tag: "Steer", input, messageId, reply }),
      () => Exit.succeed({ _tag: "Unavailable", error: unavailable() ?? sessionClosed("session has ended") })
    )
    switch (r._tag) {
      case "Unavailable":
        return yield* r.error
      case "CapReached":
        return yield* agentError(capFailure(r.spent, r.estimated).message)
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
  }).pipe(Effect.withSpan("AntigravityAgent.interrupt"))

  const end: Effect.Effect<void, AgentError> = ask<void, AgentError>(
    (reply) => ({ _tag: "End", reply }),
    () => (life._tag === "Ended" && life.error !== null ? Exit.fail(life.error) : Exit.void)
  ).pipe(
    Effect.tap(() => Deferred.await(scopeClosed)),
    Effect.tapError(() => (life._tag === "Ended" ? Deferred.await(scopeClosed) : Effect.void)),
    Effect.withSpan("AntigravityAgent.end")
  )

  return {
    sessionId: SessionId.make(sessionId),
    provider,
    transcriptPath: Option.none(),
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
// status and history: short-lived `agy acp` processes
// ---------------------------------------------------------------------------

const tierFromInit = (init: P.InitializeResponse): string | null => {
  const meta = init["_meta"]
  if (!Predicate.isObject(meta)) return null
  const agy = "antigravity" in meta && Predicate.isObject(meta.antigravity) ? meta.antigravity : null
  if (agy === null) return null
  return "tier" in agy && typeof agy.tier === "string" && agy.tier !== "" ? agy.tier : null
}

/**
 * `Agent.status`: checks authentication via a short-lived `agy acp` connection
 * and reads quota windows via `agy usage --json` when available.
 *
 * @internal
 */
export const readStatus = (
  server: AntigravityAcp["Service"],
  layerEnv?: Readonly<Record<string, string | undefined>>,
  env?: Readonly<Record<string, string | undefined>>,
  disableTelemetry?: boolean
): Effect.Effect<AccountStatus, AgentError> =>
  Effect.scoped(
    Effect.gen(function*() {
      const mergedEnv = sessionEnv(Env.host(), layerEnv, env)
      const conn = yield* server.connect({
        cwd: tmpdir(),
        env: mergedEnv,
        ...(disableTelemetry === true ? { args: ["--disable-telemetry"] } : {})
      })
      const signedIn = yield* timed(
        "session/list",
        withAutoAuth(conn, mergedEnv, () => conn.request("session/list", {}))
      ).pipe(
        Effect.as(true),
        Effect.catchTag(
          "AntigravityRpcError",
          (e) =>
            isAuthError(e) ? Effect.succeed(false) : Effect.fail(agentError(`session/list failed: ${e.message}`, e))
        )
      )
      const fallbackPlan = tierFromInit(conn.initialize) ??
        (autoAuthMethod(Env.host(), mergedEnv) === "gemini-api-key" ? "api" : null)
      yield* conn.close
      const usage = signedIn ? yield* server.usage(mergedEnv) : null
      if (signedIn && conn.recordUsage !== undefined) yield* conn.recordUsage(usage)
      const now = yield* Clock.currentTimeMillis
      return Events.accountStatus({ signedIn, usage, fallbackPlan, checkedAtMs: now })
    })
  ).pipe(Effect.withSpan("AntigravityAgent.status"))

const sessionExistsInList = (conn: Connection, sessionId: SessionId): Effect.Effect<boolean, AgentError> =>
  Effect.gen(function*() {
    const seen = new Set<string>()
    let cursor: string | undefined = undefined
    while (true) {
      const listed: P.SessionListResponse = yield* timed(
        "session/list",
        conn.request("session/list", cursor !== undefined ? { cursor } : {})
      ).pipe(Effect.mapError(toAgentError("session/list failed")))
      if (Arr.some(listed.sessions, (s) => s.sessionId === sessionId)) return true
      const next = listed.nextCursor
      if (next == null || next === "") return false
      if (seen.has(next)) return yield* agentError(`session/list failed: pagination repeated cursor ${next}`)
      seen.add(next)
      cursor = next
    }
  })

/**
 * Reads a stored session's history by replaying `session/load` notifications.
 *
 * @internal
 */
export const readHistory = (
  server: AntigravityAcp["Service"],
  layerEnv: Readonly<Record<string, string | undefined>> | undefined,
  sessionId: SessionId,
  options: { readonly cwd: string },
  disableTelemetry?: boolean
): Effect.Effect<ReadonlyArray<AgentEvent>, SessionNotFound | AgentError> =>
  Effect.scoped(
    Effect.gen(function*() {
      const mergedEnv = sessionEnv(Env.host(), layerEnv)
      const updates: Array<P.Incoming> = []
      const conn = yield* server.connect({
        cwd: options.cwd,
        env: mergedEnv,
        ...(disableTelemetry === true ? { args: ["--disable-telemetry"] } : {}),
        onIncoming: (msg) =>
          Effect.sync(() => {
            if (P.isSessionUpdateNotification(msg) && msg.params.sessionId === sessionId) {
              updates.push(msg)
            }
          })
      })
      yield* timed(
        "session/load",
        withAutoAuth(
          conn,
          mergedEnv,
          () => conn.request("session/load", { sessionId, cwd: options.cwd, mcpServers: [] })
        )
      ).pipe(
        Effect.catchTag("AntigravityRpcError", (e) =>
          Effect.fail(
            isSessionNotFoundError(e)
              ? SessionNotFound.make({ message: e.message, sessionId })
              : agentError(`session/load failed: ${e.message}`, e)
          ))
      )
      const events = Events.historyEvents(updates, sessionId)
      if (updates.length === 0) {
        // Older `agy acp` (e.g. 1.5.13) succeeds `session/load` with no updates for unknown IDs; verify via `session/list`.
        const exists = yield* sessionExistsInList(conn, sessionId)
        if (!exists) {
          yield* conn.close
          return yield* SessionNotFound.make({ message: `Session not found: ${sessionId}`, sessionId })
        }
      }
      yield* conn.close
      return events
    })
  ).pipe(Effect.withSpan("AntigravityAgent.history"))

/**
 * The Antigravity `Agent`, on top of an `AntigravityAcp`.
 *
 * @since 0.12.0
 * @category constructors
 */
export const make = (options: Options = {}) =>
  Effect.gen(function*() {
    const server = yield* AntigravityAcp
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const capabilities: Effect.Effect<Capabilities, AgentError> = server.version.pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((version) => ({
        provider,
        version,
        steer: true,
        queue: true,
        resume: true,
        fork: true,
        structuredOutput: false,
        stream: true,
        cost: "estimated" as const,
        spendCap: "estimated" as const,
        resetTimes: true,
        hooks: false,
        refuseTool: true,
        reattach: false,
        disable: { askUser: true, subagents: true, tools: "any" as const }
      }))
    )
    return Agent.of({
      provider,
      capabilities,
      open: (runOptions) =>
        Effect.scope.pipe(
          Effect.flatMap(Scope.fork),
          Effect.flatMap((scope) =>
            openSession(server, options, runOptions, scope).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, paths),
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
            )
          )
        ),
      status: (statusOptions = {}) => readStatus(server, options.env, statusOptions.env, options.disableTelemetry),
      history: (sessionId, historyOptions) =>
        readHistory(server, options.env, sessionId, historyOptions, options.disableTelemetry)
    })
  })

/**
 * `Agent` backed by `agy acp`; requires `AntigravityAcp`, `FileSystem`, and
 * `Path` (`NodeServices.layer`, `BunServices.layer`).
 *
 * @example
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { AntigravityAgent, AntigravityAcp } from "@jpowersdev/effect-agent/antigravity"
 * import { Layer } from "effect"
 *
 * const layer = AntigravityAgent.layer().pipe(
 *   Layer.provide(AntigravityAcp.layer()),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @since 0.12.0
 * @category layers
 */
export const layer = (
  options: Options = {}
): Layer.Layer<Agent, never, AntigravityAcp | FileSystem.FileSystem | Path.Path> => Layer.effect(Agent, make(options))
