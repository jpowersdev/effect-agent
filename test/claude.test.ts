import type {
  HookCallback,
  HookInput,
  SDKRateLimitInfo,
  SDKResultMessage,
  SessionMessage
} from "@anthropic-ai/claude-agent-sdk"
import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import {
  Cause,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  Stream
} from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as ClaudeAgent from "../src/claude/ClaudeAgent.ts"
import * as ClaudeSdk from "../src/claude/ClaudeSdk.ts"
import { ClaudeReplay } from "../src/claude/index.ts"
import { HostProtocol } from "../src/host/index.ts"
import {
  AccountStatus,
  Agent,
  AgentEvent,
  Launcher,
  refuseTool,
  SessionId,
  type ToolHookInput,
  TurnId
} from "../src/index.ts"
import { standIn } from "./support/fixture.ts"
import { tmpRoot } from "./support/node.ts"

const sessionId = SessionId.make("11111111-1111-4111-8111-111111111111")
const turnId = TurnId.make("t1")

/** Frames and SDK messages with only the fields the code under test reads. */
const frameOf = standIn<ClaudeSdk.Frame>("type")
const resultMessage = standIn<SDKResultMessage>("type", "subtype")
const rateLimitInfo = standIn<SDKRateLimitInfo>("status")
const hookInput = standIn<HookInput>("hook_event_name")
const usageResponse = standIn<NonNullable<ClaudeSdk.StatusSnapshot["usage"]>>("rate_limits")

const result = (fields: Record<string, unknown> = {}): SDKResultMessage =>
  resultMessage({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    errors: [],
    total_cost_usd: 0.01,
    usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 7 },
    uuid: "r1",
    session_id: sessionId,
    ...fields
  })

const outcomeInput = (fields: Partial<ClaudeAgent.OutcomeInput> = {}): ClaudeAgent.OutcomeInput => ({
  turnId,
  result: result(),
  assistantError: null,
  rateLimit: null,
  interruptRequested: false,
  processError: null,
  capUsd: null,
  ...fields
})

describe("ClaudeAgent.buildEnv", () => {
  const host = {
    PATH: "/bin",
    HOME: "/home/u",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
    CLAUDE_CODE_SESSION_ID: "parent",
    CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/sock",
    CLAUDE_CODE_MESSAGING_TOKEN: "secret",
    CLAUDE_PID: "42",
    AI_AGENT: "claude-code_2-1-301_agent",
    CODEX_THREAD_ID: "parent-thread",
    CODEX_SESSION_ID: "parent-session",
    CLAUDE_CODE_OAUTH_TOKEN: "keep-me",
    ENABLE_CLAUDEAI_MCP_SERVERS: "true"
  }

  it("removes nesting markers but keeps real configuration", () => {
    const env = ClaudeAgent.buildEnv(host)
    // A parent Codex session's markers too.
    for (
      const k of [
        "CLAUDECODE",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_SESSION_ID",
        "CLAUDE_CODE_MESSAGING_SOCKET",
        "CLAUDE_CODE_MESSAGING_TOKEN",
        "CLAUDE_PID",
        "AI_AGENT",
        "CODEX_THREAD_ID",
        "CODEX_SESSION_ID"
      ]
    ) {
      expect(env).not.toHaveProperty(k)
    }
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/home/u", CLAUDE_CODE_OAUTH_TOKEN: "keep-me" })
  })

  it("applies overrides, undefined unsets, and always disables claude.ai MCP", () => {
    const env = ClaudeAgent.buildEnv(host, { HOME: undefined, FOO: "bar", ENABLE_CLAUDEAI_MCP_SERVERS: "true" })
    expect(env).not.toHaveProperty("HOME")
    expect(env.FOO).toBe("bar")
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false")
  })
})

