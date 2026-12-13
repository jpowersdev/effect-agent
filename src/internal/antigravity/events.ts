/**
 * Pure mapping from `agy acp` frames to `AgentEvent`s, classification of a
 * completed turn into a `TurnOutcome`, account status mapping, and replayed
 * history folding.
 *
 * @since 0.12.0
 */
import { Array as Arr, DateTime, Number as Num, Option, pipe, Predicate, String as Str } from "effect"
import type { AccountStatus, SessionSettings } from "../../Agent.ts"
import type { AgentEvent } from "../../AgentEvent.ts"
import type { AntigravityRpcError, ProcessExit } from "../../antigravity/AntigravityAcp.ts"
import { MessageId } from "../../Message.ts"
import {
  AgentFailed,
  AuthFailed,
  ContextExhausted,
  Interrupted,
  ProcessKilled,
  SpendCapReached,
  Stalled,
  Throttled,
  TurnId,
  type TurnOutcome,
  UsageLimited
} from "../../Turn.ts"
import type { TokenUsage } from "../../Usage.ts"
import type { LimitWindowKind, LimitWindowStatus } from "../../UsageLimit.ts"
import * as Json from "../json.ts"
import * as Mcp from "../mcp.ts"
import { oneLine } from "../text.ts"
import * as P from "./protocol.ts"

// ---------------------------------------------------------------------------
// Usage helpers
// ---------------------------------------------------------------------------

/** @since 0.12.0 */
export const zeroUsage: TokenUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: null
}

const finiteNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
const tokenCount = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null)

/** @since 0.12.0 */
export const toTokenUsage = (u: P.AcpUsage): TokenUsage => ({
  inputTokens: tokenCount(u.inputTokens) ?? 0,
  cachedInputTokens: tokenCount(u.cachedReadTokens) ?? tokenCount(u.cachedInputTokens) ?? 0,
  outputTokens: tokenCount(u.outputTokens) ?? 0,
  reasoningTokens: tokenCount(u.thoughtTokens) ?? tokenCount(u.reasoningTokens) ?? null
})

/**
 * Merges a (possibly partial) cumulative usage snapshot into `prev`, preserving
 * any omitted categories from `prev` and preventing monotonic counters from regressing.
 *
 * @internal
 */
export const mergeCumulativeUsage = (
  prev: TokenUsage,
  u: P.AcpUsage
): { readonly usage: TokenUsage; readonly updated: boolean; readonly changed: boolean } => {
  const input = tokenCount(u.inputTokens)
  const cached = tokenCount(u.cachedReadTokens) ?? tokenCount(u.cachedInputTokens)
  const output = tokenCount(u.outputTokens)
  const reasoning = tokenCount(u.thoughtTokens) ?? tokenCount(u.reasoningTokens)
  if (input === null && cached === null && output === null && reasoning === null) {
    return { usage: prev, updated: false, changed: false }
  }
  const usage: TokenUsage = {
    inputTokens: input !== null ? Math.max(prev.inputTokens, input) : prev.inputTokens,
    cachedInputTokens: cached !== null ? Math.max(prev.cachedInputTokens, cached) : prev.cachedInputTokens,
    outputTokens: output !== null ? Math.max(prev.outputTokens, output) : prev.outputTokens,
    reasoningTokens: reasoning !== null ? Math.max(prev.reasoningTokens ?? 0, reasoning) : prev.reasoningTokens
  }
  const changed = usage.inputTokens > prev.inputTokens ||
    usage.cachedInputTokens > prev.cachedInputTokens ||
    usage.outputTokens > prev.outputTokens ||
    (usage.reasoningTokens ?? 0) > (prev.reasoningTokens ?? 0)
  return { usage, updated: true, changed }
}

/** @since 0.12.0 */
export const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  reasoningTokens: a.reasoningTokens === null && b.reasoningTokens === null
    ? null
    : (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0)
})

/** @since 0.12.0 */
export const subtractUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
  cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  reasoningTokens: a.reasoningTokens === null
    ? null
    : Math.max(0, a.reasoningTokens - (b.reasoningTokens ?? 0))
})

