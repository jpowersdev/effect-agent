import { describe, expect, it } from "@effect/vitest"
import { DateTime, Option } from "effect"
import { AntigravityRpcError, redactForRecording } from "../src/antigravity/AntigravityAcp.ts"
import * as Events from "../src/internal/antigravity/events.ts"
import type * as P from "../src/internal/antigravity/protocol.ts"
import { TurnId } from "../src/Turn.ts"
import { isUsableFor } from "../src/UsageLimit.ts"

const sid = "sess-1"
const turnId = TurnId.make("turn-1")

const update = (u: P.SessionUpdate): P.Incoming => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: sid, update: u }
})

describe("AntigravityEvents", () => {
  it("streams TextDelta and ThinkingDelta when enabled, and flushes Text with matching key", () => {
    const state = Events.makeMapState({ text: true, thinking: true })
    const e1 = Events.mapNotification(
      update({ sessionUpdate: "agent_thought_chunk", messageId: "th-1", content: { type: "text", text: "step 1" } }),
      turnId,
      state,
      1000
    )
    expect(e1).toEqual([
      expect.objectContaining({ _tag: "ThinkingDelta", turnId, key: "th-1", text: "step 1" })
    ])

    const e2 = Events.mapNotification(
      update({ sessionUpdate: "agent_message_chunk", messageId: "msg-1", content: { type: "text", text: "hel" } }),
      turnId,
      state,
      1100
    )
    const e3 = Events.mapNotification(
      update({ sessionUpdate: "agent_message_chunk", messageId: "msg-1", content: { type: "text", text: "lo" } }),
      turnId,
      state,
      1200
    )
    expect(e2).toEqual([expect.objectContaining({ _tag: "TextDelta", turnId, key: "msg-1", text: "hel" })])
    expect(e3).toEqual([expect.objectContaining({ _tag: "TextDelta", turnId, key: "msg-1", text: "lo" })])

    const flushed = Events.flushText(state, turnId)
    expect(flushed).toEqual([expect.objectContaining({ _tag: "Text", turnId, key: "msg-1", text: "hello" })])
    expect(Events.finalTextOf(state)).toBe("hello")
  })

  it("throttles chunks into Heartbeat when streaming is off", () => {
    const state = Events.makeMapState()
    const e1 = Events.mapNotification(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } }),
      turnId,
      state,
      1000
    )
    const e2 = Events.mapNotification(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b" } }),
      turnId,
      state,
      1500
    )
    const e3 = Events.mapNotification(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "c" } }),
      turnId,
      state,
      2100
    )
    expect(e1.map((e) => e._tag)).toEqual(["Heartbeat"])
    expect(e2).toEqual([])
    expect(e3.map((e) => e._tag)).toEqual(["Heartbeat"])
    const flushed = Events.flushText(state, turnId)
    expect(flushed).toEqual([expect.objectContaining({ _tag: "Text", text: "abc" })])
  })

  it("flushes buffered text before a ToolCall and maps ToolResult from content or diff", () => {
    const state = Events.makeMapState()
    Events.mapNotification(
      update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Checking..." } }),
      turnId,
      state,
      1000
    )
    const callEvents = Events.mapNotification(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        name: "edit_file",
        title: "Edit src/a.ts",
        kind: "edit",
        status: "in_progress",
        rawInput: { Path: "src/a.ts" }
      }),
      turnId,
      state,
      2000
    )
    expect(callEvents.map((e) => e._tag)).toEqual(["Text", "ToolCall"])
    expect(callEvents[1]).toMatchObject({ _tag: "ToolCall", callId: "c1", name: "edit_file", summary: "Edit src/a.ts" })

    const resEvents = Events.mapNotification(
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "a", newText: "b" }]
      }),
      turnId,
      state,
      3000
    )
    expect(resEvents).toEqual([
      expect.objectContaining({ _tag: "ToolResult", callId: "c1", isError: false, output: "src/a.ts\nb" })
    ])
  })

  it("normalizes call_mcp_tool and eager mcp_<server>_<tool> calls to mcp__<server>__<tool>", () => {
    const state = Events.makeMapState(undefined, new Set(["perch", "my_srv", "_build"]))
    const lazy = Events.mapNotification(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "m1",
        name: "call_mcp_tool",
        title: "Open Home",
        rawInput: { ServerName: "perch", ToolName: "open_page", Arguments: { page: "home" } }
      }),
      turnId,
      state,
      1000
    )
    expect(lazy).toEqual([
      expect.objectContaining({
        _tag: "ToolCall",
        callId: "m1",
        name: "mcp__perch__open_page",
        summary: "Open Home",
        input: { page: "home" }
      })
    ])

    const eager = Events.mapNotification(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "m2",
        name: "mcp_my_srv_get_items",
        rawInput: { limit: 10 }
      }),
      turnId,
      state,
      2000
    )
    expect(eager).toEqual([
      expect.objectContaining({
        _tag: "ToolCall",
        callId: "m2",
        name: "mcp__my_srv__get_items",
        input: { limit: 10 }
      })
    ])

    // Server starting with `_` (`_build`) produces `mcp__build_run` in eager mode
    const leadingUnderscore = Events.mapNotification(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "m3",
        name: "mcp__build_run",
        rawInput: { target: "all" }
      }),
      turnId,
      state,
      3000
    )
    expect(leadingUnderscore).toEqual([
      expect.objectContaining({
        _tag: "ToolCall",
        callId: "m3",
        name: "mcp___build__run",
        input: { target: "all" }
      })
    ])
  })

  it("maps compaction_update to Compacted", () => {
    const state = Events.makeMapState()
    const events = Events.mapNotification(
      update({ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed", trigger: "auto" }),
      turnId,
      state,
      1000
    )
    expect(events).toEqual([expect.objectContaining({ _tag: "Compacted", turnId, trigger: "auto" })])
  })

  it("classifies PromptResponse stop reasons and overrides", () => {
    const baseCtx: Events.OutcomeContext = {
      turnId,
      finalText: "done",
      interruptRequested: false,
      spendCap: null,
      stalled: null,
      processExit: null
    }
    expect(Events.classifyResponse({ stopReason: "end_turn" }, baseCtx)).toEqual({
      _tag: "Succeeded",
      turnId,
      finalText: "done"
    })
    expect(Events.classifyResponse({ stopReason: "max_tokens" }, baseCtx)._tag).toBe("ContextExhausted")
    expect(Events.classifyResponse({ stopReason: "refusal" }, baseCtx)).toMatchObject({
      _tag: "AgentFailed",
      kind: "refusal"
    })
    expect(Events.classifyResponse({ stopReason: "cancelled" }, { ...baseCtx, interruptRequested: true })._tag).toBe(
      "Interrupted"
    )
    expect(
      Events.classifyResponse(
        { stopReason: "cancelled" },
        { ...baseCtx, spendCap: { capUsd: 1, spentUsd: 1.2, estimated: true } }
      )
    ).toMatchObject({ _tag: "SpendCapReached", capUsd: 1, spentUsd: 1.2, estimated: true })
    expect(
      Events.classifyResponse(
        { stopReason: "cancelled" },
        { ...baseCtx, stalled: { idleMs: 5000, inTool: true } }
      )
    ).toMatchObject({ _tag: "Stalled", idleMs: 5000, inTool: true })
  })

  it("classifies RPC errors into AuthFailed, UsageLimited, Throttled, ContextExhausted, and AgentFailed", () => {
    const baseCtx: Events.OutcomeContext = {
      turnId,
      finalText: "",
      interruptRequested: false,
      spendCap: null,
      stalled: null,
      processExit: null
    }
    expect(
      Events.classifyRpcError(
        AntigravityRpcError.make({ method: "session/prompt", code: -32000, message: "Authentication required" }),
        baseCtx
      )._tag
    ).toBe("AuthFailed")
    expect(
      Events.classifyRpcError(
        AntigravityRpcError.make({
          method: "session/prompt",
          code: -32001,
          message: "Weekly quota exceeded; resets 2026-12-20T00:00:00Z"
        }),
        baseCtx
      )
    ).toMatchObject({ _tag: "UsageLimited", window: "weekly" })
    expect(
      Events.classifyRpcError(
        AntigravityRpcError.make({ method: "session/prompt", code: -32001, message: "HTTP 503 server overloaded" }),
        baseCtx
      )._tag
    ).toBe("Throttled")
    expect(
      Events.classifyRpcError(
        AntigravityRpcError.make({
          method: "session/prompt",
          code: -32001,
          message: "maximum context length exceeded"
        }),
        baseCtx
      )._tag
    ).toBe("ContextExhausted")
    expect(
      Events.classifyRpcError(
        AntigravityRpcError.make({ method: "session/prompt", code: -32603, message: "boom" }),
        baseCtx
      )
    ).toMatchObject({ _tag: "AgentFailed", kind: "-32603" })
  })

  it("maps accountStatus with signed-out, active quotas, and exhausted windows", () => {
    const signedOut = Events.accountStatus({ signedIn: false, usage: null, fallbackPlan: null, checkedAtMs: 1000 })
    expect(signedOut).toMatchObject({
      provider: "antigravity",
      usable: false,
      reason: "unauthenticated",
      plan: null,
      windows: []
    })

    const active = Events.accountStatus({
      signedIn: true,
      usage: {
        plan: "ultra",
        quotas: [
          { window: "5h", remainingPercent: 75, resetsAt: "2026-12-13T00:00:00Z" },
          { window: "weekly", modelGroup: "gemini-4-neon", remainingFraction: 0, resetsAt: "2026-12-19T00:00:00Z" }
        ]
      },
      fallbackPlan: null,
      checkedAtMs: 1000
    })
    expect(active.usable).toBe(true)
    expect(active.plan).toBe("ultra")
    expect(active.windows).toHaveLength(2)
    expect(active.windows[0]).toMatchObject({ window: "five_hour", usedPercent: 25 })
    expect(active.windows[1]).toMatchObject({ window: "weekly", usedPercent: 100, model: Option.some("gemini-4-neon") })

    const limited = Events.accountStatus({
      signedIn: true,
      usage: { plan: "pro", windows: [{ window: "five_hour", label: "5h", usedPercent: 100 }] },
      fallbackPlan: null,
      checkedAtMs: 1000
    })
    expect(limited).toMatchObject({ usable: false, reason: "usage_limited" })

    // Malformed windows/quotas entries are skipped without throwing
    const malformed = Events.accountStatus({
      signedIn: true,
      usage: JSON.parse(
        "{\"plan\":\"pro\",\"windows\":[null,\"bad\",{\"window\":\"weekly\",\"usedPercent\":25}],\"quotas\":\"not-an-array\"}"
      ),
      fallbackPlan: null,
      checkedAtMs: 1000
    })
    expect(malformed.usable).toBe(true)
    expect(malformed.windows).toHaveLength(1)
    expect(malformed.windows[0]).toMatchObject({ window: "weekly", usedPercent: 25 })

    // Numeric Unix timestamps (both seconds and milliseconds) are parsed; out-of-range numbers yield null
    const numericResets = Events.accountStatus({
      signedIn: true,
      usage: {
        plan: "pro",
        windows: [
          { window: "five_hour", usedPercent: 10, resetsAt: 1_765_584_000 },
          { window: "weekly", usedPercent: 20, resetsAt: 1e20 }
        ],
        quotas: [{ window: "five_hour", remainingPercent: 50, resetTime: 1_765_584_000_000 }]
      },
      fallbackPlan: null,
      checkedAtMs: 1000
    })
    expect(numericResets.windows).toHaveLength(3)
    expect(numericResets.windows[0].resetsAt !== null && DateTime.toEpochMillis(numericResets.windows[0].resetsAt))
      .toBe(1_765_584_000_000)
    expect(numericResets.windows[1].resetsAt).toBeNull()
    expect(numericResets.windows[2].resetsAt !== null && DateTime.toEpochMillis(numericResets.windows[2].resetsAt))
      .toBe(1_765_584_000_000)

    // Small positive remainingFraction / remainingPercent (including below float64 epsilon) must stay < 100%
    const nearLimit = Events.accountStatus({
      signedIn: true,
      usage: {
        plan: "pro",
        windows: [{ window: "five_hour", remainingPercent: 1e-16 }],
        quotas: [
          { window: "five_hour", remainingFraction: 0.00001 },
          { window: "weekly", model: "gemini-4-neon", remainingFraction: 1e-17 }
        ]
      },
      fallbackPlan: null,
      checkedAtMs: 1000
    })
    expect(nearLimit.usable).toBe(true)
    expect(nearLimit.reason).toBeNull()
    expect(nearLimit.windows[0].usedPercent).toBeLessThan(100)
    expect(nearLimit.windows[1].usedPercent).toBeLessThan(100)
    expect(nearLimit.windows[2].usedPercent).toBeLessThan(100)
    expect(isUsableFor(nearLimit, "gemini-4-neon")).toBe(true)

    // Negative token counts are rejected rather than reducing totals
    expect(Events.toTokenUsage({ inputTokens: -10, outputTokens: -50, cachedReadTokens: -5, thoughtTokens: -2 }))
      .toEqual({
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: null
      })
    expect(Events.tokenUsageFromUpdate({ sessionUpdate: "token_usage", inputTokens: -10, outputTokens: -50 }))
      .toBeNull()
    expect(Events.tokenUsageFromUpdate({ sessionUpdate: "token_usage", usage: {} })).toBeNull()
    expect(Events.tokenUsageFromUpdate({ sessionUpdate: "token_usage", usage: { inputTokens: 0 } })).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: null
    })
  })

  it("folds session/load notifications into well-formed history turns without fabricating TurnEnded", () => {
    const events = Events.historyEvents([
      update({ sessionUpdate: "available_commands_update" }),
      update({ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "Hi " } }),
      update({ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "there" } }),
      update({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        name: "read_file",
        title: "Read a.ts",
        status: "in_progress"
      }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "contents" }),
      update({ sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Done." } })
    ])
    expect(events.map((e) => e._tag)).toEqual(["TurnStarted", "UserMessage", "ToolCall", "ToolResult", "Text"])
    expect(events[1]).toMatchObject({ _tag: "UserMessage", text: "Hi there" })
    expect(events[4]).toMatchObject({ _tag: "Text", text: "Done." })

    // A user-only history must not fabricate a successful TurnEnded
    const userOnly = Events.historyEvents([
      update({ sessionUpdate: "user_message_chunk", messageId: "u2", content: { type: "text", text: "still running" } })
    ])
    expect(userOnly.map((e) => e._tag)).toEqual(["TurnStarted", "UserMessage"])
    expect(userOnly[1]).toMatchObject({ _tag: "UserMessage", text: "still running" })

    // An assistant-only history must not fabricate an empty UserMessage
    const assistantOnly = Events.historyEvents([
      update({ sessionUpdate: "agent_message_chunk", messageId: "a2", content: { type: "text", text: "hi" } })
    ])
    expect(assistantOnly.map((e) => e._tag)).toEqual(["TurnStarted", "Text"])
    expect(assistantOnly[1]).toMatchObject({ _tag: "Text", text: "hi" })
  })

  it("maps malformed tool_call and tool_call_update without a valid toolCallId to Other", () => {
    const state = Events.makeMapState()
    const missingId = update({ sessionUpdate: "tool_call", name: "read_file", title: "Read", status: "in_progress" })
    const emptyId = update({ sessionUpdate: "tool_call_update", toolCallId: "", status: "completed", rawOutput: "ok" })
    const numericId = update({ sessionUpdate: "tool_call", toolCallId: 42, name: "read_file" })

    expect(Events.mapNotification(missingId, turnId, state, 1000)).toEqual([{ _tag: "Other", raw: missingId }])
    expect(Events.mapNotification(emptyId, turnId, state, 1000)).toEqual([{ _tag: "Other", raw: emptyId }])
    expect(Events.mapNotification(numericId, turnId, state, 1000)).toEqual([{ _tag: "Other", raw: numericId }])
    expect(Events.historyEvents([missingId, emptyId, numericId])).toEqual([])
  })

  it("preserves a pending user message across ignored metadata and contentless assistant chunks in historyEvents", () => {
    const events = Events.historyEvents([
      update({ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "hel" } }),
      update({ sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 10, outputTokens: 0 } }),
      update({ sessionUpdate: "compaction_update", status: "in_progress" }),
      update({ sessionUpdate: "agent_message_chunk" }),
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }),
      update({ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "lo" } }),
      update({ sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "hi" } })
    ])
    expect(events.map((e) => e._tag)).toEqual(["TurnStarted", "UserMessage", "Text"])
    expect(events[1]).toMatchObject({ _tag: "UserMessage", messageId: "u1", text: "hello" })
    expect(events[2]).toMatchObject({ _tag: "Text", text: "hi" })
  })

  it("normalizes ToolCall.summary to one clean line", () => {
    const info = Events.toolCallOf({
      toolCallId: "c-multi",
      title: "\u001b[36mRun tests\u001b[0m\nwith extra details",
      rawInput: { command: "pnpm test" }
    })
    expect(info.summary).toBe("Run tests")
  })

  it("redactForRecording masks ACP mcpServers headers and env values without mutating input", () => {
    const original: P.Message = {
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {
        cwd: "/w",
        mcpServers: [
          {
            type: "http",
            name: "remote",
            url: "https://example.com",
            headers: [{ name: "Authorization", value: "Bearer topsecret" }]
          },
          { name: "local", command: "node", args: [], env: [{ name: "TOKEN", value: "secret-env" }] }
        ]
      }
    }
    const redacted = redactForRecording(original)
    expect(JSON.stringify(redacted)).not.toContain("Bearer topsecret")
    expect(JSON.stringify(redacted)).not.toContain("secret-env")
    expect(JSON.stringify(redacted)).toContain("[REDACTED]")
    expect(JSON.stringify(original)).toContain("Bearer topsecret")
    expect(JSON.stringify(original)).toContain("secret-env")
  })
})