describe("ClaudeAgent.buildOptions", () => {
  it("maps SessionOptions with permissions off and MCP isolated", () => {
    const options = ClaudeAgent.buildOptions(
      {
        cwd: "/tmp/x",
        model: "claude-haiku-5-5",
        effort: "minimal",
        appendSystemPrompt: "Be brief.",
        disable: { askUser: true, subagents: true, tools: ["WebSearch"] },
        spendCapUsd: 0.5,
        env: { FOO: "1" }
      },
      {},
      sessionId,
      { PATH: "/bin", CLAUDECODE: "1" }
    )
    expect(options).toMatchObject({
      cwd: "/tmp/x",
      sessionId,
      model: "claude-haiku-5-5",
      effort: "low",
      systemPrompt: { type: "preset", preset: "claude_code", append: "Be brief." },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      strictMcpConfig: true,
      mcpServers: {},
      settings: { disableClaudeAiConnectors: true },
      maxBudgetUsd: 0.5,
      env: { PATH: "/bin", FOO: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" }
    })
    expect(options.disallowedTools).toEqual(["AskUserQuestion", "Agent", "Task", "Workflow", "WebSearch"])
    expect(options).not.toHaveProperty("resume")
    expect(options).not.toHaveProperty("settingSources")
    expect(options).not.toHaveProperty("pathToClaudeCodeExecutable")
    expect(options.env).not.toHaveProperty("CLAUDECODE")
  })

  it("resumes instead of preassigning, and passes layer options through", () => {
    const options = ClaudeAgent.buildOptions(
      { cwd: "/tmp/x", resume: sessionId },
      { settingSources: [], pathToClaudeCodeExecutable: "/opt/claude", model: "m" },
      SessionId.make("other"),
      {}
    )
    expect(options).toMatchObject({
      resume: sessionId,
      settingSources: [],
      pathToClaudeCodeExecutable: "/opt/claude",
      model: "m"
    })
    expect(options).not.toHaveProperty("sessionId")
    expect(options).not.toHaveProperty("disallowedTools")
    expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code" })
  })

  it("a fork resumes under the new id, and leaves the resumed session's id to the SDK's copy", () => {
    const fork = SessionId.make("fork")
    const options = ClaudeAgent.buildOptions({ cwd: "/tmp/x", resume: sessionId, fork: true }, {}, fork, {})
    expect(options).toMatchObject({ resume: sessionId, forkSession: true, sessionId: fork })
    // `fork: false` is a plain resume, and without `resume` there is nothing to fork.
    expect(ClaudeAgent.buildOptions({ cwd: "/tmp/x", resume: sessionId, fork: false }, {}, fork, {})).not
      .toHaveProperty("forkSession")
    expect(ClaudeAgent.buildOptions({ cwd: "/tmp/x", fork: true }, {}, fork, {})).not.toHaveProperty("forkSession")
  })

  it("outputSchema is the session's outputFormat", () => {
    const outputSchema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false
    }
    expect(ClaudeAgent.buildOptions({ cwd: "/x", outputSchema }, {}, sessionId, {}).outputFormat).toEqual({
      type: "json_schema",
      schema: outputSchema
    })
    expect(ClaudeAgent.buildOptions({ cwd: "/x" }, {}, sessionId, {})).not.toHaveProperty("outputFormat")
  })

  it("asks for partial messages only when the session streams", () => {
    expect(ClaudeAgent.buildOptions({ cwd: "/x", stream: { text: true } }, {}, sessionId, {})).toMatchObject({
      includePartialMessages: true
    })
    expect(ClaudeAgent.buildOptions({ cwd: "/x", stream: { thinking: true } }, {}, sessionId, {})).toMatchObject({
      includePartialMessages: true
    })
    expect(ClaudeAgent.buildOptions({ cwd: "/x", stream: { text: false } }, {}, sessionId, {})).not.toHaveProperty(
      "includePartialMessages"
    )
    expect(ClaudeAgent.buildOptions({ cwd: "/x", stream: {} }, {}, sessionId, {})).not.toHaveProperty(
      "includePartialMessages"
    )
    expect(ClaudeAgent.buildOptions({ cwd: "/x" }, {}, sessionId, {})).not.toHaveProperty("includePartialMessages")
  })

  it("dontAsk replaces bypassed permissions, with the layer's allowedTools", () => {
    const options = ClaudeAgent.buildOptions(
      { cwd: "/x" },
      { permissionMode: "dontAsk", allowedTools: ["Read", "Bash(git log:*)"] },
      sessionId,
      {}
    )
    expect(options).toMatchObject({ permissionMode: "dontAsk", allowedTools: ["Read", "Bash(git log:*)"] })
    expect(options).not.toHaveProperty("allowDangerouslySkipPermissions")
  })

  it("backgroundTasks: false disables background tasks, over any env", () => {
    const off = ClaudeAgent.buildOptions(
      { cwd: "/x", env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: undefined } },
      { backgroundTasks: false },
      sessionId,
      {}
    )
    expect(off.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1")
    const on = ClaudeAgent.buildOptions({ cwd: "/x" }, { backgroundTasks: true }, sessionId, {})
    expect(on.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS")
  })

  it("settings passes no permission mode, so the settings files decide", () => {
    const options = ClaudeAgent.buildOptions(
      { cwd: "/x" },
      { permissionMode: "settings", allowedTools: ["Read"] },
      sessionId,
      {}
    )
    expect(options).not.toHaveProperty("permissionMode")
    expect(options).not.toHaveProperty("allowDangerouslySkipPermissions")
    expect(options.allowedTools).toEqual(["Read"])
  })

  it("passes mcpServers as the SDK's, isolated without mcp and beside the machine's with it", () => {
    const mcpServers = {
      task: { type: "http" as const, url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" } }
    }
    expect(ClaudeAgent.buildOptions({ cwd: "/x", mcpServers }, {}, sessionId, {})).toMatchObject({
      strictMcpConfig: true,
      mcpServers
    })
    const withMcp = ClaudeAgent.buildOptions({ cwd: "/x", mcpServers, mcp: { allow: [] } }, {}, sessionId, {})
    expect(withMcp.mcpServers).toEqual(mcpServers)
    expect(withMcp).not.toHaveProperty("strictMcpConfig")
  })

  it("lists Workflow among the SDK's builtin tools", async () => {
    const { BUILTIN_TOOL_NAMES } = await import("@anthropic-ai/claude-agent-sdk")
    expect(BUILTIN_TOOL_NAMES).toContain("Workflow")
    expect(BUILTIN_TOOL_NAMES).toContain("Agent")
  })
})

describe("transcript location", () => {
  it("encodes the cwd like Claude Code", () => {
    expect(ClaudeSdk.encodeProjectDir("/home/u/github.com/a_b/.local")).toBe("-home-u-github-com-a-b--local")
    const long = "/" + "x".repeat(250)
    const encoded = ClaudeSdk.encodeProjectDir(long)
    expect(encoded.startsWith("-" + "x".repeat(199) + "-")).toBe(true)
    expect(encoded.length).toBeGreaterThan(201)
  })

  it.effect("joins config dir, project dir and session id", () =>
    Effect.gen(function*() {
      const transcriptPath = yield* ClaudeSdk.transcriptPath("/nonexistent/a.b", "s1", "/cfg")
      expect(transcriptPath).toBe("/cfg/projects/-nonexistent-a-b/s1.jsonl")
      const location = yield* ClaudeAgent.location(
        { cwd: "/nonexistent/p", env: { CLAUDE_CONFIG_DIR: "/c2" } },
        sessionId
      )
      expect(location).toBe(
        `/c2/projects/-nonexistent-p/${sessionId}.jsonl`
      )
    }).pipe(Effect.provide(NodeServices.layer)))
})

describe("frame mapping", () => {
  it("summarizes tool calls in one line", () => {
    expect(ClaudeAgent.toolSummary("Bash", { command: "ls -la\necho hi" })).toBe("ls -la")
    expect(ClaudeAgent.toolSummary("Edit", { file_path: "/a/b.ts" })).toBe("/a/b.ts")
    expect(ClaudeAgent.toolSummary("Grep", { pattern: "foo.*" })).toBe("foo.*")
    expect(ClaudeAgent.toolSummary("Glob", { pattern: "**/*.ts" })).toBe("**/*.ts")
    expect(ClaudeAgent.toolSummary("WebFetch", { url: "https://x.dev" })).toBe("https://x.dev")
    expect(ClaudeAgent.toolSummary("Agent", { description: "Find bugs" })).toBe("Find bugs")
    expect(ClaudeAgent.toolSummary("TodoWrite", { todos: [] })).toBe("TodoWrite")
  })

  it("flattens tool_result content", () => {
    expect(ClaudeAgent.flattenToolContent("plain")).toBe("plain")
    expect(
      ClaudeAgent.flattenToolContent([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])
    ).toBe(
      "a\n[image]\nb"
    )
  })

  it("maps assistant and user frames to Text, ToolCall and ToolResult", () => {
    const assistant = frameOf({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "…" },
          { type: "text", text: "hi" },
          { type: "tool_use", id: "c1", name: "Bash", input: { command: "echo 1" } }
        ]
      },
      parent_tool_use_id: null
    })
    expect(ClaudeAgent.frameEvents(assistant, turnId).map((e) => e._tag)).toEqual(["Text", "ToolCall"])
    const user = frameOf({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "1\n", is_error: false }] },
      parent_tool_use_id: null
    })
    expect(ClaudeAgent.frameEvents(user, turnId)).toMatchObject([
      { _tag: "ToolResult", callId: "c1", isError: false, output: "1\n", turnId }
    ])
  })

  it("maps api_retry, compact_boundary and unknown frames", () => {
    const retry = {
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status: 529,
      error: "overloaded"
    }
    expect(ClaudeAgent.frameEvents(frameOf(retry), turnId)).toMatchObject([
      { _tag: "Retrying", attempt: 2, maxAttempts: 10, delayMs: 500, message: "overloaded (529)" }
    ])
    const compact = {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 1 }
    }
    expect(ClaudeAgent.frameEvents(frameOf(compact), turnId)).toMatchObject([{ _tag: "Compacted", trigger: "auto" }])
    expect(ClaudeAgent.frameEvents(frameOf({ type: "mystery" }), null)).toMatchObject([{ _tag: "Other" }])
  })

  it("normalizes rate-limit windows (fraction to percent, seconds to millis)", () => {
    const info = rateLimitInfo({
      status: "allowed",
      resetsAt: 1793319600,
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.33, resetsAt: 1793319600, status: "allowed" },
        seven_day: { utilization: 0.19, resetsAt: 1793844000, status: "allowed" },
        seven_day_opus: { utilization: 0.5 }
      }
    })
    const windows = ClaudeAgent.limitWindows(info)
    expect(windows.map((w) => [w.window, w.label, w.usedPercent])).toEqual([
      ["five_hour", "five_hour", 33],
      ["weekly", "seven_day", 19],
      ["other", "seven_day_opus", 50]
    ])
    expect(DateTime.toEpochMillis(windows[0].resetsAt!)).toBe(1793319600_000)
    expect(ClaudeAgent.limitWindows({ status: "allowed", rateLimitType: "seven_day", resetsAt: 10 })).toMatchObject([
      { window: "weekly", label: "seven_day", usedPercent: null }
    ])
  })

  it("decodes lifecycle frames defensively", () => {
    expect(ClaudeSdk.decodeLifecycle({ type: "command_lifecycle", command_uuid: "u", state: "started" })).toBeDefined()
    expect(ClaudeSdk.decodeLifecycle({ type: "command_lifecycle", command_uuid: "u", state: "weird" })).toBeUndefined()
    expect(ClaudeSdk.decodeLifecycle({ type: "command_lifecycle", state: "started" })).toBeUndefined()
    expect(ClaudeSdk.decodeLifecycle(null)).toBeUndefined()
  })
})