const hasRecognizedTokenCount = (u: P.AcpUsage): boolean =>
  tokenCount(u.inputTokens) !== null ||
  tokenCount(u.outputTokens) !== null ||
  tokenCount(u.thoughtTokens) !== null ||
  tokenCount(u.reasoningTokens) !== null ||
  tokenCount(u.cachedReadTokens) !== null ||
  tokenCount(u.cachedInputTokens) !== null

/**
 * Extracts a `TokenUsage` from an ACP usage object, or `null` when it contains
 * no recognized nonnegative token counters.
 *
 * @internal
 */
export const usageOf = (u: P.AcpUsage): TokenUsage | null => (hasRecognizedTokenCount(u) ? toTokenUsage(u) : null)

/** Extract usage from a `token_usage` update, whether nested under `usage` or flat. */
export const tokenUsageFromUpdate = (u: P.TokenUsageNotification): TokenUsage | null => {
  if (Predicate.isObject(u.usage) && !Arr.isArray(u.usage)) return usageOf(u.usage)
  return usageOf(u)
}

// ---------------------------------------------------------------------------
// Content & tool call extraction
// ---------------------------------------------------------------------------

const textOfContentBlock = (block: unknown): string => {
  if (!Predicate.isObject(block)) return ""
  if ("type" in block && block.type === "text" && "text" in block && typeof block.text === "string") return block.text
  if (
    "type" in block &&
    block.type === "resource" &&
    "resource" in block &&
    Predicate.isObject(block.resource) &&
    "text" in block.resource &&
    typeof block.resource.text === "string"
  ) {
    return block.resource.text
  }
  return ""
}

const textOfToolContent = (items: ReadonlyArray<P.ToolCallContent> | null | undefined): string =>
  pipe(
    Arr.isArray(items) ? items : [],
    Arr.flatMap((item): Array<string> => {
      if (!Predicate.isObject(item)) return []
      if (item.type === "content" && "content" in item && Predicate.isObject(item.content)) {
        const text = textOfContentBlock(item.content)
        return text !== "" ? [text] : [Json.stringify(item.content)]
      }
      if (item.type === "diff" && "path" in item && typeof item.path === "string") {
        const next = "newText" in item && typeof item.newText === "string" ? item.newText : ""
        return [next !== "" ? `${item.path}\n${next}` : item.path]
      }
      if (item.type === "terminal" && "terminalId" in item && typeof item.terminalId === "string") {
        return [`terminal:${item.terminalId}`]
      }
      return [Json.stringify(item)]
    }),
    Arr.join("\n")
  )

const summaryFromInput = (input: unknown): string | null => {
  if (!Predicate.isObject(input)) return null
  for (const key of ["CommandLine", "command", "Path", "path", "file_path", "query", "url"]) {
    if (key in input && typeof input[key] === "string" && Str.trim(input[key]) !== "") {
      return Str.trim(input[key])
    }
  }
  return null
}

const metaToolName = (u: P.ToolCallUpdateBase): string | null => {
  const meta = u["_meta"]
  if (!Predicate.isObject(meta)) return null
  if ("toolName" in meta && typeof meta.toolName === "string" && meta.toolName !== "") return meta.toolName
  const agy = "antigravity" in meta && Predicate.isObject(meta.antigravity) ? meta.antigravity : null
  if (agy !== null && "toolName" in agy && typeof agy.toolName === "string" && agy.toolName !== "") return agy.toolName
  return null
}

/**
 * The `name`, `summary` and `input` of a `ToolCall` event.
 *
 * @since 0.12.0
 * @category models
 */
export interface ToolCallInfo {
  readonly name: string
  readonly summary: string
  readonly input: unknown
}

