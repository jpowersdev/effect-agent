import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Option, Schema } from "effect"
import { AntigravityAgent, AntigravityReplay } from "../src/antigravity/index.ts"
import { ClaudeAgent } from "../src/claude/index.ts"
import { CodexAgent, CodexReplay } from "../src/codex/index.ts"
import { HostProtocol } from "../src/host/index.ts"
import {
  type AccountStatus,
  AgentEvent,
  isUsableFor,
  limitAppliesTo,
  LimitWindowStatus,
  Pricing,
  SessionId,
  type SessionOptions,
  SessionSettings,
  toSessionSettings,
  TurnId,
  UsageLimited
} from "../src/index.ts"

const window = (label: string, usedPercent: number, model: Option.Option<string>) =>
  ({ window: model._tag === "None" ? "weekly" : "other", label, usedPercent, resetsAt: null, model }) as const

const status = (usable: boolean, windows: AccountStatus["windows"]): AccountStatus => ({
  provider: "claude",
  usable,
  reason: usable ? null : "usage_limited",
  windows,
  plan: "max",
  checkedAt: DateTime.makeUnsafe(0)
})

describe("schemas", () => {
  it("SessionSettings: SessionOptions without hooks, through JSON", () => {
    const run: SessionOptions = {
      cwd: "/w",
      env: { KEEP: "1", DROP: undefined },
      effort: "high",
      disable: { tools: ["Bash"] },
      mcp: { allow: ["claude_ai_Slack/slack_read_*"], deny: ["*/*send*"] },
      resume: SessionId.make("s-1"),
      watchdog: { idle: "30 seconds", grace: Duration.seconds(2) },
      hooks: { beforeStop: () => Effect.succeedNone }
    }
    const json = Schema.encodeSync(Schema.fromJsonString(SessionSettings))(toSessionSettings(run))
    expect(JSON.parse(json)).toEqual({
      cwd: "/w",
      env: { KEEP: "1", DROP: null },
      effort: "high",
      disable: { tools: ["Bash"] },
      mcp: { allow: ["claude_ai_Slack/slack_read_*"], deny: ["*/*send*"] },
      resume: "s-1",
      watchdog: { idle: 30_000, grace: 2_000 }
    })
    const back = Schema.decodeSync(Schema.fromJsonString(SessionSettings))(json)
    // Strict: `DROP` must still be there (as undefined), or the host variable wouldn't be removed.
    expect(back.env).toStrictEqual({ KEEP: "1", DROP: undefined })
    expect(Duration.toMillis(Duration.fromInputUnsafe(back.watchdog!.idle))).toBe(30_000)
    // Infinite durations survive JSON too (JSON has no Infinity: they encode as text).
    for (
      const [idle, millis] of [[Duration.infinity, Infinity], ["Infinity", Infinity], ["-Infinity", -Infinity]] as const
    ) {
      const text = Schema.encodeSync(Schema.fromJsonString(SessionSettings))({ cwd: "/w", watchdog: { idle } })
      const decoded = Schema.decodeSync(Schema.fromJsonString(SessionSettings))(text)
      expect(Duration.toMillis(Duration.fromInputUnsafe(decoded.watchdog!.idle))).toBe(millis)
    }
    // Text durations decode too; nonsense doesn't.
    expect(Schema.decodeSync(SessionSettings)({ cwd: "/w", watchdog: { idle: "5 minutes" } }).watchdog).toBeDefined()
    expect(() => Schema.decodeSync(SessionSettings)({ cwd: "/w", watchdog: { idle: "soonish" } })).toThrow(
      `["watchdog"]["idle"]`
    )
  })

  it("round-trips a TurnEnded with a typed usage-limit outcome through JSON", () => {
    const resetsAt = DateTime.makeUnsafe(1793803680_000)
    const event: AgentEvent = {
      _tag: "TurnEnded",
      turnId: TurnId.make("turn-1"),
      outcome: UsageLimited.make({ message: "limit", window: "weekly", resetsAt, overageAvailable: false }),
      usage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2, reasoningTokens: null },
      cost: { usd: 0.01, source: "estimated" },
      raw: { anything: true }
    }
    const json = Schema.encodeUnknownSync(Schema.fromJsonString(AgentEvent))(event)
    expect(JSON.parse(json).outcome).toMatchObject({ _tag: "UsageLimited", window: "weekly", resetsAt: 1793803680_000 })

    const decoded = Schema.decodeSync(Schema.fromJsonString(AgentEvent))(json)
    expect(decoded._tag).toBe("TurnEnded")
    if (decoded._tag !== "TurnEnded") return
    expect(decoded.outcome).toBeInstanceOf(UsageLimited)
    expect(decoded.outcome._tag === "UsageLimited" && DateTime.toEpochMillis(decoded.outcome.resetsAt!)).toBe(
      1793803680_000
    )
  })

  it("brands ids", () => {
    expect(SessionId.make("abc")).toBe("abc")
  })

  it("prices cached input at the cached rate", () => {
    const usd = Pricing.costOf(
      { input: 2, cachedInput: 0.5, output: 8 },
      { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000, reasoningTokens: null }
    )
    expect(usd).toBeCloseTo(0.6 * 2 + 0.4 * 0.5 + 0.1 * 8)
  })

  it("encodes a window's model Option as null or a string", () => {
    const encode = Schema.encodeUnknownSync(LimitWindowStatus)
    const base = { window: "weekly", label: "seven_day", usedPercent: 25, resetsAt: null } as const
    expect(encode({ ...base, model: Option.none() })).toMatchObject({ model: null })
    expect(encode({ ...base, label: "seven_day_opus", model: Option.some("opus") })).toMatchObject({ model: "opus" })
    expect(Schema.decodeSync(LimitWindowStatus)({ ...base, model: null }).model).toEqual(Option.none())
  })

  describe("isUsableFor", () => {
    it("a full per-model window stops only that model", () => {
      const s = status(true, [
        window("seven_day", 40, Option.none()),
        window("model_scoped:Fable", 100, Option.some("fable"))
      ])
      expect(isUsableFor(s, "claude-fable-5-1")).toBe(false)
      expect(isUsableFor(s, "claude-haiku-5-5")).toBe(true)
    })

    it("an unusable account is unusable for every model", () => {
      const s = status(false, [window("five_hour", 100, Option.none())])
      expect(isUsableFor(s, "claude-haiku-5-5")).toBe(false)
    })

    it("matches the family name case-insensitively, and account-wide windows apply to all", () => {
      expect(limitAppliesTo(window("seven_day_opus", 0, Option.some("opus")), "Claude-Opus-5-5")).toBe(true)
      expect(limitAppliesTo(window("seven_day_opus", 0, Option.some("opus")), "claude-sonnet-5-5")).toBe(false)
      expect(limitAppliesTo(window("five_hour", 0, Option.none()), "anything")).toBe(true)
    })
  })

  it("HostProtocol.HostInfo defaults missing legacy capability flags to false", () => {
    const decoded = Schema.decodeSync(HostProtocol.HostInfo)({
      sessionId: "s-1",
      provider: "claude",
      location: null,
      pid: null,
      hostPid: 123,
      capabilities: {
        provider: "claude",
        version: null,
        steer: true,
        queue: true,
        resume: true,
        cost: "reported",
        spendCap: "native",
        resetTimes: true,
        hooks: true,
        reattach: true,
        disable: { askUser: true, subagents: true, tools: "any" }
      },
      lastSeq: -1,
      oldestSeq: 0,
      ended: false
    })
    expect(decoded.capabilities.fork).toBe(false)
    expect(decoded.capabilities.structuredOutput).toBe(false)
    expect(decoded.capabilities.stream).toBe(false)
    expect(decoded.capabilities.refuseTool).toBe(false)
  })

  it("provider entry points expose only their public surface and unified replay helpers", () => {
    expect(ClaudeAgent.provider).toBe("claude")
    expect(CodexAgent.provider).toBe("codex")
    expect(AntigravityAgent.provider).toBe("antigravity")
    expect("step" in ClaudeAgent).toBe(false)
    expect("startRun" in CodexAgent).toBe(false)
    expect("acpArgs" in AntigravityAgent).toBe(false)
    expect(typeof CodexReplay.parse).toBe("function")
    expect(typeof CodexReplay.layerFile).toBe("function")
    expect(typeof AntigravityReplay.parse).toBe("function")
    expect(typeof AntigravityReplay.layerFile).toBe("function")
  })
})