describe("ClaudeAgent.classifyOutcome", () => {
  it("success", () => {
    expect(ClaudeAgent.classifyOutcome(outcomeInput())).toEqual({ _tag: "Succeeded", turnId, finalText: "done" })
  })

  it("spend cap", () => {
    const o = ClaudeAgent.classifyOutcome(
      outcomeInput({
        capUsd: 0.0001,
        result: result({
          subtype: "error_max_budget_usd",
          errors: ["Reached maximum budget ($0.0001)"],
          total_cost_usd: 0.00012,
          terminal_reason: "budget_exhausted"
        })
      })
    )
    expect(o).toMatchObject({ _tag: "SpendCapReached", capUsd: 0.0001, spentUsd: 0.00012, estimated: false })
  })

  it("usage limit from the assistant error and rate-limit info", () => {
    const o = ClaudeAgent.classifyOutcome(
      outcomeInput({
        result: result({ is_error: true, result: "You've hit your session limit" }),
        assistantError: "rate_limit",
        rateLimit: {
          status: "rejected",
          resetsAt: 1792993200,
          rateLimitType: "five_hour",
          overageStatus: "rejected",
          overageDisabledReason: "out_of_credits"
        }
      })
    )
    expect(o._tag).toBe("UsageLimited")
    if (o._tag !== "UsageLimited") return
    expect(o.window).toBe("five_hour")
    expect(DateTime.toEpochMillis(o.resetsAt!)).toBe(1792993200_000)
    expect(o.overageAvailable).toBe(false)
    expect(o.message).toBe("You've hit your session limit")
  })

  it("weekly usage limit from a rejected rate_limit_event, overage unknown", () => {
    const o = ClaudeAgent.classifyOutcome(
      outcomeInput({
        result: result({ is_error: true }),
        rateLimit: { status: "rejected", rateLimitType: "seven_day" }
      })
    )
    expect(o).toMatchObject({ _tag: "UsageLimited", window: "weekly", resetsAt: null, overageAvailable: null })
  })

  it("auth, context, throttling and other failures", () => {
    const failed = result({ subtype: "error_during_execution", is_error: true, errors: ["boom"] })
    expect(
      ClaudeAgent.classifyOutcome(
        outcomeInput({ result: result({ is_error: true }), assistantError: "authentication_failed" })
      )._tag
    ).toBe("AuthFailed")
    expect(
      ClaudeAgent.classifyOutcome(outcomeInput({ result: result({ ...failed, terminal_reason: "prompt_too_long" }) }))
        ._tag
    ).toBe("ContextExhausted")
    expect(
      ClaudeAgent.classifyOutcome(outcomeInput({ result: result({ is_error: true }), assistantError: "overloaded" }))
    ).toMatchObject({ _tag: "Throttled", retriesLeft: 0 })
    expect(
      ClaudeAgent.classifyOutcome(outcomeInput({ result: result({ is_error: true }), assistantError: "rate_limit" }))
        ._tag
    ).toBe("Throttled")
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: result({ ...failed, terminal_reason: "max_turns" }) })))
      .toMatchObject({ _tag: "AgentFailed", kind: "max_turns", message: "boom" })
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: failed }))).toMatchObject({
      _tag: "AgentFailed",
      kind: "error_during_execution"
    })
  })

  it("a session with outputSchema: the result's structured_output, or StructuredOutputFailed", () => {
    const answered = result({ result: "{\"ok\":true}", structured_output: { ok: true } })
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: answered, structured: true }))).toEqual({
      _tag: "Succeeded",
      turnId,
      finalText: "{\"ok\":true}",
      structured: { ok: true }
    })
    // Any JSON value is an answer, null too.
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: result({ structured_output: null }), structured: true })))
      .toMatchObject({ _tag: "Succeeded", structured: null })
    // The model said something else and Claude Code let the turn end.
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ structured: true }))._tag).toBe("StructuredOutputFailed")
    // Claude Code gave up asking.
    const gaveUp = result({
      subtype: "error_max_structured_output_retries",
      is_error: true,
      errors: ["no valid output"],
      terminal_reason: "structured_output_retry_exhausted"
    })
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: gaveUp, structured: true }))).toMatchObject({
      _tag: "StructuredOutputFailed",
      message: expect.stringContaining("no valid output")
    })
    // Still the turn's own story when it was interrupted or ran out of budget.
    expect(
      ClaudeAgent.classifyOutcome(outcomeInput({ result: gaveUp, structured: true, interruptRequested: true }))._tag
    ).toBe("Interrupted")
    // A session without one never reports structured, whatever the result carries.
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: answered }))).toEqual({
      _tag: "Succeeded",
      turnId,
      finalText: "{\"ok\":true}"
    })
  })

  it("interrupt is classified by our request, not the error text", () => {
    const aborted = result({
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
      errors: ["[ede_diagnostic] …"]
    })
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: aborted, interruptRequested: true }))._tag).toBe(
      "Interrupted"
    )
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ result: aborted }))).toMatchObject({
      _tag: "AgentFailed",
      kind: "aborted_streaming"
    })
    // Interrupt arrived after the turn finished: still a success.
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ interruptRequested: true }))._tag).toBe("Succeeded")
  })

  it("process death", () => {
    expect(
      ClaudeAgent.classifyOutcome(
        outcomeInput({
          result: null,
          processError: {
            message: "Claude Code process terminated by signal SIGKILL",
            signal: "SIGKILL",
            exitCode: null
          }
        })
      )
    ).toMatchObject({ _tag: "ProcessKilled", signal: "SIGKILL", exitCode: null })
  })

  it("per-turn usage includes cache tokens in input", () => {
    expect(ClaudeAgent.turnUsage(result())).toEqual({
      inputTokens: 113,
      cachedInputTokens: 100,
      outputTokens: 7,
      reasoningTokens: null
    })
  })

  it("recognizes the CLI's missing-session text", () => {
    expect(ClaudeAgent.sessionNotFound(`No conversation found with session ID: ${sessionId}`, sessionId)?._tag).toBe(
      "SessionNotFound"
    )
    expect(ClaudeAgent.sessionNotFound("something else", sessionId)).toBeUndefined()
  })
})

const lifecycle = (command_uuid: string, state: string) => frameOf({ type: "command_lifecycle", command_uuid, state })
const tagsOf = (events: ReadonlyArray<AgentEvent>) => events.filter((e) => e._tag !== "Other").map((e) => e._tag)

/** The deltas among `events`: tag, key, text and turn. */
const deltas = (events: ReadonlyArray<AgentEvent>) =>
  events.flatMap((
    e
  ) => (e._tag === "TextDelta" || e._tag === "ThinkingDelta" ? [[e._tag, e.key, e.text, e.turnId]] : []))

// The CLI sends a message one block to a frame, and each frame's content starts at 0.
const whole = (id: string, block: unknown, parent: string | null = null) =>
  frameOf({ type: "assistant", message: { id, content: [block] }, parent_tool_use_id: parent })

const texts = (events: ReadonlyArray<AgentEvent>) => events.flatMap((e) => (e._tag === "Text" ? [[e.key, e.text]] : []))