/** @since 0.12.0 */
export const toolCallOf = (u: P.ToolCallUpdateBase, knownServers?: ReadonlySet<string>): ToolCallInfo => {
  const rawName = (typeof u.name === "string" && u.name !== "" ? u.name : null) ??
    metaToolName(u) ??
    (typeof u.kind === "string" && u.kind !== "" ? u.kind : null) ??
    (typeof u.title === "string" && u.title !== "" ? u.title : null) ??
    "tool"
  const rawInput = u.rawInput !== undefined ? u.rawInput : u.locations != null ? { locations: u.locations } : {}

  // Normalize Antigravity's lazy `call_mcp_tool` to the provider-neutral `mcp__<server>__<tool>` shape.
  if (
    rawName === "call_mcp_tool" &&
    Predicate.isObject(rawInput) &&
    "ServerName" in rawInput &&
    typeof rawInput.ServerName === "string" &&
    rawInput.ServerName !== "" &&
    "ToolName" in rawInput &&
    typeof rawInput.ToolName === "string" &&
    rawInput.ToolName !== ""
  ) {
    const server = rawInput.ServerName
    const tool = rawInput.ToolName
    const summary = (typeof u.title === "string" && Str.trim(u.title) !== "" ? Str.trim(u.title) : null) ??
      `${server}.${tool}`
    const input = "Arguments" in rawInput && rawInput.Arguments !== undefined ? rawInput.Arguments : rawInput
    return { name: `mcp__${server}__${tool}`, summary, input }
  }

  // Normalize eager `mcp_<server>_<tool>` when a single known server matches cleanly
  // and the name isn't already a double-underscore `mcp__<server>__<tool>`.
  let name = rawName
  if (knownServers !== undefined && Str.startsWith("mcp_")(rawName) && Mcp.readings(rawName).length === 0) {
    const rest = Str.slice("mcp_".length)(rawName)
    const matches: Array<readonly [string, string]> = []
    for (const server of knownServers) {
      const prefix = `${server}_`
      if (Str.startsWith(prefix)(rest) && rest.length > prefix.length) {
        matches.push([server, Str.slice(prefix.length)(rest)])
      }
    }
    if (matches.length === 1) {
      const [server, tool] = matches[0]
      name = `mcp__${server}__${tool}`
    }
  }

  const firstLocation = Arr.isArray(u.locations) && u.locations.length > 0 && Predicate.isObject(u.locations[0]) &&
      typeof u.locations[0].path === "string"
    ? u.locations[0].path
    : null
  const rawSummary = (typeof u.title === "string" && Str.trim(u.title) !== "" ? Str.trim(u.title) : null) ??
    summaryFromInput(u.rawInput) ??
    firstLocation ??
    name
  const cleaned = oneLine(rawSummary)
  const summary = cleaned !== "" ? cleaned : oneLine(name)
  return { name, summary, input: rawInput }
}

/** @since 0.12.0 */
export const toolResultOf = (
  u: P.ToolCallUpdateBase
): { readonly isError: boolean; readonly output: string } | null => {
  if (u.status !== "completed" && u.status !== "failed") return null
  const fromContent = textOfToolContent(u.content)
  const output = fromContent !== ""
    ? fromContent
    : typeof u.rawOutput === "string"
    ? u.rawOutput
    : u.rawOutput !== undefined && u.rawOutput !== null
    ? Json.stringify(u.rawOutput)
    : ""
  return { isError: u.status === "failed", output }
}

// ---------------------------------------------------------------------------
// Streaming notification mapping
// ---------------------------------------------------------------------------

/**
 * Minimum time between `Heartbeat` events.
 *
 * @since 0.12.0
 * @category constants
 */
export const HEARTBEAT_INTERVAL_MS = 1000

/**
 * Mutable state carried across a session's ACP notifications.
 *
 * @since 0.12.0
 * @category models
 */
export interface MapState {
  /** Tool calls already announced (by toolCallId). */
  readonly announced: Set<string>
  /** Tool calls whose terminal result was already emitted. */
  readonly completed: Set<string>
  lastHeartbeatMs: number
  /** Active assistant text block being accumulated from `agent_message_chunk`s. */
  textBlock: { readonly key: string; text: string; lastRaw: unknown } | null
  /** Active reasoning block key for `agent_thought_chunk`s without a `messageId`. */
  thinkingKey: string | null
  blockSeq: number
  /** All flushed assistant text blocks in the current turn. */
  readonly turnTexts: Array<string>
  readonly stream?: SessionSettings["stream"]
  readonly knownServers?: ReadonlySet<string>
}

