/**
 * Provider-neutral coding agent. Each provider module exports a `layer` that
 * provides `Agent`:
 *
 * ```ts skip-type-checking
 * import { NodeServices } from "@effect/platform-node"
 * import { ClaudeAgent, ClaudeSdk } from "@jpowersdev/effect-agent/claude"
 * program.pipe(
 *   Effect.provide(ClaudeAgent.layer().pipe(Layer.provide(ClaudeSdk.layer()), Layer.provide(NodeServices.layer))),
 * )
 * ```
 *
 * A session is a scoped resource: closing its Scope stops the agent process.
 *
 * @since 0.1.0
 */
import { Array as Arr, Context, Effect, Option, pipe, Schema, Scope, String as Str } from "effect"
import type { AgentError } from "./AgentError.ts"
import type { AgentEvent } from "./AgentEvent.ts"
import { type AgentSession, SessionId, type SessionNotFound } from "./AgentSession.ts"
import { DurationInput, EnvOverrides } from "./internal/schema.ts"
import { LimitWindowStatus } from "./UsageLimit.ts"

/**
 * Reasoning effort for a turn.
 *
 * @since 0.1.0
 * @category models
 */
export const Effort = Schema.Literals(["minimal", "low", "medium", "high", "xhigh", "max"])
/**
 * @since 0.1.0
 * @category models
 */
export type Effort = typeof Effort.Type

/**
 * An MCP server for `RunSettings.mcpServers`: Streamable HTTP, or a command
 * speaking MCP on stdio.
 *
 * @since 0.8.0
 * @category models
 */
export const McpServer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("http"),
    url: Schema.String,
    /** Sent with every request, as `{ Authorization: "Bearer ..." }`. */
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("stdio"),
    command: Schema.String,
    args: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
])
/**
 * @since 0.8.0
 * @category models
 */
export type McpServer = typeof McpServer.Type

/**
 * Everything in `RunOptions` but `hooks`, as a Schema: plain data that can
 * be stored or sent to another process (`DetachedAgent` sends it to its host).
 * Durations encode as millis; an `env` value of `undefined` as `null`.
 *
 * @since 0.2.0
 * @category models
 */