describe("ClaudeAgent.step", () => {
  const ctx = (nowMs = 0): ClaudeAgent.StepContext => ({ sessionId, resumed: false, capUsd: null, nowMs })
  const init = frameOf({
    type: "system",
    subtype: "init",
    claude_code_version: "2.1.312",
    model: "m",
    session_id: sessionId
  })
  const run = (frames: ReadonlyArray<ClaudeSdk.Frame>, nowMs: (i: number) => number = () => 0) => {
    let state = ClaudeAgent.initialState
    const events: Array<AgentEvent> = []
    frames.forEach((frame, i) => {
      const s = ClaudeAgent.step(ctx(nowMs(i)), state, frame)
      state = s.state
      events.push(...s.events)
    })
    const dropped = events.flatMap((e) => (e._tag === "MessageDropped" ? [`${e.messageId}:${e.reason}`] : []))
    return { state, events, dropped }
  }

  it("starts a turn on lifecycle started, lands a mid-turn message, ends at result", () => {
    const { events, state } = run([
      lifecycle("u1", "queued"),
      lifecycle("u1", "started"),
      init,
      lifecycle("u2", "queued"),
      lifecycle("u2", "started"),
      result({ user_message_uuids: ["u1", "u2"] }),
      lifecycle("u1", "completed"),
      lifecycle("u3", "started"),
      init
    ])
    expect(tagsOf(events)).toEqual([
      "SessionStarted",
      "TurnStarted",
      "MessageLanded",
      "MessageLanded",
      "TurnEnded",
      "TurnStarted",
      "MessageLanded"
    ])
    expect(events.filter((e) => e._tag === "TurnStarted").map((e) => e._tag === "TurnStarted" && e.turnId)).toEqual([
      "u1",
      "u3"
    ])
    expect(events.find((e) => e._tag === "MessageLanded" && e.messageId === "u2")).toMatchObject({ turnId: "u1" })
    expect(events.find((e) => e._tag === "TurnEnded")).toMatchObject({
      turnId: "u1",
      outcome: { _tag: "Succeeded" },
      cost: { usd: 0.01, source: "reported" },
      usage: { inputTokens: 113 }
    })
    expect(state.turn?.turnId).toBe("u3")
  })

  it("holds events until the first init, so SessionStarted comes first", () => {
    const { events } = run([lifecycle("u1", "queued"), lifecycle("u1", "started"), init])
    expect(events.map((e) => e._tag)).toEqual(["SessionStarted", "Other", "TurnStarted", "MessageLanded"])
  })

  it("reports dropped messages", () => {
    expect(run([init, lifecycle("u1", "cancelled"), lifecycle("u2", "refused")]).dropped).toEqual([
      "u1:cancelled",
      "u2:refused"
    ])
  })

  it("doesn't report an interrupted turn's own message as dropped", () => {
    // After an interrupt the CLI marks the turn's (already landed) message `cancelled`.
    const { events, dropped } = run([
      init,
      lifecycle("u1", "started"),
      result({ subtype: "error_during_execution", terminal_reason: "aborted_tools", user_message_uuids: ["u1"] }),
      lifecycle("u1", "cancelled"),
      lifecycle("u2", "cancelled")
    ])
    expect(dropped).toEqual(["u2:cancelled"])
    expect(events.filter((e) => e._tag === "MessageDropped")).toMatchObject([{ messageId: "u2", reason: "cancelled" }])
  })

  const partial = (event: unknown, parent: string | null = null) =>
    frameOf({ type: "stream_event", event, parent_tool_use_id: parent, uuid: "u-stream" })
  const start = (id: string, parent: string | null = null) =>
    partial({ type: "message_start", message: { id } }, parent)
  const delta = (index: number, d: unknown, parent: string | null = null) =>
    partial({ type: "content_block_delta", index, delta: d }, parent)
  const text = (index: number, t: string, parent: string | null = null) =>
    delta(index, { type: "text_delta", text: t }, parent)
  const thinking = (index: number, t: string) => delta(index, { type: "thinking_delta", thinking: t })
  const streaming = (
    stream: ClaudeAgent.StepContext["stream"],
    frames: ReadonlyArray<ClaudeSdk.Frame>,
    nowMs: (i: number) => number = (i) => i * 5000
  ) => {
    let state = ClaudeAgent.initialState
    const events: Array<AgentEvent> = []
    frames.forEach((frame, i) => {
      const s = ClaudeAgent.step({ ...ctx(nowMs(i)), stream }, state, frame)
      state = s.state
      events.push(...s.events)
    })
    return events
  }

  const startBlock = (index: number, content_block: unknown) =>
    partial({ type: "content_block_start", index, content_block })

  describe("stream_event frames", () => {
    const frames = [
      init,
      lifecycle("u1", "started"),
      start("msg_1"),
      thinking(0, "Hm. "),
      thinking(0, "Yes."),
      text(1, "Hel"),
      text(1, "lo"),
      start("msg_2"),
      text(0, "!")
    ]

    it("a Text has the key of the deltas that wrote it, with or without streaming", () => {
      const told = [
        init,
        lifecycle("u1", "started"),
        start("msg_1"),
        thinking(0, "Hm."),
        whole("msg_1", { type: "thinking", thinking: "Hm." }),
        text(1, "Hello"),
        start("msg_s", "tool_1"),
        text(0, "sub", "tool_1"),
        whole("msg_s", { type: "text", text: "sub" }, "tool_1"),
        whole("msg_1", { type: "text", text: "Hello" }),
        start("msg_2"),
        text(0, "!"),
        whole("msg_2", { type: "text", text: "!" })
      ]
      const keys = [
        ["msg_s:0", "sub"],
        ["msg_1:1", "Hello"],
        ["msg_2:0", "!"]
      ]
      const streamed = streaming({ text: true }, told)
      expect(texts(streamed)).toEqual(keys)
      expect(deltas(streamed).map(([, key, piece]) => [key, piece])).toEqual([
        ["msg_1:1", "Hello"],
        ["msg_s:0", "sub"],
        ["msg_2:0", "!"]
      ])
      expect(texts(streaming(undefined, told))).toEqual(keys)
    })

    it("text and thinking deltas, keyed by the API message and the block's place in it", () => {
      expect(deltas(streaming({ text: true, thinking: true }, frames))).toEqual([
        ["ThinkingDelta", "msg_1:0", "Hm. ", "u1"],
        ["ThinkingDelta", "msg_1:0", "Yes.", "u1"],
        ["TextDelta", "msg_1:1", "Hel", "u1"],
        ["TextDelta", "msg_1:1", "lo", "u1"],
        ["TextDelta", "msg_2:0", "!", "u1"]
      ])
    })

    it("each kind is its own switch, and what isn't asked for is a heartbeat", () => {
      expect(deltas(streaming({ text: true }, frames)).map(([tag]) => tag)).toEqual([
        "TextDelta",
        "TextDelta",
        "TextDelta"
      ])
      expect(deltas(streaming({ thinking: true }, frames)).map(([tag]) => tag)).toEqual([
        "ThinkingDelta",
        "ThinkingDelta"
      ])
      const none = streaming(undefined, frames)
      expect(deltas(none)).toEqual([])
      // Five seconds apart, so none is throttled away: a model that streams is not idle.
      expect(none.filter((e) => e._tag === "Heartbeat")).toHaveLength(7)
      expect(none.some((e) => e._tag === "Other")).toBe(false)
    })

    it("deltas are never throttled, and the frames between them are heartbeats at most once a second", () => {
      const events = streaming({ text: true }, [
        init,
        lifecycle("u1", "started"),
        start("msg_1"),
        text(0, "a"),
        text(0, "b"),
        partial({ type: "content_block_stop", index: 0 }),
        partial({ type: "message_stop" })
      ], () => 0)
      expect(tagsOf(events)).toEqual([
        "SessionStarted",
        "TurnStarted",
        "MessageLanded",
        "Heartbeat",
        "TextDelta",
        "TextDelta"
      ])
    })

    it("a subagent's stream has its own message, and other deltas (a tool's input) are not text", () => {
      const events = streaming({ text: true }, [
        init,
        lifecycle("u1", "started"),
        start("msg_1"),
        start("msg_sub", "toolu_1"),
        text(0, "main"),
        text(0, "sub", "toolu_1"),
        delta(1, { type: "input_json_delta", partial_json: "{" })
      ])
      expect(deltas(events).map(([, key, t]) => [key, t])).toEqual([
        ["msg_1:0", "main"],
        ["msg_sub:0", "sub"]
      ])
    })

    it("a block that starts with some of its text reports that first", () => {
      const events = streaming({ text: true, thinking: true }, [
        init,
        lifecycle("u1", "started"),
        start("msg_1"),
        startBlock(0, { type: "thinking", thinking: "So", signature: "" }),
        thinking(0, "..."),
        startBlock(1, { type: "text", text: "" }),
        text(1, "Hi"),
        startBlock(2, { type: "text", text: "A" }),
        startBlock(3, { type: "tool_use", id: "toolu_1", name: "Bash", input: {} })
      ])
      expect(deltas(events).map(([tag, key, t]) => [tag, key, t])).toEqual([
        ["ThinkingDelta", "msg_1:0", "So"],
        ["ThinkingDelta", "msg_1:0", "..."],
        ["TextDelta", "msg_1:1", "Hi"],
        ["TextDelta", "msg_1:2", "A"]
      ])
    })

    it("a delta with no message_start before it is keyed by its own frame", () => {
      expect(deltas(streaming({ text: true }, [init, lifecycle("u1", "started"), text(0, "x")]))).toEqual([[
        "TextDelta",
        "u-stream:0",
        "x",
        "u1"
      ]])
    })
  })

  it("throttles heartbeats to one per second", () => {
    const hb = frameOf({ type: "system", subtype: "thinking_tokens", estimated_tokens: 1, estimated_tokens_delta: 1 })
    const times = [0, 0, 0, 500, 1000, 1500, 2100]
    const { events } = run([init, init, ...times.slice(2).map(() => hb)], (i) => times[i])
    expect(events.filter((e) => e._tag === "Heartbeat")).toHaveLength(3)
  })

  it("marks interrupts on the running turn", () => {
    const { state } = run([init, lifecycle("u1", "started")])
    const marked = ClaudeAgent.markInterrupt(state)
    const ended = ClaudeAgent.step(
      ctx(),
      marked,
      result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" })
    )
    expect(ended.events).toMatchObject([{ _tag: "TurnEnded", outcome: { _tag: "Interrupted" } }])
  })

  it("ends a running turn ProcessKilled when the process exits", () => {
    const { state } = run([init, lifecycle("u1", "started")])
    const exit = ClaudeAgent.stepExit(ctx(), state, { message: "killed", signal: "SIGKILL", exitCode: null })
    expect(exit.events).toMatchObject([{
      _tag: "TurnEnded",
      turnId: "u1",
      outcome: { _tag: "ProcessKilled", signal: "SIGKILL" },
      usage: null,
      cost: null
    }])
    expect(exit.state.turn).toBeNull()
  })

  it("without lifecycle frames (older CLIs), binds turn content to the oldest pending message", () => {
    const assistant = frameOf({
      type: "assistant",
      message: { content: [{ type: "text", text: "hi" }] },
      parent_tool_use_id: null
    })
    let s = ClaudeAgent.step(ctx(), ClaudeAgent.initialState, init)
    s = ClaudeAgent.step({ ...ctx(), nextPending: "u9" }, s.state, assistant)
    expect(s.events).toMatchObject([{ _tag: "TurnStarted", turnId: "u9" }, {
      _tag: "MessageLanded",
      messageId: "u9",
      turnId: "u9"
    }, { _tag: "Text", turnId: "u9" }])
  })

  it("SessionStarted only once, with resumed from context", () => {
    const s1 = ClaudeAgent.step({ ...ctx(), resumed: true }, ClaudeAgent.initialState, init)
    expect(s1.events).toMatchObject([{
      _tag: "SessionStarted",
      sessionId,
      version: "2.1.312",
      model: "m",
      resumed: true,
      provider: "claude"
    }])
    expect(ClaudeAgent.step(ctx(), s1.state, init).events).toMatchObject([{ _tag: "Other" }])
  })
})