/** @since 0.12.0 */
export const makeMapState = (stream?: SessionSettings["stream"], knownServers?: ReadonlySet<string>): MapState => ({
  announced: new Set(),
  completed: new Set(),
  lastHeartbeatMs: -Infinity,
  textBlock: null,
  thinkingKey: null,
  blockSeq: 0,
  turnTexts: [],
  ...(stream !== undefined && { stream }),
  ...(knownServers !== undefined && { knownServers })
})

/** Reset per-turn buffers at the start or end of a turn. */
export const resetTurnBuffers = (state: MapState): void => {
  state.textBlock = null
  state.thinkingKey = null
  state.turnTexts.length = 0
}

/** Flush any buffered assistant text block as a complete `Text` event. */
export const flushText = (state: MapState, turnId: TurnId | null): Array<AgentEvent> => {
  const block = state.textBlock
  if (block === null) return []
  state.textBlock = null
  state.turnTexts.push(block.text)
  return [{ _tag: "Text", turnId, key: block.key, text: block.text, raw: block.lastRaw }]
}

/** The final assistant text of the current turn (after flushing any open block). */
export const finalTextOf = (state: MapState): string => state.turnTexts.at(-1) ?? ""

const isHeartbeatUpdate = (kind: string): boolean =>
  kind === "plan" ||
  kind === "plan_update" ||
  kind === "usage_update" ||
  kind === "token_usage" ||
  kind === "compaction_summary_chunk"

/**
 * Maps one `session/update` notification during an active (or idle) session.
 *
 * @since 0.12.0
 * @category mapping
 */
export const mapNotification = (
  msg: P.Incoming,
  turnId: TurnId | null,
  state: MapState,
  nowMs: number
): Array<AgentEvent> => {
  const raw = msg
  if ("id" in msg && msg.id !== undefined) return [{ _tag: "Other", raw }]
  if (!P.isSessionUpdateNotification(msg)) return [{ _tag: "Other", raw }]

  const update = msg.params.update
  const heartbeat = (): Array<AgentEvent> => {
    if (nowMs - state.lastHeartbeatMs < HEARTBEAT_INTERVAL_MS) return []
    state.lastHeartbeatMs = nowMs
    return [{ _tag: "Heartbeat", turnId, raw }]
  }

  if (P.isKnownUpdate(update)) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = textOfContentBlock(update.content)
        if (text === "") return []
        state.thinkingKey = null
        const out: Array<AgentEvent> = []
        const explicitKey = typeof update.messageId === "string" && update.messageId !== "" ? update.messageId : null
        if (state.textBlock !== null && explicitKey !== null && state.textBlock.key !== explicitKey) {
          out.push(...flushText(state, turnId))
        }
        if (state.textBlock === null) {
          const key = explicitKey ?? `${turnId ?? "session"}:text:${++state.blockSeq}`
          state.textBlock = { key, text, lastRaw: raw }
        } else {
          state.textBlock.text += text
          state.textBlock.lastRaw = raw
        }
        if (state.stream?.text === true) {
          out.push({ _tag: "TextDelta", turnId, key: state.textBlock.key, text, raw })
        } else {
          out.push(...heartbeat())
        }
        return out
      }
      case "agent_thought_chunk": {
        const text = textOfContentBlock(update.content)
        const explicitKey = typeof update.messageId === "string" && update.messageId !== "" ? update.messageId : null
        const key = explicitKey ?? state.thinkingKey ?? `${turnId ?? "session"}:thinking:${++state.blockSeq}`
        state.thinkingKey = key
        if (text === "") return []
        if (state.stream?.thinking === true) {
          return [{ _tag: "ThinkingDelta", turnId, key, text, raw }]
        }
        return heartbeat()
      }
      case "tool_call": {
        state.thinkingKey = null
        const out: Array<AgentEvent> = [...flushText(state, turnId)]
        if (!state.announced.has(update.toolCallId)) {
          state.announced.add(update.toolCallId)
          out.push({
            _tag: "ToolCall",
            turnId,
            callId: update.toolCallId,
            ...toolCallOf(update, state.knownServers),
            raw
          })
        }
        const result = toolResultOf(update)
        if (result !== null && !state.completed.has(update.toolCallId)) {
          state.completed.add(update.toolCallId)
          out.push({ _tag: "ToolResult", turnId, callId: update.toolCallId, ...result, raw })
        }
        return out
      }
      case "tool_call_update": {
        const result = toolResultOf(update)
        if (result !== null) {
          if (state.completed.has(update.toolCallId)) return []
          const out: Array<AgentEvent> = []
          if (!state.announced.has(update.toolCallId)) {
            out.push(...flushText(state, turnId))
            state.announced.add(update.toolCallId)
            out.push({
              _tag: "ToolCall",
              turnId,
              callId: update.toolCallId,
              ...toolCallOf(update, state.knownServers),
              raw
            })
          }
          state.completed.add(update.toolCallId)
          out.push({ _tag: "ToolResult", turnId, callId: update.toolCallId, ...result, raw })
          return out
        }
        if (
          !state.announced.has(update.toolCallId) &&
          (update.title != null || update.name != null || update.kind != null)
        ) {
          state.announced.add(update.toolCallId)
          return [...flushText(state, turnId), {
            _tag: "ToolCall",
            turnId,
            callId: update.toolCallId,
            ...toolCallOf(update, state.knownServers),
            raw
          }]
        }
        return heartbeat()
      }
      case "compaction_update": {
        if (update.status === undefined || update.status === "completed") {
          return [
            ...flushText(state, turnId),
            {
              _tag: "Compacted",
              turnId,
              trigger: update.trigger === "auto" || update.trigger === "manual" ? update.trigger : null,
              raw
            }
          ]
        }
        return heartbeat()
      }
    }
  }
  return isHeartbeatUpdate(update.sessionUpdate) ? heartbeat() : [{ _tag: "Other", raw }]
}