export const RunSettings = Schema.Struct({
  cwd: Schema.String,
  /**
   * Applied over the host environment. `undefined` removes a variable.
   * Host markers that make an agent think it is nested (e.g. `CLAUDECODE`)
   * are always removed.
   */
  env: Schema.optionalKey(EnvOverrides),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Effort),
  /** Added to the provider's default system prompt; never replaces it. */
  appendSystemPrompt: Schema.optionalKey(Schema.String),
  disable: Schema.optionalKey(
    Schema.Struct({
      /** The agent's ask-the-user tools (Claude `AskUserQuestion`, Codex `request_user_input`); on Codex, some are refused when called. */
      askUser: Schema.optionalKey(Schema.Boolean),
      /** Subagent tools (Claude `Agent`/`Task`, Codex multi-agent). */
      subagents: Schema.optionalKey(Schema.Boolean),
      /** Provider-native tool names. Removed where the provider can; on Codex, some are refused when called instead. */
      tools: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    }),
  ),
  /**
   * MCP servers and connectors from the machine's own setup. Without this, a
   * session asks for none: no MCP servers, no claude.ai connectors, no ChatGPT
   * apps (Codex 0.162.1 still loads the servers in its `config.toml`). With
   * it, the session loads the servers its provider is configured with (on
   * Claude, also the account's claude.ai connectors), and checks every call to
   * their tools in this process: refused unless its `server/tool` name matches
   * an `allow` glob and no `deny` glob. On Codex the check is a hook, so `open`
   * fails where hooks can't run.
   *
   * `server/tool` is the provider's `mcp__<server>__<tool>` split at the first
   * `__`, after the provider has rewritten the names: Claude makes every
   * character outside `[A-Za-z0-9_-]` `_`; Codex makes every character outside
   * `[A-Za-z0-9_]` `_` (so `-` too: `my-server/list-files` is
   * `my_server/list_files`), and adds a hash to servers whose rewritten names
   * collide. Write globs in the rewritten form. A claude.ai connector's server
   * is `claude_ai_<Name>`, as `claude_ai_Slack`. The servers `mcpServers` adds
   * are checked too. A name
   * with another `__` must pass under every reading. Globs are `effect/Glob`'s:
   * `*` stays within the server or the tool, `{a,b}` is either. Reading MCP
   * resources is always refused. Built-in tools are unaffected.
   */
  mcp: Schema.optionalKey(
    Schema.Struct({
      /** `server/tool` globs a call must match, as `claude_ai_Slack/slack_{read,search}_*`. `[]` loads the servers, but nothing can be called. */
      allow: Schema.Array(Schema.String),
      /** Refused even when allowed, as `*\/*{send,reply,delete,trash}*`. */
      deny: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    }),
  ),
  /**
   * MCP servers for this session alone, by name, as a task's own server with
   * its own token. They load with or without `mcp`: without it they are the
   * only servers and every tool on them can be called; with it they load
   * beside the machine's and `mcp.allow` checks their calls too.
   *
   * A name must be what the provider calls the server, so a glob can match
   * it: `open` fails on Codex for one with a character outside
   * `[A-Za-z0-9_]` (Codex would rename it), and on Claude outside
   * `[A-Za-z0-9_-]`.
   */
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, McpServer)),
  /** Spend cap in USD. Native for Claude; estimated from tokens for Codex. */
  spendCapUsd: Schema.optionalKey(Schema.Finite),
  /** Resume an existing session; fails with `SessionNotFound` if the provider has no record of it. */
  resume: Schema.optionalKey(SessionId),
  /**
   * With `resume`: continue a copy of that session under a new id, and leave
   * the original as it is. The session's `sessionId` (and `SessionStarted`)
   * are the copy's. `open` fails with an `AgentError` for `fork` without
   * `resume`. Only where `capabilities.fork` is true.
   */
  fork: Schema.optionalKey(Schema.Boolean),
  /**
   * A JSON Schema every turn of the session must answer in. A turn that
   * succeeds carries the answer, parsed, as `TurnSucceeded.structured`
   * (`finalText` is the same answer as JSON text); one that ends without a
   * fitting answer fails with `StructuredOutputFailed`.
   *
   * It is the session's, not a turn's: Claude Code takes it when it starts
   * (`outputFormat`), so the same holds for Codex, where it goes on every
   * `turn/start`. It is not stored with the session: a resume or fork has
   * the schema its own `open` passes, or none.
   *
   * Write it for both: an object at the top, with `additionalProperties:
   * false` and every property in `required` (OpenAI's strict form, which
   * Codex's API refuses to go without). Only where
   * `capabilities.structuredOutput` is true.
   */
  outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  /**
   * Report text as the model writes it, not only when a block is complete:
   * `text` adds `TextDelta` events and `thinking` adds `ThinkingDelta`
   * events. The whole-block `Text` events are the same either way.
   *
   * Off by default, because there is one event for every few words: each is
   * decoded, sent to every subscriber and, on a detached session, written to
   * the host's event log. Turn it on where someone is watching the answer
   * arrive. Without it, the same frames are `Heartbeat`s at most once a
   * second. Only where `capabilities.stream` is true; a session host from a
   * release before 0.11.0 ignores it and sends no deltas.
   */
  stream: Schema.optionalKey(
    Schema.Struct({
      text: Schema.optionalKey(Schema.Boolean),
      thinking: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /**
   * End a running turn `Stalled` after this long with no events. `Heartbeat`
   * events count, so a model that is thinking is not idle. While a tool call
   * is running (a `ToolCall` without its `ToolResult`) the limit is `toolIdle`,
   * which defaults to `idle`. A stalled turn is interrupted; if it hasn't
   * ended after `grace` (default 10 seconds) the agent process is killed,
   * which ends the session.
   */
  watchdog: Schema.optionalKey(
    Schema.Struct({
      idle: DurationInput,
      toolIdle: Schema.optionalKey(DurationInput),
      grace: Schema.optionalKey(DurationInput),
    }),
  ),
})
/**
 * @since 0.2.0
 * @category models
 */
export type RunSettings = typeof RunSettings.Type

/**
 * Options for `Agent.open`: `RunSettings`, plus hooks.
 *
 * @since 0.1.0
 * @category models
 */
export interface RunOptions extends RunSettings {
  /** Callbacks that can add context to the turn. Only where `capabilities.hooks` is true. */
  readonly hooks?: Hooks
}

/**
 * `RunOptions` without its hooks (functions can't leave the process).
 *
 * @since 0.2.0
 * @category utils
 */
export const settingsOf = (options: RunOptions): RunSettings => {
  const { hooks: _hooks, ...settings } = options
  return settings
}

/**
 * The tool call passed to `Hooks.beforeTool` and `Hooks.afterTool`.
 *
 * @since 0.1.0
 * @category models
 */
export interface ToolHookInput {
  readonly callId: string
  readonly name: string
  readonly input: unknown
}

/**
 * What `Hooks.beforeTool` returns to stop a call: the tool doesn't run, and the
 * model gets `reason` as its result. Make one with `refuseTool`.
 *
 * @since 0.7.0
 * @category models
 */
export interface ToolRefusal {
  readonly _tag: "ToolRefusal"
  readonly reason: string
}

/**
 * Refuse a tool call from `Hooks.beforeTool`, with the reason the model gets
 * as the tool's result. An empty reason is replaced, as Codex needs one.
 *
 * @since 0.7.0
 * @category constructors
 */
export const refuseTool = (reason: string): ToolRefusal => ({
  _tag: "ToolRefusal",
  reason: Str.trim(reason) === "" ? "This tool call was refused." : reason,
})

/**
 * Whether a `beforeTool` result refuses the call.
 *
 * @since 0.7.0
 * @category guards
 */
export const isToolRefusal = (u: unknown): u is ToolRefusal =>
  typeof u === "object" && u !== null && (u as { readonly _tag?: unknown })._tag === "ToolRefusal"

/**
 * What `Hooks.beforeTool` returns: text to add to the model's context (or
 * none), or a `ToolRefusal`.
 *
 * @since 0.7.0
 * @category models
 */
export type BeforeToolResult = Option.Option<string> | ToolRefusal

/**
 * Each hook may return text that is added to the model's context. Hooks run
 * inside the agent's tool loop, so keep them fast; a failing hook adds nothing.
 *
 * `beforeTool` may instead refuse the call (`refuseTool`): the tool doesn't
 * run, and the model gets the reason as its result. A refusal holds with
 * permissions bypassed, as for `mcp`. It fails open: a hook that fails, times
 * out, or (on a detached session) has no client to answer it refuses nothing.
 * Where `capabilities.refuseTool` isn't true, as on a host from an older
 * release, a refusal is only added to the model's context, and the tool runs.
 *
 * @since 0.1.0
 * @category models
 */
export interface Hooks {
  readonly beforeTool?: (call: ToolHookInput) => Effect.Effect<BeforeToolResult>
  readonly afterTool?: (
    call: ToolHookInput & { readonly output: string; readonly isError: boolean },
  ) => Effect.Effect<Option.Option<string>>
  /** The agent is about to end its turn. Returning text keeps the turn going with that text as context. */
  readonly beforeStop?: () => Effect.Effect<Option.Option<string>>
}

/**
 * What a provider supports, from `Agent.capabilities`.
 *
 * @since 0.1.0
 * @category models
 */
export const Capabilities = Schema.Struct({
  provider: Schema.String,
  /** The agent tool's version, when known without a turn. */
  version: Schema.NullOr(Schema.String),
  steer: Schema.Boolean,
  queue: Schema.Boolean,
  resume: Schema.Boolean,
  /** `RunOptions.fork` works. Absent from a host on a release before 0.10.0. */
  fork: Schema.optionalKey(Schema.Boolean),
  /** `RunOptions.outputSchema` works. Absent from a host on a release before 0.10.0. */
  structuredOutput: Schema.optionalKey(Schema.Boolean),
  /** `RunOptions.stream` works. Absent from a host on a release before 0.11.0. */
  stream: Schema.optionalKey(Schema.Boolean),
  cost: Schema.Literals(["reported", "estimated", "none"]),
  spendCap: Schema.Literals(["native", "estimated", "none"]),
  resetTimes: Schema.Boolean,
  hooks: Schema.Boolean,
  /** `beforeTool` can refuse a call (`refuseTool`). Absent from a host on a release before 0.7.0. */
  refuseTool: Schema.optionalKey(Schema.Boolean),
  reattach: Schema.Boolean,
  /** Which `RunOptions.disable` settings are enforced (not merely requested). */
  disable: Schema.Struct({
    askUser: Schema.Boolean,
    subagents: Schema.Boolean,
    /** `any`: every native tool name; `some`: only names the provider can turn off (others fail `open`). See `disable.tools`. */
    tools: Schema.Literals(["any", "some"]),
  }),
})
/**
 * @since 0.1.0
 * @category models
 */
export type Capabilities = typeof Capabilities.Type

/**
 * Sign-in and usage-limit status, from `Agent.status`.
 *
 * @since 0.1.0
 * @category models
 */
export const AccountStatus = Schema.Struct({
  provider: Schema.String,
  /** Signed in, and no limit window or spend control is exhausted. */
  usable: Schema.Boolean,
  reason: Schema.NullOr(Schema.Literals(["unauthenticated", "usage_limited", "spend_limited"])),
  windows: Schema.Array(LimitWindowStatus),
  /** Subscription or plan name, e.g. `pro` or `max`. */
  plan: Schema.NullOr(Schema.String),
  checkedAt: Schema.DateTimeUtcFromMillis,
})
/**
 * @since 0.1.0
 * @category models
 */
export type AccountStatus = typeof AccountStatus.Type

/**
 * Whether a limit window applies to `model`: windows without a model apply
 * to all; a per-model window applies when the model id contains its family
 * name (e.g. `claude-fable-5-1` and `fable`).
 *
 * @example
 * ```ts
 * import { appliesTo } from "@jpowersdev/effect-agent"
 * import { Option } from "effect"
 * import assert from "node:assert"
 *
 * const weeklyFable = {
 *   window: "weekly",
 *   label: "seven_day_fable",
 *   usedPercent: 100,
 *   resetsAt: null,
 *   model: Option.some("fable")
 * } as const
 *
 * assert.strictEqual(appliesTo(weeklyFable, "claude-fable-5-1"), true)
 * assert.strictEqual(appliesTo(weeklyFable, "claude-sonnet-5-5"), false)
 * ```
 *
 * @since 0.1.0
 * @category predicates
 */
export const appliesTo = (window: LimitWindowStatus, model: string): boolean =>
  Option.match(window.model, {
    onNone: () => true,
    onSome: (family) => pipe(model, Str.toLowerCase, Str.includes(Str.toLowerCase(family))),
  })

/**
 * `status.usable`, and no exhausted per-model window caps `model`. A full
 * per-model window doesn't make the whole account unusable (other models
 * still run), but it does stop a run on that model.
 *
 * @since 0.1.0
 * @category predicates
 */
export const usableFor = (status: AccountStatus, model: string): boolean =>
  status.usable &&
  !Arr.some(status.windows, (w) => Option.isSome(w.model) && appliesTo(w, model) && (w.usedPercent ?? 0) >= 100)

/**
 * Options for `Agent.status`.
 *
 * @since 0.1.0
 * @category models
 */
export interface StatusOptions {
  /**
   * Applied over the host environment like `RunOptions.env`, e.g. to check
   * another account: `{ CLAUDE_CONFIG_DIR: "..." }` or `{ CODEX_HOME: "..." }`.
   */
  readonly env?: Readonly<Record<string, string | undefined>>
}

/**
 * The provider-neutral agent service; each provider module's `layer` provides it.
 *
 * @example
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Agent } from "@jpowersdev/effect-agent"
 * import { ClaudeAgent, ClaudeSdk } from "@jpowersdev/effect-agent/claude"
 * import { Effect, Layer, Stream } from "effect"
 *
 * const program = Effect.gen(function*() {
 *   const agent = yield* Agent
 *   const session = yield* agent.open({ cwd: process.cwd(), spendCapUsd: 5 })
 *   // Subscribe before sending, so no event is missed
 *   const events = yield* session.subscribe
 *   yield* events.pipe(
 *     Stream.runForEach(Effect.logInfo),
 *     Effect.forkScoped
 *   )
 *   return yield* session.turn("Fix the failing test")
 * }).pipe(
 *   // Closing the scope ends the session and stops the agent process
 *   Effect.scoped,
 *   Effect.provide(ClaudeAgent.layer().pipe(Layer.provide(ClaudeSdk.layer()), Layer.provide(NodeServices.layer)))
 * )
 * ```
 *
 * @since 0.1.0
 * @category services
 */
export class Agent extends Context.Service<
  Agent,
  {
    readonly provider: string
    readonly capabilities: Effect.Effect<Capabilities, AgentError>
    readonly open: (options: RunOptions) => Effect.Effect<AgentSession, SessionNotFound | AgentError, Scope.Scope>
    /** Sign-in and usage-limit status, without running a turn. */
    readonly status: (options?: StatusOptions) => Effect.Effect<AccountStatus, AgentError>
    /**
     * A stored session's history as events: `UserMessage`, `Text`, `ToolCall`,
     * `ToolResult`, `Compacted`, grouped by `TurnStarted`, with `TurnEnded`
     * where the provider recorded how the turn ended.
     */
    readonly history: (
      sessionId: SessionId,
      options: { readonly cwd: string },
    ) => Effect.Effect<ReadonlyArray<AgentEvent>, SessionNotFound | AgentError>
  }
>()("@jpowersdev/effect-agent/Agent") {}