describe("capabilities", () => {
  it.effect("reads the bundled CLI version from the SDK manifest", () =>
    Effect.gen(function*() {
      const bundledVersion = yield* ClaudeSdk.bundledVersion
      expect(bundledVersion).toMatch(/^\d+\.\d+\.\d+/)
    }).pipe(Effect.provide(NodeServices.layer)))

  it("reports Claude's features", () => {
    expect(ClaudeAgent.capabilities("2.1.312")).toEqual({
      provider: "claude",
      version: "2.1.312",
      steer: true,
      queue: true,
      resume: true,
      fork: true,
      structuredOutput: true,
      stream: true,
      cost: "reported",
      spendCap: "native",
      resetTimes: true,
      hooks: true,
      refuseTool: true,
      reattach: false,
      disable: { askUser: true, subagents: true, tools: "any" }
    })
  })
})

// ---------------------------------------------------------------------------
// Phase 2: hooks, stalls, status, history
// ---------------------------------------------------------------------------

const fixture = (name: string) =>
  ClaudeReplay.parse(readFileSync(join(import.meta.dirname, "fixtures", "claude", `${name}.jsonl`), "utf8"))

const call = (hook: HookCallback | undefined, input: Record<string, unknown>, signal = new AbortController().signal) =>
  hook!(hookInput(input), typeof input.tool_use_id === "string" ? input.tool_use_id : undefined, { signal })

describe("ClaudeAgent.sdkHooks", () => {
  const base = { session_id: sessionId, transcript_path: "/t.jsonl", cwd: "/tmp/x" }
  const pre = {
    ...base,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    tool_use_id: "toolu_1"
  }

  it("maps beforeTool, afterTool and beforeStop to PreToolUse, PostToolUse(+Failure) and Stop", async () => {
    const seen: Array<unknown> = []
    const hooks = ClaudeAgent.sdkHooks({
      beforeTool: (c) => Effect.sync(() => (seen.push(c), Option.some("before"))),
      afterTool: (c) => Effect.sync(() => (seen.push(c), Option.some(`after:${c.output}`))),
      beforeStop: () => Effect.succeedSome("keep going")
    })
    expect(Object.keys(hooks).toSorted()).toEqual(["PostToolUse", "PostToolUseFailure", "PreToolUse", "Stop"])
    expect(await call(hooks.PreToolUse![0].hooks[0], pre)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "before" }
    })
    const post = {
      ...pre,
      hook_event_name: "PostToolUse",
      tool_response: { stdout: "a.txt", stderr: "", interrupted: false }
    }
    expect(await call(hooks.PostToolUse![0].hooks[0], post)).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "after:a.txt" }
    })
    const failure = { ...pre, hook_event_name: "PostToolUseFailure", error: "exit 1" }
    expect(await call(hooks.PostToolUseFailure![0].hooks[0], failure)).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "after:exit 1" }
    })
    expect(await call(hooks.Stop![0].hooks[0], { ...base, hook_event_name: "Stop", stop_hook_active: false })).toEqual({
      hookSpecificOutput: { hookEventName: "Stop", additionalContext: "keep going" }
    })
    expect(seen).toEqual([
      { callId: "toolu_1", name: "Bash", input: { command: "ls" } },
      { callId: "toolu_1", name: "Bash", input: { command: "ls" }, output: "a.txt", isError: false },
      { callId: "toolu_1", name: "Bash", input: { command: "ls" }, output: "exit 1", isError: true }
    ])
  })

  it("makes beforeTool's refusal a deny, with its reason", async () => {
    const hooks = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.succeed(refuseTool("The board is paused.")) })
    expect(await call(hooks.PreToolUse![0].hooks[0], pre)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "The board is paused."
      }
    })
    const blank = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.succeed(refuseTool(" ")) })
    expect(await call(blank.PreToolUse![0].hooks[0], pre)).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "This tool call was refused." }
    })
  })

  it("adds nothing for None, empty text, failures, defects and aborts", async () => {
    const none = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.succeedNone })
    expect(await call(none.PreToolUse![0].hooks[0], pre)).toEqual({})
    const empty = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.succeedSome("") })
    expect(await call(empty.PreToolUse![0].hooks[0], pre)).toEqual({})
    const failing = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.fail("nope").pipe(Effect.orDie) })
    expect(await call(failing.PreToolUse![0].hooks[0], pre)).toEqual({})
    const throwing = ClaudeAgent.sdkHooks({
      beforeTool: () => {
        throw new Error("sync throw")
      }
    })
    expect(await call(throwing.PreToolUse![0].hooks[0], pre)).toEqual({})
    const slow = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.never })
    const abort = new AbortController()
    const pending = call(slow.PreToolUse![0].hooks[0], pre, abort.signal)
    abort.abort()
    expect(await pending).toEqual({})
  })

  it("ignores inputs for other events", async () => {
    const hooks = ClaudeAgent.sdkHooks({ beforeTool: () => Effect.succeedSome("x") })
    expect(await call(hooks.PreToolUse![0].hooks[0], { ...base, hook_event_name: "Stop" })).toEqual({})
  })

  it("flattens tool responses for afterTool", () => {
    expect(ClaudeAgent.toolResponseText("plain")).toBe("plain")
    expect(ClaudeAgent.toolResponseText({ stdout: "out", stderr: "err" })).toBe("out\nerr")
    expect(ClaudeAgent.toolResponseText({ content: [{ type: "text", text: "t" }] })).toBe("t")
    expect(ClaudeAgent.toolResponseText({ filePath: "/a" })).toBe("{\"filePath\":\"/a\"}")
  })

  it("buildOptions passes hooks and layer env", () => {
    const options = ClaudeAgent.buildOptions(
      { cwd: "/x", hooks: { beforeStop: () => Effect.succeedNone }, env: { B: "run" } },
      { env: { A: "layer", B: "layer", PATH: undefined } },
      sessionId,
      { PATH: "/bin" }
    )
    expect(Object.keys(options.hooks!)).toEqual(["Stop"])
    expect(options.env).toEqual({ A: "layer", B: "run", ENABLE_CLAUDEAI_MCP_SERVERS: "false" })
    expect(ClaudeAgent.buildOptions({ cwd: "/x" }, {}, sessionId, {})).not.toHaveProperty("hooks")
  })
})

describe("stall classification", () => {
  const stall = { idleMs: 3200, inTool: true }
  const interrupted = result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" })

  it("a stalled turn that ended after the interrupt is Stalled, not Interrupted", () => {
    const outcome = ClaudeAgent.classifyOutcome(
      outcomeInput({ result: interrupted, interruptRequested: true, stalled: stall })
    )
    expect(outcome).toMatchObject({ _tag: "Stalled", idleMs: 3200, inTool: true })
    expect(outcome._tag === "Stalled" && outcome.message).toMatch(
      /3\.2s while a tool was running; the turn was interrupted/
    )
  })

  it("a stalled turn whose process we killed is Stalled, not ProcessKilled", () => {
    const outcome = ClaudeAgent.classifyOutcome(
      outcomeInput({
        result: null,
        processError: { message: "killed", signal: "SIGKILL", exitCode: null },
        stalled: { idleMs: 20_000, inTool: false }
      })
    )
    expect(outcome).toMatchObject({ _tag: "Stalled", idleMs: 20_000, inTool: false })
    expect(outcome._tag === "Stalled" && outcome.message).toMatch(/was killed/)
  })

  it("a turn that succeeded anyway stays Succeeded", () => {
    expect(ClaudeAgent.classifyOutcome(outcomeInput({ stalled: stall }))._tag).toBe("Succeeded")
  })

  it("markStalled applies only to the running turn, and step/stepExit carry it", () => {
    const ctx: ClaudeAgent.StepContext = { sessionId, resumed: false, capUsd: null, nowMs: 0 }
    const init = frameOf({ type: "system", subtype: "init", session_id: sessionId })
    const started = frameOf({ type: "command_lifecycle", command_uuid: "u1", state: "started" })
    let state = ClaudeAgent.step(ctx, ClaudeAgent.initialState, init).state
    state = ClaudeAgent.step(ctx, state, started).state
    expect(ClaudeAgent.markStalled(state, TurnId.make("other"), stall)).toBe(state)
    const marked = ClaudeAgent.markStalled(state, TurnId.make("u1"), stall)
    expect(ClaudeAgent.step(ctx, marked, interrupted).events).toMatchObject([{
      _tag: "TurnEnded",
      outcome: { _tag: "Stalled", inTool: true }
    }])
    expect(ClaudeAgent.stepExit(ctx, marked, { message: "killed", signal: "SIGKILL", exitCode: null }).events)
      .toMatchObject([
        { _tag: "TurnEnded", outcome: { _tag: "Stalled" } }
      ])
  })
})