// ---------------------------------------------------------------------------
// Outcome classification
// ---------------------------------------------------------------------------

/** @since 0.12.0 */
export const stalledFailure = (stall: { readonly idleMs: number; readonly inTool: boolean }): Stalled =>
  Stalled.make({
    message: `no events for ${(stall.idleMs / 1000).toFixed(1)}s${
      stall.inTool ? " while a tool call was running" : ""
    }; the watchdog stopped the turn`,
    idleMs: stall.idleMs,
    inTool: stall.inTool
  })

const parseDateTime = (value: unknown): DateTime.Utc | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Treat small numbers (< 1e12) as unix seconds, larger as milliseconds.
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    return Option.getOrNull(DateTime.make(ms))
  }
  if (typeof value === "string" && Str.trim(value) !== "") {
    return Option.getOrNull(DateTime.make(value))
  }
  return null
}

const parseLimitWindow = (value: unknown): LimitWindowKind => {
  if (typeof value !== "string") return "other"
  const lower = Str.toLowerCase(value)
  if (
    Str.includes("five")(lower) || Str.includes("5h")(lower) || Str.includes("5_h")(lower) ||
    Str.includes("5-h")(lower) || lower === "session"
  ) {
    return "five_hour"
  }
  if (Str.includes("week")(lower) || Str.includes("seven")(lower) || Str.includes("7d")(lower)) {
    return "weekly"
  }
  return "other"
}

const extractResetFromMessage = (message: string): DateTime.Utc | null => {
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/.exec(message)
  return iso !== null ? parseDateTime(iso[0]) : null
}

/**
 * Context known by the session when classifying a `session/prompt` response or error.
 *
 * @since 0.12.0
 * @category models
 */
export interface OutcomeContext {
  readonly turnId: TurnId
  readonly finalText: string
  readonly interruptRequested: boolean
  readonly spendCap: { readonly capUsd: number; readonly spentUsd: number; readonly estimated: boolean } | null
  readonly stalled: { readonly idleMs: number; readonly inTool: boolean } | null
  readonly processExit: ProcessExit | null
}

/**
 * Classifies a `session/prompt` `PromptResponse` into a `TurnOutcome`.
 *
 * @since 0.12.0
 * @category outcomes
 */