const window = (utilization: number | null, resets_at: string | null = "2026-10-30T00:20:00.508040+00:00") => ({
  utilization,
  resets_at
})
const decode = (status: AccountStatus) => Schema.encodeUnknownSync(AccountStatus)(status)

describe("ClaudeAgent.accountStatus", () => {
  const checkedAt = DateTime.makeUnsafe(1_800_000_000_000)
  const signedIn = { email: "user@example.com", subscriptionType: "Claude Max", apiProvider: "firstParty" as const }
  const snapshot = (
    rateLimits: Record<string, unknown> | null,
    account: Record<string, unknown> = signedIn
  ): ClaudeSdk.StatusSnapshot => ({
    account,
    usage: usageResponse({
      subscription_type: "max",
      rate_limits_available: rateLimits !== null,
      rate_limits: rateLimits
    }),
    usageError: null
  })

  it("maps a recorded status (signed in, room left, extra usage exhausted but not needed)", () => {
    const recorded = fixture("status").flatMap((l) => (l.dir === "status" ? [l.status] : []))[0]
    const status = ClaudeAgent.accountStatus(recorded, checkedAt)
    decode(status)
    expect(status).toMatchObject({ provider: "claude", usable: true, reason: null, plan: "max" })
    expect(status.windows.map((w) => [w.label, w.window])).toEqual([
      ["five_hour", "five_hour"],
      ["seven_day", "weekly"],
      ["model_scoped:Fable", "other"]
    ])
    expect(status.windows[0].usedPercent).toBeGreaterThanOrEqual(0)
    expect(status.windows[0].resetsAt).not.toBeNull()
  })

  it("parses ISO reset times with microseconds", () => {
    const [w] = ClaudeAgent.usageWindows({ five_hour: window(65) })
    expect(w).toMatchObject({ window: "five_hour", label: "five_hour", usedPercent: 65 })
    expect(DateTime.toEpochMillis(w.resetsAt!)).toBe(Date.parse("2026-10-30T00:20:00.508Z"))
  })

  it("unauthenticated, from a recorded signed-out CLI", () => {
    const recorded = fixture("status-unauthenticated").flatMap((l) => (l.dir === "status" ? [l.status] : []))[0]
    expect(ClaudeAgent.accountStatus(recorded, checkedAt)).toMatchObject({
      usable: false,
      reason: "unauthenticated",
      windows: [],
      plan: null
    })
  })

  it("recognizes API keys, OAuth tokens and third-party providers as signed in", () => {
    expect(ClaudeAgent.signedIn({ tokenSource: "none", apiProvider: "firstParty" })).toBe(false)
    expect(ClaudeAgent.signedIn({})).toBe(false)
    expect(ClaudeAgent.signedIn({ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" }))
      .toBe(true)
    expect(ClaudeAgent.signedIn({ tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" })).toBe(true)
    expect(ClaudeAgent.signedIn({ apiProvider: "bedrock" })).toBe(true)
  })

  it("usage_limited when an account-wide window is full and extra usage can't take over", () => {
    expect(ClaudeAgent.accountStatus(snapshot({ five_hour: window(100), seven_day: window(40) }), checkedAt))
      .toMatchObject({
        usable: false,
        reason: "usage_limited"
      })
    const withOverage = { five_hour: window(100), extra_usage: { is_enabled: true, spend_limit_reached: false } }
    expect(ClaudeAgent.accountStatus(snapshot(withOverage), checkedAt).usable).toBe(true)
    const overageSpent = { five_hour: window(100), extra_usage: { is_enabled: true, spend_limit_reached: true } }
    expect(ClaudeAgent.accountStatus(snapshot(overageSpent), checkedAt).reason).toBe("usage_limited")
  })

  it("a full per-model window is reported but doesn't make the account unusable", () => {
    const status = ClaudeAgent.accountStatus(
      snapshot({
        five_hour: window(10),
        seven_day_opus: window(100),
        model_scoped: [{ display_name: "Fable", ...window(100) }]
      }),
      checkedAt
    )
    expect(status.usable).toBe(true)
    expect(status.windows.map((w) => w.label)).toEqual(["five_hour", "seven_day_opus", "model_scoped:Fable"])
  })

  it("spend_limited when extra usage is what meters the account and its limit is reached", () => {
    const status = ClaudeAgent.accountStatus(
      snapshot({ five_hour: null, seven_day: null, extra_usage: { is_enabled: true, spend_limit_reached: true } }),
      checkedAt
    )
    expect(status).toMatchObject({ usable: false, reason: "spend_limited", windows: [] })
  })

  it("falls back to limits[] when no named window is present", () => {
    expect(
      ClaudeAgent.usageWindows({
        limits: [
          { kind: "session", percent: 5, resets_at: "2026-10-30T00:20:00Z" },
          { kind: "weekly_all", percent: 6, resets_at: null },
          { kind: "weekly_scoped", percent: 7, resets_at: null, scope: { model: { display_name: "Fable" } } }
        ]
      }).map((w) => [w.window, w.label, w.usedPercent])
    ).toEqual([
      ["five_hour", "session", 5],
      ["weekly", "weekly_all", 6],
      ["other", "model_scoped:Fable", 7]
    ])
  })

  it("without the experimental usage API, still reports sign-in and plan", () => {
    const status = ClaudeAgent.accountStatus({ account: signedIn, usage: null, usageError: "unsupported" }, checkedAt)
    expect(status).toMatchObject({ usable: true, reason: null, windows: [], plan: "Claude Max" })
  })
})

const historyMessage = (
  type: SessionMessage["type"],
  uuid: string,
  message: unknown,
  extra: Record<string, unknown> = {}
) =>
  ({
    type,
    uuid,
    session_id: sessionId,
    message,
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...extra
  }) as SessionMessage
const userMessage = (uuid: string, content: unknown, extra?: Record<string, unknown>) =>
  historyMessage("user", uuid, { role: "user", content }, extra)
const assistantMessage = (uuid: string, content: unknown, stop_reason: string | null = null) =>
  historyMessage("assistant", uuid, { role: "assistant", content, stop_reason })
const shape = (events: ReadonlyArray<AgentEvent>) =>
  events.map((e) => {
    switch (e._tag) {
      case "TurnStarted":
        return `TurnStarted:${e.turnId}`
      case "UserMessage":
        return `UserMessage:${e.turnId}:${e.text}`
      case "TurnEnded":
        return `TurnEnded:${e.turnId}:${e.outcome._tag}`
      case "Text":
        return `Text:${e.turnId}:${e.text}`
      case "ToolCall":
        return `ToolCall:${e.turnId}:${e.summary}`
      case "ToolResult":
        return `ToolResult:${e.turnId}:${e.output}`
      case "Compacted":
        return `Compacted:${e.turnId}:${e.trigger}`
      default:
        return e._tag
    }
  })

describe("ClaudeAgent.historyEvents", () => {
  it("groups prompts, steers, tools, interrupts and compactions into turns", () => {
    const events = ClaudeAgent.historyEvents([
      userMessage("p1", "run ls"),
      assistantMessage("a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], "tool_use"),
      userMessage("r1", [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }]),
      userMessage("s1", "also say hi", { isQueuedCommand: true }),
      assistantMessage("a2", [{ type: "text", text: "a.txt, hi" }], "end_turn"),
      userMessage("p2", [{ type: "text", text: "sleep" }]),
      assistantMessage(
        "a3",
        [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "sleep 20" } }],
        "tool_use"
      ),
      userMessage("r2", [{ type: "tool_result", tool_use_id: "t2", content: "interrupted", is_error: true }]),
      userMessage("i2", [{ type: "text", text: "[Request interrupted by user for tool use]" }]),
      historyMessage("system", "c1", undefined, {
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 1 }
      }),
      userMessage("sum", "This session is being continued...", { isCompactSummary: true }),
      userMessage("meta", "<local-command-caveat>...</local-command-caveat>", { isMeta: true }),
      userMessage(
        "p3",
        "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>"
      ),
      userMessage("o3", "<local-command-stdout>Compacted </local-command-stdout>"),
      historyMessage("system", "x1", undefined, { subtype: "informational" })
    ])
    expect(shape(events)).toEqual([
      "TurnStarted:p1",
      "UserMessage:p1:run ls",
      "ToolCall:p1:ls",
      "ToolResult:p1:a.txt",
      "UserMessage:p1:also say hi",
      "Text:p1:a.txt, hi",
      "TurnStarted:p2",
      "UserMessage:p2:sleep",
      "ToolCall:p2:sleep 20",
      "ToolResult:p2:interrupted",
      "TurnEnded:p2:Interrupted",
      "Compacted:null:manual",
      "TurnStarted:p3",
      "UserMessage:p3:/compact"
    ])
    expect(events.find((e) => e._tag === "UserMessage")).toMatchObject({ messageId: "p1", raw: { uuid: "p1" } })
    for (const event of events) Schema.encodeUnknownSync(AgentEvent)(event)
  })

  it("a queued message after the turn ended starts a new turn", () => {
    const events = ClaudeAgent.historyEvents([
      userMessage("p1", "one"),
      assistantMessage("a1", [{ type: "text", text: "one" }], "end_turn"),
      userMessage("p2", "two", { isQueuedCommand: true })
    ])
    expect(shape(events)).toEqual([
      "TurnStarted:p1",
      "UserMessage:p1:one",
      "Text:p1:one",
      "TurnStarted:p2",
      "UserMessage:p2:two"
    ])
  })

  it("maps a recorded transcript with a compaction", () => {
    const line = fixture("history").find((l) => l.dir === "history" && l.history !== null)
    if (line?.dir !== "history" || line.history === null) throw new Error("no history in fixture")
    const tags = ClaudeAgent.historyEvents(line.history.messages).map((e) => e._tag)
    expect(tags).toEqual([
      "TurnStarted",
      "UserMessage",
      "ToolCall",
      "ToolResult",
      "Text",
      "TurnStarted",
      "UserMessage",
      "Text",
      "Compacted",
      "TurnStarted",
      "UserMessage"
    ])
  })
})

describe("ClaudeSdk transcript helpers", () => {
  const entries = ClaudeSdk.parseTranscript(
    [
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null }),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "b1",
        parentUuid: null,
        logicalParentUuid: "u1",
        compactMetadata: { trigger: "auto", preTokens: 9 }
      }),
      JSON.stringify({ type: "user", uuid: "u2", parentUuid: "b1" }),
      "{\"type\":\"assistant\",\"uuid\":\"cut-off"
    ].join("\n")
  )

  it("parses transcripts, skipping a torn last line", () => {
    expect(entries.map((e) => e.uuid)).toEqual(["u1", "b1", "u2"])
  })

  it("bridges compactions so the SDK reads the whole chain", () => {
    expect(ClaudeSdk.bridgeCompactions(entries)[1]).toMatchObject({
      subtype: "effect_agent_compact_boundary",
      parentUuid: "u1"
    })
    expect(ClaudeSdk.bridgeCompactions(entries)[2]).toBe(entries[2])
  })

  it("restores system subtypes and compact metadata by uuid", () => {
    const messages = [
      {
        type: "system",
        uuid: "b1",
        session_id: "s",
        message: undefined,
        parent_tool_use_id: null,
        parent_agent_id: null
      },
      { type: "user", uuid: "u2", session_id: "s", message: {}, parent_tool_use_id: null, parent_agent_id: null }
    ] as Array<SessionMessage>
    const restored = ClaudeSdk.restoreSystemFields(messages, entries)
    expect(restored[0]).toMatchObject({
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", preTokens: 9 }
    })
    expect(restored[1]).toBe(messages[1])
    expect(ClaudeAgent.historyEvents(restored)).toMatchObject([{ _tag: "Compacted", trigger: "auto" }])
  })
})