export const classifyResponse = (response: P.PromptResponse, ctx: OutcomeContext): TurnOutcome => {
  if (ctx.stalled !== null && response.stopReason !== "end_turn") return stalledFailure(ctx.stalled)
  if (ctx.processExit !== null) {
    return ProcessKilled.make({
      message: `agy acp exited (${ctx.processExit.signal ?? `code ${ctx.processExit.exitCode}`})`,
      signal: ctx.processExit.signal,
      exitCode: ctx.processExit.exitCode
    })
  }
  if (response.stopReason === "end_turn") {
    return { _tag: "Succeeded", turnId: ctx.turnId, finalText: ctx.finalText }
  }
  if (response.stopReason === "cancelled") {
    if (ctx.spendCap !== null) {
      return SpendCapReached.make({
        message: `${ctx.spendCap.estimated ? "estimated " : ""}spend $${
          ctx.spendCap.spentUsd.toFixed(4)
        } reached the cap of $${ctx.spendCap.capUsd}`,
        capUsd: ctx.spendCap.capUsd,
        spentUsd: ctx.spendCap.spentUsd,
        estimated: ctx.spendCap.estimated
      })
    }
    return Interrupted.make({ message: ctx.interruptRequested ? "interrupted" : "cancelled by agy acp" })
  }
  if (response.stopReason === "max_tokens") {
    return ContextExhausted.make({ message: "turn stopped: max_tokens" })
  }
  return AgentFailed.make({ message: `turn stopped: ${response.stopReason}`, kind: response.stopReason })
}

/**
 * Classifies a `session/prompt` JSON-RPC error into a `TurnOutcome`.
 *
 * @since 0.12.0
 * @category outcomes
 */
export const classifyRpcError = (error: AntigravityRpcError, ctx: OutcomeContext): TurnOutcome => {
  if (ctx.stalled !== null) return stalledFailure(ctx.stalled)
  if (ctx.processExit !== null) {
    return ProcessKilled.make({
      message: `agy acp exited (${ctx.processExit.signal ?? `code ${ctx.processExit.exitCode}`})`,
      signal: ctx.processExit.signal,
      exitCode: ctx.processExit.exitCode
    })
  }
  if (error.code === P.REQUEST_CANCELLED) {
    if (ctx.spendCap !== null) {
      return SpendCapReached.make({
        message: `${ctx.spendCap.estimated ? "estimated " : ""}spend $${
          ctx.spendCap.spentUsd.toFixed(4)
        } reached the cap of $${ctx.spendCap.capUsd}`,
        capUsd: ctx.spendCap.capUsd,
        spentUsd: ctx.spendCap.spentUsd,
        estimated: ctx.spendCap.estimated
      })
    }
    return Interrupted.make({ message: ctx.interruptRequested ? "interrupted" : error.message })
  }
  const msg = error.message
  if (
    error.code === P.AUTH_REQUIRED ||
    /authentication required|unauthenticated|sign in|invalid api key|unauthorized/i.test(msg)
  ) {
    return AuthFailed.make({ message: msg })
  }
  const data = Predicate.isObject(error.data) ? error.data : null
  const dataWindow = data !== null && "window" in data ? data.window : undefined
  const dataResetsAt = data !== null && "resetsAt" in data
    ? data.resetsAt
    : data !== null && "resetAt" in data
    ? data.resetAt
    : undefined
  const dataOverage = data !== null && "overageAvailable" in data && typeof data.overageAvailable === "boolean"
    ? data.overageAvailable
    : null
  if (
    dataWindow !== undefined ||
    dataResetsAt !== undefined ||
    /quota|usage limit|resource_exhausted|weekly limit|five.?hour|5.?hour/i.test(msg)
  ) {
    const window: LimitWindowKind = dataWindow !== undefined
      ? parseLimitWindow(dataWindow)
      : /week|7.?day/i.test(msg)
      ? "weekly"
      : /5.?hour|five.?hour/i.test(msg)
      ? "five_hour"
      : "other"
    return UsageLimited.make({
      message: msg,
      window,
      resetsAt: parseDateTime(dataResetsAt) ?? extractResetFromMessage(msg),
      overageAvailable: dataOverage
    })
  }
  if (/overloaded|too many requests|429|503|rate.?limit|temporarily unavailable/i.test(msg)) {
    return Throttled.make({ message: msg, retriesLeft: 0 })
  }
  if (/context.*(length|window|limit|exceeded)|too many tokens|maximum context/i.test(msg)) {
    return ContextExhausted.make({ message: msg })
  }
  return AgentFailed.make({ message: msg, kind: String(error.code) })
}

// ---------------------------------------------------------------------------
// Account status
// ---------------------------------------------------------------------------

const clampPercent = (n: number): number => Num.clamp(n, { minimum: 0, maximum: 100 })

// Largest float64 strictly less than 100 so tiny positive remaining balances never round to 100% exhausted.
const MAX_BELOW_100 = 100 - 64 * Number.EPSILON

const usedFromRemaining = (remaining: number, scale: number): number => {
  if (remaining <= 0) return 100
  const raw = (scale - remaining) * (100 / scale)
  if (raw <= 0) return 0
  return raw >= 100 ? MAX_BELOW_100 : raw
}

const nonEmptyString = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

const usageWindows = (snapshot: P.UsageSnapshot | null): Array<LimitWindowStatus> => {
  if (snapshot === null || !Predicate.isObject(snapshot) || Arr.isArray(snapshot)) return []
  const out: Array<LimitWindowStatus> = []
  const windows = Arr.isArray(snapshot.windows) ? snapshot.windows : []
  for (const w of windows) {
    if (!Predicate.isObject(w) || Arr.isArray(w)) continue
    const usedPct = finiteNum(w.usedPercent)
    const remPct = finiteNum(w.remainingPercent)
    const used = usedPct !== null
      ? clampPercent(usedPct)
      : remPct !== null
      ? usedFromRemaining(remPct, 100)
      : null
    const modelStr = nonEmptyString(w.model) ?? nonEmptyString(w.modelGroup)
    const model = modelStr !== undefined ? Option.some(modelStr) : Option.none()
    const windowName = nonEmptyString(w.window)
    const labelName = nonEmptyString(w.label)
    const window = parseLimitWindow(windowName ?? labelName)
    out.push({
      window,
      label: labelName ?? windowName ?? "quota",
      usedPercent: used,
      resetsAt: parseDateTime(w.resetsAt),
      model
    })
  }
  const quotas = Arr.isArray(snapshot.quotas) ? snapshot.quotas : []
  for (const q of quotas) {
    if (!Predicate.isObject(q) || Arr.isArray(q)) continue
    const usedPct = finiteNum(q.usedPercent)
    const remPct = finiteNum(q.remainingPercent)
    const remFrac = finiteNum(q.remainingFraction)
    const used = usedPct !== null
      ? clampPercent(usedPct)
      : remPct !== null
      ? usedFromRemaining(remPct, 100)
      : remFrac !== null
      ? usedFromRemaining(remFrac, 1)
      : null
    const modelStr = nonEmptyString(q.model) ?? nonEmptyString(q.modelGroup) ?? nonEmptyString(q.group)
    const model = modelStr !== undefined ? Option.some(modelStr) : Option.none()
    const windowName = nonEmptyString(q.window)
    const labelName = nonEmptyString(q.label)
    const window = parseLimitWindow(windowName ?? labelName)
    out.push({
      window,
      label: labelName ?? windowName ?? modelStr ?? "quota",
      usedPercent: used,
      resetsAt: parseDateTime(q.resetsAt) ?? parseDateTime(q.resetTime),
      model
    })
  }
  return out
}

/**
 * Maps authentication check + optional `agy usage --json` snapshot to `AccountStatus`.
 *
 * @since 0.12.0
 * @category mapping
 */