describe("ClaudeAgent.modelOfLabel", () => {
  it("names the model a per-model window caps", () => {
    expect(ClaudeAgent.modelOfLabel("seven_day_opus")).toEqual(Option.some("opus"))
    expect(ClaudeAgent.modelOfLabel("model_scoped:Fable")).toEqual(Option.some("fable"))
    expect(ClaudeAgent.modelOfLabel("model_scoped:Opus 5")).toEqual(Option.some("opus"))
    expect(ClaudeAgent.modelOfLabel("five_hour")).toEqual(Option.none())
    expect(ClaudeAgent.modelOfLabel("seven_day")).toEqual(Option.none())
  })
})

describe("ClaudeAgent.isCleanExitAfterFailedTurn", () => {
  const ctx = { endRequested: true, turnRunning: false, lastTurnFailed: true }
  it("treats exit code 1 after a failed last turn as a clean end we asked for", () => {
    expect(ClaudeAgent.isCleanExitAfterFailedTurn({ exitCode: 1, signal: null }, ctx)).toBe(true)
  })
  it("is still a failure when we didn't ask to end, a turn was running, the last turn succeeded, or it was a signal", () => {
    const exit = { exitCode: 1, signal: null }
    expect(ClaudeAgent.isCleanExitAfterFailedTurn(exit, { ...ctx, endRequested: false })).toBe(false)
    expect(ClaudeAgent.isCleanExitAfterFailedTurn(exit, { ...ctx, turnRunning: true })).toBe(false)
    expect(ClaudeAgent.isCleanExitAfterFailedTurn(exit, { ...ctx, lastTurnFailed: false })).toBe(false)
    expect(ClaudeAgent.isCleanExitAfterFailedTurn({ exitCode: 2, signal: null }, ctx)).toBe(false)
    expect(ClaudeAgent.isCleanExitAfterFailedTurn({ exitCode: null, signal: "SIGKILL" }, ctx)).toBe(false)
  })
})

describe("ClaudeAgent.turnUsage", () => {
  it("splits output_tokens_details.thinking_tokens into reasoningTokens when reported", () => {
    const usage = ClaudeAgent.turnUsage(
      result({
        usage: {
          input_tokens: 6,
          cache_creation_input_tokens: 387,
          cache_read_input_tokens: 65700,
          output_tokens: 259,
          output_tokens_details: { thinking_tokens: 51 }
        }
      })
    )
    expect(usage).toEqual({
      inputTokens: 66093,
      cachedInputTokens: 65700,
      outputTokens: 208,
      reasoningTokens: 51
    })

    const legacy = ClaudeAgent.turnUsage(result())
    expect(legacy).toEqual({
      inputTokens: 113,
      cachedInputTokens: 100,
      outputTokens: 7,
      reasoningTokens: null
    })
  })
})

describe("ClaudeSdk config dir isolation", () => {
  it.live("history and sessionExists do not fall back to the host CLAUDE_CONFIG_DIR when another dir is configured", () =>
    Effect.gen(function*() {
      const root = mkdtempSync(join(tmpRoot, "ea-claude-cfg-"))
      const hostCfg = join(root, "host-cfg")
      const emptyCfg = join(root, "empty-cfg")
      const projectCwd = join(root, "project")
      mkdirSync(hostCfg, { recursive: true })
      mkdirSync(emptyCfg, { recursive: true })
      mkdirSync(projectCwd, { recursive: true })
      const prev = process.env.CLAUDE_CONFIG_DIR
      process.env.CLAUDE_CONFIG_DIR = hostCfg
      try {
        const sid = SessionId.make("22222222-2222-4222-8222-222222222222")
        const hostTranscript = yield* ClaudeSdk.transcriptPath(projectCwd, sid, hostCfg).pipe(
          Effect.provide(NodeServices.layer)
        )
        mkdirSync(dirname(hostTranscript), { recursive: true })
        writeFileSync(
          hostTranscript,
          `${
            JSON.stringify({
              type: "user",
              uuid: "u-host",
              sessionId: sid,
              parentUuid: null,
              parent_tool_use_id: null,
              isSidechain: false,
              message: { role: "user", content: "from host config" }
            })
          }\n`
        )

        const isolatedLayer = ClaudeAgent.layer({ env: { CLAUDE_CONFIG_DIR: emptyCfg } }).pipe(
          Layer.provide(ClaudeSdk.layer()),
          Layer.provide(NodeServices.layer)
        )
        const historyErr = yield* Effect.flatMap(Agent, (a) => a.history(sid, { cwd: projectCwd })).pipe(
          Effect.provide(isolatedLayer),
          Effect.flip
        )
        expect(historyErr._tag).toBe("SessionNotFound")

        const emptyTranscript = yield* ClaudeSdk.transcriptPath(projectCwd, sid, emptyCfg).pipe(
          Effect.provide(NodeServices.layer)
        )
        const exists = yield* Effect.flatMap(
          ClaudeSdk.ClaudeSdk,
          (sdk) => sdk.sessionExists({ sessionId: sid, cwd: projectCwd, transcript: emptyTranscript })
        ).pipe(Effect.provide(ClaudeSdk.layer().pipe(Layer.provide(NodeServices.layer))))
        expect(exists).toBe(false)

        // Same isolation when CLAUDE_CONFIG_DIR is overridden via Effect's ConfigProvider rather than layer env.
        const cpProvider = ConfigProvider.fromEnv({ env: { CLAUDE_CONFIG_DIR: emptyCfg } })
        const cpLayer = ClaudeAgent.layer().pipe(
          Layer.provide(ClaudeSdk.layer()),
          Layer.provide(NodeServices.layer),
          Layer.provideMerge(ConfigProvider.layer(cpProvider))
        )
        const cpHistoryErr = yield* Effect.flatMap(Agent, (a) => a.history(sid, { cwd: projectCwd })).pipe(
          Effect.provide(cpLayer),
          Effect.flip
        )
        expect(cpHistoryErr._tag).toBe("SessionNotFound")
        // Empty CLAUDE_CONFIG_DIR falls back to ~/.claude rather than a relative path.
        const emptyEnvPath = yield* ClaudeSdk.transcriptPath(projectCwd, sid).pipe(
          Effect.provide(
            Layer.merge(
              NodeServices.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CLAUDE_CONFIG_DIR: "" } }))
            )
          )
        )
        const defaultPath = yield* ClaudeSdk.transcriptPath(projectCwd, sid, null).pipe(
          Effect.provide(NodeServices.layer)
        )
        expect(emptyEnvPath).toBe(defaultPath)
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prev
        rmSync(root, { recursive: true, force: true })
      }
    }))

  it.live("honors a layer-provided Launcher and releases it immediately when open fails", () =>
    Effect.gen(function*() {
      let prepared = 0
      let released = 0
      const launcherLayer = Launcher.layer(() =>
        Effect.acquireRelease(
          Effect.sync(() => {
            prepared++
            return (cmd: Launcher.Command) => cmd
          }),
          () =>
            Effect.sync(() => {
              released++
            })
        )
      )
      const failingSdk = Layer.succeed(
        ClaudeSdk.ClaudeSdk,
        ClaudeSdk.ClaudeSdk.of({
          open: () =>
            Effect.fail(
              ClaudeSdk.ClaudeSdkError.make({
                operation: "open",
                message: "boom",
                errorClass: null,
                signal: null,
                exitCode: null
              })
            ),
          sessionExists: () => Effect.succeed(false),
          version: Effect.succeed(null),
          status: () =>
            Effect.fail(
              ClaudeSdk.ClaudeSdkError.make({
                operation: "status",
                message: "boom",
                errorClass: null,
                signal: null,
                exitCode: null
              })
            ),
          history: () => Effect.succeed(null)
        })
      )
      const agentLayer = ClaudeAgent.layer().pipe(
        Layer.provide(launcherLayer),
        Layer.provide(failingSdk),
        Layer.provide(NodeServices.layer)
      )
      // Open fails inside a still-open outer scope: the Launcher resource must be released immediately.
      yield* Effect.scoped(
        Effect.gen(function*() {
          const err = yield* Effect.flatMap(Agent, (a) => a.open({ cwd: "/tmp" })).pipe(Effect.flip)
          expect(err._tag).toBe("AgentError")
          expect(prepared).toBe(1)
          expect(released).toBe(1)
        })
      ).pipe(Effect.provide(agentLayer))
    }))

  it.effect("interrupt waits for the running turn to settle before returning", () =>
    Effect.gen(function*() {
      const frames = yield* Queue.unbounded<ClaudeSdk.Frame, Cause.Done>()
      const interruptAck = yield* Deferred.make<void>()
      let sentUuid = ""
      const mockSdk = Layer.succeed(
        ClaudeSdk.ClaudeSdk,
        ClaudeSdk.ClaudeSdk.of({
          open: () =>
            Effect.succeed({
              pid: Option.none(),
              frames: Stream.fromQueue(frames),
              send: (msg) =>
                Effect.sync(() => {
                  sentUuid = msg.uuid ?? ""
                  Queue.offerUnsafe(
                    frames,
                    frameOf({
                      type: "system",
                      subtype: "command_lifecycle",
                      command_id: sentUuid,
                      state: "started"
                    })
                  )
                }),
              interrupt: Deferred.succeed(interruptAck, undefined).pipe(Effect.asVoid),
              endInput: Effect.sync(() => void Queue.endUnsafe(frames)),
              close: Effect.sync(() => void Queue.endUnsafe(frames)),
              kill: Effect.sync(() => void Queue.endUnsafe(frames))
            }),
          sessionExists: () => Effect.succeed(false),
          version: Effect.succeed("2.1.301"),
          status: () => Effect.die("unused"),
          history: () => Effect.succeed(null)
        })
      )
      const layer = ClaudeAgent.layer().pipe(Layer.provide(mockSdk), Layer.provide(NodeServices.layer))
      yield* Effect.scoped(
        Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: "/tmp" })
          const turning = yield* session.turn("work").pipe(Effect.exit, Effect.forkScoped)
          yield* Effect.yieldNow
          const interrupting = yield* session.interrupt.pipe(Effect.forkScoped)
          yield* Deferred.await(interruptAck)
          // Interrupt must still be waiting until the turn's result arrives.
          expect(interrupting.pollUnsafe()).toBeUndefined()
          yield* Queue.offer(
            frames,
            result({
              subtype: "error_during_execution",
              is_error: true,
              errors: ["Request was aborted."]
            })
          )
          yield* Fiber.join(interrupting)
          const turnExit = yield* Fiber.join(turning)
          expect(Exit.isFailure(turnExit)).toBe(true)
        })
      ).pipe(Effect.provide(layer))
    }))

  it.effect("rejects empty or whitespace-only disable.tools while still allowing Claude patterns", () =>
    Effect.gen(function*() {
      const mockSdk = Layer.succeed(
        ClaudeSdk.ClaudeSdk,
        ClaudeSdk.ClaudeSdk.of({
          open: () => Effect.die("should not spawn"),
          sessionExists: () => Effect.succeed(false),
          version: Effect.succeed("2.1.301"),
          status: () => Effect.die("unused"),
          history: () => Effect.succeed(null)
        })
      )
      const layer = ClaudeAgent.layer().pipe(Layer.provide(mockSdk), Layer.provide(NodeServices.layer))
      const agent = yield* Agent.pipe(Effect.provide(layer))
      const emptyErr = yield* agent.open({ cwd: "/tmp", disable: { tools: [""] } }).pipe(Effect.scoped, Effect.flip)
      expect(emptyErr._tag).toBe("AgentError")
      expect(emptyErr.message).toContain("disable.tools")
      const blankErr = yield* agent.open({ cwd: "/tmp", disable: { tools: ["   "] } }).pipe(Effect.scoped, Effect.flip)
      expect(blankErr._tag).toBe("AgentError")
      expect(blankErr.message).toContain("disable.tools")
      // Claude-style patterns remain valid in buildOptions.
      const built = ClaudeAgent.buildOptions(
        { cwd: "/tmp", disable: { tools: ["Bash(git push:*)"] } },
        {},
        SessionId.make("s1")
      )
      expect(built.disallowedTools).toEqual(["Bash(git push:*)"])
    }))

  it.effect("sdkHooks normalizes undefined tool_input to {} for detached HookCall JSON encoding", () =>
    Effect.gen(function*() {
      const seen: Array<ToolHookInput> = []
      const encodeCall = Schema.encodeEffect(Schema.toCodecJson(HostProtocol.HookCall))
      const hooks = ClaudeAgent.sdkHooks({
        beforeTool: (hookCall) =>
          Effect.sync(() => {
            seen.push(hookCall)
            return Option.none()
          }),
        afterTool: (hookCall) =>
          Effect.sync(() => {
            seen.push(hookCall)
            return Option.none()
          })
      })
      const base = { session_id: "s", transcript_path: "/tmp/t", cwd: "/tmp", tool_name: "Bash" }
      yield* Effect.promise(() =>
        call(hooks.PreToolUse![0].hooks[0], {
          ...base,
          hook_event_name: "PreToolUse",
          tool_use_id: "c1",
          tool_input: undefined
        })
      )
      yield* Effect.promise(() =>
        call(hooks.PostToolUse![0].hooks[0], {
          ...base,
          hook_event_name: "PostToolUse",
          tool_use_id: "c2",
          tool_input: undefined,
          tool_response: "ok"
        })
      )
      yield* Effect.promise(() =>
        call(hooks.PostToolUseFailure![0].hooks[0], {
          ...base,
          hook_event_name: "PostToolUseFailure",
          tool_use_id: "c3",
          tool_input: undefined,
          error: "boom"
        })
      )
      expect(seen.map((c) => c.input)).toEqual([{}, {}, {}])
      for (const hookCall of seen) {
        const encoded = yield* encodeCall(hookCall)
        expect(encoded).toMatchObject({ input: {} })
      }
    }))
})