export const accountStatus = (input: {
  readonly signedIn: boolean
  readonly usage: P.UsageSnapshot | null
  readonly fallbackPlan: string | null
  readonly checkedAtMs: number
}): AccountStatus => {
  if (!input.signedIn) {
    return {
      provider: "antigravity",
      usable: false,
      reason: "unauthenticated",
      windows: [],
      plan: null,
      checkedAt: DateTime.makeUnsafe(input.checkedAtMs)
    }
  }
  const windows = usageWindows(input.usage)
  const overallExhausted = Arr.some(windows, (w) => Option.isNone(w.model) && (w.usedPercent ?? 0) >= 100)
  const reason: AccountStatus["reason"] = overallExhausted ? "usage_limited" : null
  const plan = (typeof input.usage?.plan === "string" && input.usage.plan !== "" ? input.usage.plan : null) ??
    (typeof input.usage?.tier === "string" && input.usage.tier !== "" ? input.usage.tier : null) ??
    input.fallbackPlan
  return {
    provider: "antigravity",
    usable: reason === null,
    reason,
    windows,
    plan,
    checkedAt: DateTime.makeUnsafe(input.checkedAtMs)
  }
}

// ---------------------------------------------------------------------------
// Stored history (`session/load` replayed updates)
// ---------------------------------------------------------------------------

/**
 * Folds the `session/update` notifications replayed by `session/load` into
 * well-formed `AgentEvent`s grouped by `TurnStarted`. Because ACP `session/load`
 * does not record per-turn outcomes, no `TurnEnded` events are emitted.
 *
 * @since 0.12.0
 * @category mapping
 */
export const historyEvents = (notifications: ReadonlyArray<P.Incoming>, sessionId?: string): Array<AgentEvent> => {
  const out: Array<AgentEvent> = []
  let turnIndex = 0
  let currentTurnId: TurnId | null = null
  let pendingUser: { text: string; messageId: MessageId | null; raw: unknown } | null = null
  const state = makeMapState()

  const flushUser = () => {
    if (pendingUser === null || currentTurnId === null) return
    out.push({
      _tag: "UserMessage",
      turnId: currentTurnId,
      messageId: pendingUser.messageId,
      text: pendingUser.text,
      raw: pendingUser.raw
    })
    pendingUser = null
  }

  const closeTurn = () => {
    if (currentTurnId === null) return
    flushUser()
    out.push(...flushText(state, currentTurnId))
    resetTurnBuffers(state)
    currentTurnId = null
  }

  for (const msg of notifications) {
    if (!P.isSessionUpdateNotification(msg)) continue
    if (sessionId !== undefined && msg.params.sessionId !== sessionId) continue
    const update = msg.params.update
    if (P.isKnownUpdate(update) && update.sessionUpdate === "user_message_chunk") {
      const text = textOfContentBlock(update.content)
      const msgId = typeof update.messageId === "string" && update.messageId !== ""
        ? MessageId.make(update.messageId)
        : null
      if (pendingUser !== null && (msgId === null || pendingUser.messageId === msgId)) {
        pendingUser.text += text
        pendingUser.raw = msg
        continue
      }
      closeTurn()
      currentTurnId = TurnId.make(`turn-${++turnIndex}`)
      out.push({ _tag: "TurnStarted", turnId: currentTurnId, raw: msg })
      pendingUser = { text, messageId: msgId, raw: msg }
      continue
    }
    // Ignore metadata or malformed updates before flushing a pending user message so they
    // never split one user message into two turns or open an empty turn.
    if (
      !P.isKnownUpdate(update) ||
      (update.sessionUpdate !== "agent_message_chunk" &&
        update.sessionUpdate !== "tool_call" &&
        update.sessionUpdate !== "tool_call_update" &&
        update.sessionUpdate !== "compaction_update")
    ) {
      continue
    }
    const turnId = currentTurnId ?? TurnId.make(`turn-${turnIndex + 1}`)
    const mapped = mapNotification(msg, turnId, state, 0)
    const kept = Arr.filter(mapped, (e) => e._tag !== "Heartbeat" && e._tag !== "Other")
    if (kept.length === 0 && state.textBlock === null) continue
    flushUser()
    if (currentTurnId === null) {
      currentTurnId = TurnId.make(`turn-${++turnIndex}`)
      out.push({ _tag: "TurnStarted", turnId: currentTurnId, raw: msg })
    }
    for (const event of kept) out.push(event)
  }
  closeTurn()
  return out
}
