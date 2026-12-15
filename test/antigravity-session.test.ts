import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Scope, Stream } from "effect"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as AntigravityAcp from "../src/antigravity/AntigravityAcp.ts"
import * as AntigravityAgent from "../src/antigravity/AntigravityAgent.ts"
import { AntigravityReplay } from "../src/antigravity/index.ts"
import { DetachedAgent } from "../src/host/index.ts"
import { Agent, AgentError, type AgentEvent, type AgentSession, refuseTool, SessionId } from "../src/index.ts"
import * as Hooks from "../src/internal/antigravity/hooks.ts"
import { host } from "./support/hostCommand.ts"
import { tmpRoot } from "./support/node.ts"

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined) : undefined

const isDetached = (s: AgentSession): s is DetachedAgent.DetachedSession => "hostPid" in s

const initFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
  {
    dir: "out",
    msg: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "effect_agent", title: null, version: "0.0.0" }
      }
    }
  },
  {
    dir: "in",
    msg: {
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {}, close: {}, load: {}, list: {} }
        },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.13" }
      }
    }
  }
]

const hasAgy = (() => {
  try {
    execFileSync("agy", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

describe("AntigravityAgent", () => {
  it("maps options to ACP args, mcpServers, systemPrompt append, and thought_level", () => {
    expect(AntigravityAgent.acpArgs({})).toEqual(["--dangerously-skip-permissions"])
    expect(
      AntigravityAgent.acpArgs({
        permissionMode: "dontAsk",
        sandbox: true,
        agent: "reviewer",
        addDirs: ["/extra/a", "/extra/b"],
        disableTelemetry: true
      })
    ).toEqual([
      "--sandbox",
      "--agent",
      "reviewer",
      "--add-dir",
      "/extra/a",
      "--add-dir",
      "/extra/b",
      "--disable-telemetry"
    ])

    expect(
      AntigravityAgent.acpMcpServers({
        local: { type: "stdio", command: "node", args: ["server.js"], env: { TOKEN: "abc" } },
        remote: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } }
      })
    ).toEqual([
      { name: "local", command: "node", args: ["server.js"], env: [{ name: "TOKEN", value: "abc" }] },
      {
        type: "http",
        name: "remote",
        url: "https://example.test/mcp",
        headers: [{ name: "Authorization", value: "Bearer x" }]
      }
    ])

    expect(
      AntigravityAgent.appendPromptOf({
        appendSystemPrompt: "Be concise.",
        disable: { askUser: true, subagents: true }
      })
    ).toContain("Be concise.")
    expect(AntigravityAgent.thoughtLevelFor("minimal", ["low", "high"])).toBe("low")
    expect(AntigravityAgent.thoughtLevelFor("minimal", ["none", "minimal"])).toBe("minimal")
    expect(AntigravityAgent.thoughtLevelFor("minimal")).toBe("none")
    expect(AntigravityAgent.thoughtLevelFor("medium", ["none", "xhigh"])).toBe("xhigh")
    expect(AntigravityAgent.thoughtLevelFor("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh")
    expect(AntigravityAgent.thoughtLevelFor("high", ["low", "high"])).toBe("high")
    expect(AntigravityAgent.thoughtLevelFor("high", ["low"])).toBe("low")
    expect(AntigravityAgent.thoughtLevelFor("max", ["low"])).toBe("low")
    expect(AntigravityAgent.thoughtLevelFor("minimal", ["max"])).toBe("max")
    expect(AntigravityAgent.thoughtLevelFor("high", ["standard"])).toBe("standard")
    expect(AntigravityAgent.priceForModel(AntigravityAgent.defaultPrices, "gemini-3.1-pro-minimal")).toEqual(
      AntigravityAgent.defaultPrices["gemini-3.1-pro"]
    )
    expect(AntigravityAgent.priceForModel({}, "constructor")).toBeUndefined()
    expect(AntigravityAgent.priceForModel({}, "toString-high")).toBeUndefined()
  })

  it("strips nesting markers and Claude credentials from session env", () => {
    const env = AntigravityAgent.sessionEnv(
      { CLAUDECODE: "1", CLAUDE_CODE_OAUTH_TOKEN: "secret", PATH: "/usr/bin" },
      { LAYER_VAR: "1" },
      { RUN_VAR: "2" }
    )
    expect(env["CLAUDECODE"]).toBeUndefined()
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined()
    expect("CLAUDE_CODE_OAUTH_TOKEN" in env).toBe(true)
    expect(env["LAYER_VAR"]).toBe("1")
    expect(env["RUN_VAR"]).toBe("2")

    // resolveHome preserves explicit removal (`{ HOME: undefined }` / `{ HOME: "" }`) and falls back to homedir() when host HOME is unset or empty
    expect(AntigravityAgent.resolveHome({ HOME: "/Users/alice" }, {})).toBe("/Users/alice")
    expect(AntigravityAgent.resolveHome({ HOME: "/Users/alice" }, { HOME: "/tmp/custom" })).toBe("/tmp/custom")
    expect(AntigravityAgent.resolveHome({ HOME: "/Users/alice" }, { HOME: undefined })).toBeUndefined()
    expect(AntigravityAgent.resolveHome({ HOME: "/Users/alice" }, { HOME: "" })).toBeUndefined()
    expect(AntigravityAgent.resolveHome({}, {})).toBeTruthy()
    expect(AntigravityAgent.resolveHome({ HOME: "" }, {})).toBeTruthy()
  })

  it.live("does not import host HOME config when SessionOptions.env explicitly unsets HOME", () =>
    Effect.gen(function*() {
      const fakeHome = mkdtempSync(join(tmpRoot, "ea-agy-unset-home-"))
      try {
        const realConfig = join(fakeHome, ".gemini", "config")
        mkdirSync(realConfig, { recursive: true })
        writeFileSync(join(realConfig, "hooks.json"), JSON.stringify({ "host-hook": { Stop: [] } }))

        let capturedGeminiDir = ""
        const baseLayer = AntigravityReplay.layer([
          ...initFrames,
          {
            dir: "out",
            msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: fakeHome, mcpServers: [] } }
          },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "sess-no-home" } } }
        ])
        const spyAcp = Layer.effect(
          AntigravityAcp.AntigravityAcp,
          Effect.gen(function*() {
            const inner = yield* AntigravityAcp.AntigravityAcp
            return AntigravityAcp.AntigravityAcp.of({
              ...inner,
              connect: (opts) => {
                const idx = (opts.args ?? []).indexOf("--gemini-dir")
                if (idx >= 0) capturedGeminiDir = opts.args?.[idx + 1] ?? ""
                return inner.connect(opts)
              }
            })
          })
        ).pipe(Layer.provide(baseLayer))

        const layer = AntigravityAgent.layer({ env: { HOME: fakeHome } }).pipe(
          Layer.provide(spyAcp),
          Layer.provide(NodeServices.layer)
        )

        yield* Effect.gen(function*() {
          yield* (yield* Agent).open({ cwd: fakeHome, env: { HOME: undefined } })
          expect(capturedGeminiDir).not.toBe("")
          expect(existsSync(join(capturedGeminiDir, "antigravity-cli"))).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(layer))
      } finally {
        rmSync(fakeHome, { recursive: true, force: true })
      }
    }))

  it.live("preserves requested sessionId when session/resume returns {}", () =>
    Effect.gen(function*() {
      const requestedId = SessionId.make("sess-resume-empty-resp")
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/resume",
            params: { sessionId: requestedId, cwd: "/tmp", mcpServers: [] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId: requestedId, prompt: [{ type: "text", text: "continue" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: requestedId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m1",
                content: { type: "text", text: "resumed ok" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", resume: requestedId })
        expect(session.sessionId).toBe(requestedId)
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        const done = yield* session.turn("continue")
        expect(done.finalText).toBe("resumed ok")
        for (let i = 0; i < 100 && !events.some((e) => e._tag === "TurnEnded"); i++) yield* Effect.sleep("1 millis")
        const started = events.find((e) => e._tag === "TurnStarted")
        expect(started?._tag === "TurnStarted" && started.raw).toMatchObject({ sessionId: requestedId })
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("fails steer and omits MessageLanded when ACP rejects concurrent prompt while original turn succeeds", () =>
    Effect.gen(function*() {
      const sessionId = "sess-steer-reject"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "slow work" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "c1",
                name: "run_command",
                title: "sleep 1",
                status: "in_progress"
              }
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "bad steer" }] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, error: { code: -32600, message: "concurrent prompt rejected" } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m1",
                content: { type: "text", text: "original done" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)

        const turnFiber = yield* session.turn("slow work").pipe(Effect.forkScoped)
        for (let i = 0; i < 200 && !events.some((e) => e._tag === "ToolCall"); i++) yield* Effect.sleep("1 millis")

        const steerExit = yield* session.steer("bad steer").pipe(Effect.exit)
        expect(failureOf(steerExit)?._tag).toBe("AgentError")

        const done = yield* Fiber.join(turnFiber)
        expect(done.finalText).toBe("original done")
        for (let i = 0; i < 200 && !events.some((e) => e._tag === "TurnEnded"); i++) yield* Effect.sleep("1 millis")
        // Only the original prompt's MessageLanded was emitted (not the rejected steer)
        expect(events.filter((e) => e._tag === "MessageLanded")).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("reconciles partial mid-turn usage with final prompt usage and stops queued turns at spendCapUsd", () =>
    Effect.gen(function*() {
      const sessionId = "sess-partial-cap"
      let promptCalls = 0
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        // Mid-turn partial usage: 100 tokens -> $0.10 (below $0.50 cap)
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "token_usage", inputTokens: 100, outputTokens: 0 } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "c1",
                name: "read_file",
                title: "read",
                status: "in_progress"
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" } }
          }
        },
        // Final turn total: 1000 tokens -> $1.00 (crosses $0.50 cap!)
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 0 } }
          }
        }
      ]
      const baseReplay = AntigravityReplay.layer(frames)
      const spyAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) =>
              Effect.map(inner.connect(opts), (conn) => ({
                ...conn,
                request: ((method, params) => {
                  if (method === "session/prompt") promptCalls++
                  return conn.request(method, params)
                }) as typeof conn.request
              }))
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = Layer.merge(
        AntigravityAgent.layer().pipe(Layer.provide(spyAcp), Layer.provide(NodeServices.layer)),
        // $1,000 per 1M tokens -> 100 tokens = $0.10, 1000 tokens = $1.00
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )

      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)

        const firstFiber = yield* session.turn("first").pipe(Effect.exit, Effect.forkScoped)
        const secondFiber = yield* session.turn("second").pipe(Effect.exit, Effect.forkScoped)

        const firstExit = yield* Fiber.join(firstFiber)
        const secondExit = yield* Fiber.join(secondFiber)

        expect(failureOf(firstExit)?._tag).toBe("SpendCapReached")
        expect(failureOf(secondExit)?._tag).toBe("SpendCapReached")
        // Queued second turn must never be sent to ACP
        expect(promptCalls).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("closes hook relay socket and temp --gemini-dir on session.end while parent scope stays live", () =>
    Effect.gen(function*() {
      let geminiDir = ""
      let socketPath = ""
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "sess-end-cleanup" } } },
        {
          dir: "out",
          msg: { jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: "sess-end-cleanup" } }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } }
      ]
      const baseReplay = AntigravityReplay.layer(frames)
      const spyAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) => {
              const idx = (opts.args ?? []).indexOf("--gemini-dir")
              if (idx >= 0) geminiDir = opts.args?.[idx + 1] ?? ""
              socketPath = opts.env?.[Hooks.socketVariable] ?? ""
              return inner.connect(opts)
            }
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = AntigravityAgent.layer().pipe(Layer.provide(spyAcp), Layer.provide(NodeServices.layer))

      // Parent scope stays open past `session.end`
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({
          cwd: "/tmp",
          mcpServers: { probe: { type: "http", url: "http://127.0.0.1:1/mcp" } }
        })
        expect(geminiDir).not.toBe("")
        expect(socketPath).not.toBe("")
        expect(existsSync(geminiDir)).toBe(true)
        expect(existsSync(socketPath)).toBe(true)

        yield* session.end

        // Both temp --gemini-dir and relay socket must already be cleaned up while parent scope is live
        expect(existsSync(geminiDir)).toBe(false)
        expect(existsSync(socketPath)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("history paginates session/list, surfaces list RPC errors, and ignores foreign session updates", () =>
    Effect.gen(function*() {
      const targetId = SessionId.make("sess-page-2")
      const otherId = "sess-child-other"

      // 1. Empty session found on page 2 + foreign session update ignored
      const page2Frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: otherId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "x1",
                content: { type: "text", text: "leaked child text" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: { jsonrpc: "2.0", id: 3, result: { sessions: [{ sessionId: "sess-page-1" }], nextCursor: "cursor-2" } }
        },
        { dir: "out", msg: { jsonrpc: "2.0", id: 4, method: "session/list", params: { cursor: "cursor-2" } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: { sessions: [{ sessionId: targetId }] } } }
      ]
      const page2Events = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(page2Frames)),
            Layer.provide(NodeServices.layer)
          )
        )
      )
      expect(page2Events).toEqual([])

      // 2. session/list RPC failure is surfaced as AgentError (not SessionNotFound)
      const listFailFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/list", params: {} } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "backend unavailable" } } }
      ]
      const listFailExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(listFailFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(listFailExit)?._tag).toBe("AgentError")

      // 3. Foreign session updates do not pollute a non-empty transcript
      const mixedFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: targetId,
              update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "hello" } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: otherId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "foreign",
                content: { type: "text", text: "wrong session" }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: targetId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "a1",
                content: { type: "text", text: "right session" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } }
      ]
      const mixedEvents = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(mixedFrames)),
            Layer.provide(NodeServices.layer)
          )
        )
      )
      const texts = mixedEvents.flatMap((e) => (e._tag === "Text" ? [e.text] : []))
      expect(texts).toEqual(["right session"])

      // 4. Cyclic pagination cursor is surfaced as AgentError (not SessionNotFound)
      const cyclicFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: { jsonrpc: "2.0", id: 3, result: { sessions: [{ sessionId: "sess-a" }], nextCursor: "loop-1" } }
        },
        { dir: "out", msg: { jsonrpc: "2.0", id: 4, method: "session/list", params: { cursor: "loop-1" } } },
        {
          dir: "in",
          msg: { jsonrpc: "2.0", id: 4, result: { sessions: [{ sessionId: "sess-b" }], nextCursor: "loop-1" } }
        }
      ]
      const cyclicExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(cyclicFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(cyclicExit)?._tag).toBe("AgentError")

      // 5. A session/load with a thought-only update for targetId proves existence without calling session/list
      const thoughtOnlyFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: targetId,
              update: {
                sessionUpdate: "agent_thought_chunk",
                messageId: "t1",
                content: { type: "text", text: "thinking" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } }
      ]
      const thoughtOnlyEvents = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(thoughtOnlyFrames)),
            Layer.provide(NodeServices.layer)
          )
        )
      )
      expect(thoughtOnlyEvents).toEqual([])

      // 6. Unreadable session storage (-32603 "failed to read session: permission denied") is AgentError, not SessionNotFound
      const unreadableFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "failed to read session: permission denied" } }
        }
      ]
      const unreadableHistoryExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(unreadableFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(unreadableHistoryExit)?._tag).toBe("AgentError")

      const unreadableResumeFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/resume",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "failed to read session: permission denied" } }
        }
      ]
      const unreadableResumeExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).open({ cwd: "/tmp", resume: targetId })
      }).pipe(
        Effect.scoped,
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(unreadableResumeFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(unreadableResumeExit)?._tag).toBe("AgentError")
    }))

  it.live("completes session.end after a stale steer rejection while endRequested is set", () =>
    Effect.gen(function*() {
      const sessionId = "sess-end-stale-steer"
      const prompt2Gate = Deferred.makeUnsafe<void>()
      const prompt1Done = Deferred.makeUnsafe<void>()
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "c1",
                name: "run_command",
                title: "work",
                status: "in_progress"
              }
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "late steer" }] }
          }
        },
        // Primary prompt finishes first, then steer fails as stale
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, error: { code: -32600, message: "no active turn" } } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 5, method: "session/close", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 5, result: {} } }
      ]
      let promptSeq = 0
      const baseReplay = AntigravityReplay.layer(frames)
      const gatedAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) =>
              Effect.map(inner.connect(opts), (conn) => ({
                ...conn,
                request: ((method, params) => {
                  if (method === "session/prompt") {
                    const n = ++promptSeq
                    if (n === 1) {
                      return conn.request(method, params).pipe(
                        Effect.tap(() => Deferred.succeed(prompt1Done, undefined))
                      )
                    }
                    if (n === 2) {
                      return Deferred.await(prompt2Gate).pipe(Effect.andThen(conn.request(method, params)))
                    }
                  }
                  return conn.request(method, params)
                }) as typeof conn.request
              }))
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = AntigravityAgent.layer().pipe(Layer.provide(gatedAcp), Layer.provide(NodeServices.layer))
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)

        const turn1 = yield* session.turn("first").pipe(Effect.forkScoped)
        for (let i = 0; i < 200 && !events.some((e) => e._tag === "ToolCall"); i++) yield* Effect.sleep("1 millis")

        // Start steer (held at prompt2Gate), then call end while steer is pending
        const steerFiber = yield* session.steer("late steer").pipe(Effect.exit, Effect.forkScoped)
        yield* Effect.sleep("10 millis")
        const endFiber = yield* session.end.pipe(Effect.forkScoped)
        yield* Effect.sleep("10 millis")

        // Release the steer RPC so prompt 1 completes and steer fails with "no active turn"
        yield* Deferred.succeed(prompt2Gate, undefined)
        yield* Deferred.await(prompt1Done)

        // Both end and turn1 must complete without hanging, and steer fails SessionClosed
        yield* Fiber.join(turn1)
        const steerExit = yield* Fiber.join(steerFiber)
        expect(failureOf(steerExit)?._tag).toBe("SessionClosed")
        yield* Fiber.join(endFiber)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("interrupting an end waiter does not abort queued turns and still cleans up after draining", () =>
    Effect.gen(function*() {
      const sessionId = "sess-interrupt-end"
      const releaseTurn1 = Deferred.makeUnsafe<void>()
      let geminiDir = ""
      let socketPath = ""
      let promptSeq = 0
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "one" } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", messageId: "a2", content: { type: "text", text: "two" } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 5, method: "session/close", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 5, result: {} } }
      ]
      const baseReplay = AntigravityReplay.layer(frames)
      const gatedAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) => {
              const idx = (opts.args ?? []).indexOf("--gemini-dir")
              if (idx >= 0) geminiDir = opts.args?.[idx + 1] ?? ""
              socketPath = opts.env?.[Hooks.socketVariable] ?? ""
              return Effect.map(inner.connect(opts), (conn) => ({
                ...conn,
                request: ((method, params) => {
                  if (method === "session/prompt" && ++promptSeq === 1) {
                    return Deferred.await(releaseTurn1).pipe(Effect.andThen(conn.request(method, params)))
                  }
                  return conn.request(method, params)
                }) as typeof conn.request
              }))
            }
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = AntigravityAgent.layer().pipe(Layer.provide(gatedAcp), Layer.provide(NodeServices.layer))
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({
          cwd: "/tmp",
          mcpServers: { probe: { type: "http", url: "http://127.0.0.1:1/mcp" } }
        })
        const turn1 = yield* session.turn("first").pipe(Effect.forkScoped)
        const turn2 = yield* session.turn("second").pipe(Effect.forkScoped)
        yield* Effect.sleep("10 millis")

        // Start end, then interrupt the end waiter while turn 1 is still running and turn 2 is queued
        const endWaiter = yield* session.end.pipe(Effect.forkScoped)
        yield* Effect.sleep("10 millis")
        yield* Fiber.interrupt(endWaiter)

        // Scope must still be live and turn 2 must still run to completion
        expect(existsSync(geminiDir)).toBe(true)
        yield* Deferred.succeed(releaseTurn1, undefined)

        const done1 = yield* Fiber.join(turn1)
        const done2 = yield* Fiber.join(turn2)
        expect(done1.finalText).toBe("one")
        expect(done2.finalText).toBe("two")

        // Awaiting end now observes cleanup completed while parent scope is still open
        yield* session.end
        expect(existsSync(geminiDir)).toBe(false)
        expect(existsSync(socketPath)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("estimates incremental token spend after a prior USD report so later turns still enforce spendCapUsd", () =>
    Effect.gen(function*() {
      const sessionId = "sess-stale-usd-cap"
      let promptCalls = 0
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        // Turn 1: reports $0.05 USD at 100 cumulative input tokens (under $0.50 cap)
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.05, currency: "USD" },
                cumulativeUsage: { inputTokens: 100, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 0 } }
          }
        },
        // Turn 2: only reports tokens (1000 input tokens = $1.00 delta -> total $1.05 > $0.50 cap), no USD cost update
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 0 } }
          }
        }
      ]
      const baseReplay = AntigravityReplay.layer(frames)
      const spyAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) =>
              Effect.map(inner.connect(opts), (conn) => ({
                ...conn,
                request: ((method, params) => {
                  if (method === "session/prompt") promptCalls++
                  return conn.request(method, params)
                }) as typeof conn.request
              }))
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = Layer.merge(
        AntigravityAgent.layer().pipe(Layer.provide(spyAcp), Layer.provide(NodeServices.layer)),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )

      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        yield* session.turn("first")
        const turn2Fiber = yield* session.turn("second").pipe(Effect.exit, Effect.forkScoped)
        const turn3Fiber = yield* session.turn("third").pipe(Effect.exit, Effect.forkScoped)
        const turn2Exit = yield* Fiber.join(turn2Fiber)
        const turn3Exit = yield* Fiber.join(turn3Fiber)
        expect(failureOf(turn2Exit)?._tag).toBe("SpendCapReached")
        expect(failureOf(turn3Exit)?._tag).toBe("SpendCapReached")
        expect(promptCalls).toBe(2)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("fails the turn with AgentFailed without stranding the actor when session/prompt returns null", () =>
    Effect.gen(function*() {
      const sessionId = "sess-invalid-prompt-result"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "boom" }] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: null } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: {} } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const exit = yield* session.turn("boom").pipe(Effect.exit)
        expect(failureOf(exit)?._tag).toBe("AgentFailed")
        // Actor is still healthy and session.end completes cleanly
        yield* session.end
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("session.end waits for all session finalizers even when parent scope closes concurrently", () =>
    Effect.gen(function*() {
      const sessionId = "sess-end-latch"
      const finalizerEntered = Deferred.makeUnsafe<void>()
      const releaseFinalizer = Deferred.makeUnsafe<void>()
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } }
      ]
      const baseReplay = AntigravityReplay.layer(frames)
      const latchedAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) =>
              Effect.gen(function*() {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(finalizerEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseFinalizer)))
                )
                return yield* inner.connect(opts)
              })
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = AntigravityAgent.layer().pipe(Layer.provide(latchedAcp), Layer.provide(NodeServices.layer))
      yield* Effect.gen(function*() {
        const parentScope = yield* Scope.make()
        const session = yield* (yield* Agent).open({ cwd: "/tmp" }).pipe(Scope.provide(parentScope))

        // Start closing parent scope and calling session.end concurrently
        let endDone = false
        const closeParentFiber = yield* Scope.close(parentScope, Exit.void).pipe(Effect.forkScoped)
        const endFiber = yield* session.end.pipe(
          Effect.ensuring(Effect.sync(() => {
            endDone = true
          })),
          Effect.forkScoped
        )

        // Finalizer is entered and held behind the latch; session.end must NOT have returned yet
        yield* Deferred.await(finalizerEntered)
        yield* Effect.sleep("20 millis")
        expect(endDone).toBe(false)

        // Releasing the finalizer latch allows both parent close and session.end to finish
        yield* Deferred.succeed(releaseFinalizer, undefined)
        yield* Fiber.join(closeParentFiber)
        yield* Fiber.join(endFiber)
        expect(endDone).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("does not double-charge a turn after a cost-only USD update while still enforcing spendCapUsd on later turns", () =>
    Effect.gen(function*() {
      const sessionId = "sess-cost-only-no-double"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        // Turn 1: cost-only USD report ($0.40) arrives before token counts; final usage is 400 tokens ($0.40).
        // Under a $0.50 cap, turn 1 must SUCCEED (cost is $0.40, NOT $0.80).
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            result: { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 0 } }
          }
        },
        // Turn 2: 200 more tokens ($0.20) with no new USD report -> $0.40 + $0.20 = $0.60 >= $0.50 cap.
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const layer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(frames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )

      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        const done1 = yield* session.turn("first")
        expect(done1._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(layer))

      // Same scenario when a separate `token_usage` notification arrives BEFORE `PromptResponse`
      // (tested both with and without `usage` in the final `PromptResponse`)
      for (const includeFinalUsage of [false, true]) {
        const streamedFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
          ...initFrames,
          {
            dir: "out",
            msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 2,
              result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
            }
          },
          {
            dir: "out",
            msg: {
              jsonrpc: "2.0",
              id: 3,
              method: "session/prompt",
              params: { sessionId, prompt: [{ type: "text", text: "first" }] }
            }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
            }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId, update: { sessionUpdate: "token_usage", inputTokens: 400, outputTokens: 0 } }
            }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 3,
              result: includeFinalUsage
                ? { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 0 } }
                : { stopReason: "end_turn" }
            }
          },
          {
            dir: "out",
            msg: {
              jsonrpc: "2.0",
              id: 4,
              method: "session/prompt",
              params: { sessionId, prompt: [{ type: "text", text: "second" }] }
            }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 4,
              result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
            }
          }
        ]
        const streamedLayer = Layer.merge(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(streamedFrames)),
            Layer.provide(NodeServices.layer)
          ),
          Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
          const done1 = yield* session.turn("first")
          expect(done1._tag).toBe("Succeeded")
          const exit2 = yield* session.turn("second").pipe(Effect.exit)
          expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
        }).pipe(Effect.scoped, Effect.provide(streamedLayer))
      }

      // Same scenario when a cost-only USD update is followed by a same-turn `usage_update` with `cumulativeUsage` and no `cost`
      const cumulativeFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const cumulativeLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(cumulativeFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        const done1 = yield* session.turn("first")
        expect(done1._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(cumulativeLayer))

      // Second cumulative snapshot in the SAME turn after pairing a cost-only report must price the delta and trip the cap
      const twoSnapshotsSameTurn: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        // Snapshot 1 pairs the $0.40 report at 400 tokens ($0.40 < $0.50)
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        // Snapshot 2 in the SAME turn rises to 600 tokens (+$0.20 -> $0.60 >= $0.50 cap) -> triggers session/cancel
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "out", msg: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } } }
      ]
      const sameTurnCapLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(twoSnapshotsSameTurn)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        const exit1 = yield* session.turn("first").pipe(Effect.exit)
        expect(failureOf(exit1)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(sameTurnCapLayer))

      // Reverse order: 400-token snapshot BEFORE $0.40 cost-only report, then 600-token snapshot in the same turn -> trips $0.50 cap
      const reverseOrderSameTurn: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        // Snapshot 1 arrives first (400 tokens -> $0.40 < $0.50)
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        // Cost-only report arrives second ($0.40), already covered by the 400-token baseline
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        // Snapshot 2 rises to 600 tokens (+$0.20 -> $0.60 >= $0.50 cap) -> triggers session/cancel
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "out", msg: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } } }
      ]
      const reverseCapLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(reverseOrderSameTurn)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        const exit1 = yield* session.turn("first").pipe(Effect.exit)
        expect(failureOf(exit1)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(reverseCapLayer))

      // Two cost-first pairs in one turn ($0.40 -> 400 tokens, then $0.60 -> 600 tokens) under a $0.70 cap must NOT double-charge
      const twoCostFirstPairs: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.6, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const twoPairsLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(twoCostFirstPairs)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.7 })
        const done1 = yield* session.turn("first")
        expect(done1._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(twoPairsLayer))

      // Duplicate 400-token snapshot between the two cost-first pairs must NOT advance usageVersion or double-charge
      const duplicateSnapshotPairs: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        // Duplicate 400-token snapshot: no counter changed
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.6, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const duplicatePairsLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(duplicateSnapshotPairs)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.7 })
        const done1 = yield* session.turn("first")
        expect(done1._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(duplicatePairsLayer))

      // Duplicate 400-token snapshot AFTER $0.60 (including thoughtTokens: 0 changing null -> 0, and a zero-token delta)
      // must NOT consume the pending $0.60 report
      const duplicateAfterSecondCost: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.4, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400, outputTokens: 0 } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.6, currency: "USD" } } }
          }
        },
        // Duplicate 400-token snapshot with thoughtTokens: 0 and zero-token delta arrive AFTER $0.60 -> neither may consume $0.60
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cumulativeUsage: { inputTokens: 400, outputTokens: 0, thoughtTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "token_usage", inputTokens: 0, outputTokens: 0 } }
          }
        },
        // Real 600-token snapshot pairs with $0.60 -> spend stays $0.60 < $0.70
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const duplicateAfterCostLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(duplicateAfterSecondCost)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.7 })
        const done1 = yield* session.turn("first")
        expect(done1._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(duplicateAfterCostLayer))

      // Prior turn's usage (400 tokens, no cost report) + zero-token delta in turn 2 must NOT consume turn 2's $0.60 cost report
      const priorTurnNoCostFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        // Turn 1 finishes with 400 tokens and no cost report
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            result: { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 0 } }
          }
        },
        // Turn 2: zero-token delta, then $0.60 cost-only report, then 600 cumulative tokens -> spend is $0.60 < $0.70
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "token_usage", inputTokens: 0, outputTokens: 0 } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.6, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } } },
        // Turn 3: +200 tokens ($0.20) -> $0.80 >= $0.70 cap
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "third" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const priorTurnNoCostLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(priorTurnNoCostFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.7 })
        expect((yield* session.turn("first"))._tag).toBe("Succeeded")
        expect((yield* session.turn("second"))._tag).toBe("Succeeded")
        const exit3 = yield* session.turn("third").pipe(Effect.exit)
        expect(failureOf(exit3)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(priorTurnNoCostLayer))

      // Partial cumulative snapshots ({ inputTokens: 400 } then { outputTokens: 200 }) preserve omitted counters and trip $0.50 cap
      const partialCumulativeFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400 } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cumulativeUsage: { outputTokens: 200 } } }
          }
        },
        { dir: "out", msg: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } } }
      ]
      const partialCumulativeLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(partialCumulativeFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        const exit1 = yield* session.turn("first").pipe(Effect.exit)
        expect(failureOf(exit1)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(partialCumulativeLayer))

      // Negative token counts on turn 2 must NOT reduce turn 1's accrued spend or delay spendCapUsd
      const negativeUsageFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        // Turn 1: 400 tokens ($0.40 < $0.50 cap)
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            result: { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 0 } }
          }
        },
        // Turn 2: negative final usage must clamp to 0 and NOT subtract from turn 1's $0.40
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: -200, outputTokens: -50 } }
          }
        },
        // Turn 3: 200 tokens ($0.20) -> $0.60 >= $0.50 cap!
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "third" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const negativeUsageLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(negativeUsageFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        expect((yield* session.turn("first"))._tag).toBe("Succeeded")
        expect((yield* session.turn("second"))._tag).toBe("Succeeded")
        const exit3 = yield* session.turn("third").pipe(Effect.exit)
        expect(failureOf(exit3)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(negativeUsageLayer))

      // Stale regressing cumulative USD report ($0.10 @ 100 after $0.40 @ 400) must NOT lower spend baseline
      const staleCostFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        // Turn 1: $0.40 at 400 cumulative tokens (< $0.50 cap)
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.4, currency: "USD" },
                cumulativeUsage: { inputTokens: 400, outputTokens: 0 }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        // Turn 2: stale older snapshot ($0.10 at 100 tokens) must be ignored
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.1, currency: "USD" },
                cumulativeUsage: { inputTokens: 100, outputTokens: 0 }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } } },
        // Turn 3: +200 tokens ($0.20) -> $0.40 + $0.20 = $0.60 >= $0.50 cap!
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "third" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 0 } }
          }
        }
      ]
      const staleCostLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(staleCostFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
        expect((yield* session.turn("first"))._tag).toBe("Succeeded")
        expect((yield* session.turn("second"))._tag).toBe("Succeeded")
        const exit3 = yield* session.turn("third").pipe(Effect.exit)
        expect(failureOf(exit3)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(staleCostLayer))

      // Delayed USD report ($0.50 @ 500 after usage-only @ 600) must anchor baseline to 500 (not 600),
      // so a subsequent usage-only @ 700 reaches $0.70 >= $0.65 cap and cancels the turn.
      const delayedCostFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.4, currency: "USD" },
                cumulativeUsage: { inputTokens: 400, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.5, currency: "USD" },
                cumulativeUsage: { inputTokens: 500, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 700, outputTokens: 0 } }
            }
          }
        },
        { dir: "out", msg: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } } }
      ]
      const delayedCostLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(delayedCostFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.65 })
        const exit1 = yield* session.turn("first").pipe(Effect.exit)
        expect(failureOf(exit1)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(delayedCostLayer))

      // Delayed equal-USD report ($0.40 @ 500 after $0.40 @ 400 and usage-only @ 600) advances report coverage to 500,
      // so usage-only @ 700 estimates $0.60 (< $0.65 cap -> Succeeded) instead of falsely tripping at $0.70.
      const delayedSameCostFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.4, currency: "USD" },
                cumulativeUsage: { inputTokens: 400, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.4, currency: "USD" },
                cumulativeUsage: { inputTokens: 500, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 700, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 0 } }
          }
        }
      ]
      const delayedSameCostLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(delayedSameCostFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.65 })
        expect((yield* session.turn("first"))._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(delayedSameCostLayer))

      // Delayed stale USD report ($0.45 @ 450) arriving after a $0.60 cost-only report must NOT pair 450 with $0.60;
      // usage-only @ 600 pairs with $0.60 (< $0.70 cap -> Succeeded), and Turn 2 (+100 -> $0.70) trips SpendCapReached.
      const staleAfterCostOnlyFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.4, currency: "USD" },
                cumulativeUsage: { inputTokens: 400, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.6, currency: "USD" } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                cost: { amount: 0.45, currency: "USD" },
                cumulativeUsage: { inputTokens: 450, outputTokens: 0 }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 0 } }
          }
        }
      ]
      const staleAfterCostOnlyLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(staleAfterCostOnlyFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        // Use a tight $0.62 cap so an intermediate stale $0.45 @ 450 spike ($0.65) would falsely trip Turn 1
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.62 })
        expect((yield* session.turn("first"))._tag).toBe("Succeeded")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(staleAfterCostOnlyLayer))

      // Failed turn after a $0.60 cost-only report must seal its baseline so Turn 2 (+100 tokens -> $0.70) trips $0.62 cap
      const costOnlyThenErrorFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.6, currency: "USD" } } }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "transient model failure" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "second" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 0 } }
          }
        }
      ]
      const costOnlyThenErrorLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(costOnlyThenErrorFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.62 })
        const exit1 = yield* session.turn("first").pipe(Effect.exit)
        expect(failureOf(exit1)?._tag).toBe("AgentFailed")
        const exit2 = yield* session.turn("second").pipe(Effect.exit)
        expect(failureOf(exit2)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(costOnlyThenErrorLayer))
    }))

  it.live("updates effective combined model slug after effort change for SessionStarted and pricing", () =>
    Effect.gen(function*() {
      const sessionId = "sess-effort-price"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: {
              sessionId,
              models: {
                availableModels: [
                  { modelId: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
                  { modelId: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" }
                ],
                currentModelId: "gemini-3.1-pro-low"
              },
              configOptions: [
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select",
                  currentValue: "low",
                  options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }]
                }
              ]
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/set_config_option",
            params: { sessionId, configId: "thought_level", value: "high" }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "go" }] }
          }
        },
        // 600 tokens: $0.06 at -low rate ($100/M), $0.60 at -high rate ($1000/M) -> must trip $0.50 cap!
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 600, outputTokens: 0 } }
          }
        }
      ]
      const layer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(frames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, {
          "gemini-3.1-pro-low": { input: 100, output: 100 },
          "gemini-3.1-pro-high": { input: 1000, output: 1000 }
        })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", effort: "high", spendCapUsd: 0.5 })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        const exit = yield* session.turn("go").pipe(Effect.exit)
        expect(failureOf(exit)?._tag).toBe("SpendCapReached")
        for (let i = 0; i < 100 && !events.some((e) => e._tag === "SessionStarted"); i++) {
          yield* Effect.sleep("1 millis")
        }
        expect(events[0]).toMatchObject({ _tag: "SessionStarted", model: "gemini-3.1-pro-high" })
      }).pipe(Effect.scoped, Effect.provide(layer))

      // Explicit base model + effort: "max" falling back to server-supported "high" when only "-high" is priced
      const fallbackFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: {
              sessionId,
              models: {
                availableModels: [{ modelId: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" }],
                currentModelId: "gemini-3.1-pro-low"
              },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-3.1-pro",
                  options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }]
                },
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select",
                  currentValue: "low",
                  options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }]
                }
              ]
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/set_config_option",
            params: { sessionId, configId: "model", value: "gemini-3.1-pro" }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/set_config_option",
            params: { sessionId, configId: "thought_level", value: "high" }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: {} } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "go" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 5,
            result: { stopReason: "end_turn", usage: { inputTokens: 600, outputTokens: 0 } }
          }
        }
      ]
      const fallbackLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(fallbackFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, { "gemini-3.1-pro-high": { input: 1000, output: 1000 } })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({
          cwd: "/tmp",
          model: "gemini-3.1-pro",
          effort: "max",
          spendCapUsd: 0.5
        })
        const exit = yield* session.turn("go").pipe(Effect.exit)
        expect(failureOf(exit)?._tag).toBe("SpendCapReached")
      }).pipe(Effect.scoped, Effect.provide(fallbackLayer))

      // Explicit base model WITHOUT explicit effort when server defaults to `gemini-3.1-pro-high`:
      // (a) table with ONLY `-high` must not fail pre-connect; (b) table with cheaper base + dearer `-high` must use `-high`.
      for (
        const table of [
          { "gemini-3.1-pro-high": { input: 1000, output: 1000 } },
          { "gemini-3.1-pro": { input: 100, output: 100 }, "gemini-3.1-pro-high": { input: 1000, output: 1000 } }
        ]
      ) {
        const baseNoEffortFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
          ...initFrames,
          {
            dir: "out",
            msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 2,
              result: {
                sessionId,
                models: {
                  availableModels: [{ modelId: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" }],
                  currentModelId: "gemini-3.1-pro-high"
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-3.1-pro",
                    options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }]
                  },
                  {
                    id: "thought_level",
                    name: "Thinking Level",
                    category: "thought_level",
                    type: "select",
                    currentValue: "high",
                    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }]
                  }
                ]
              }
            }
          },
          {
            dir: "out",
            msg: {
              jsonrpc: "2.0",
              id: 3,
              method: "session/set_config_option",
              params: { sessionId, configId: "model", value: "gemini-3.1-pro" }
            }
          },
          { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } },
          {
            dir: "out",
            msg: {
              jsonrpc: "2.0",
              id: 4,
              method: "session/prompt",
              params: { sessionId, prompt: [{ type: "text", text: "go" }] }
            }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 4,
              result: { stopReason: "end_turn", usage: { inputTokens: 600, outputTokens: 0 } }
            }
          }
        ]
        const baseNoEffortLayer = Layer.merge(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(baseNoEffortFrames)),
            Layer.provide(NodeServices.layer)
          ),
          Layer.succeed(AntigravityAgent.AntigravityPricing, table)
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: "/tmp", model: "gemini-3.1-pro", spendCapUsd: 0.5 })
          const events: Array<AgentEvent> = []
          const stream = yield* session.subscribe
          yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
          const exit = yield* session.turn("go").pipe(Effect.exit)
          expect(failureOf(exit)?._tag).toBe("SpendCapReached")
          for (let i = 0; i < 100 && !events.some((e) => e._tag === "SessionStarted"); i++) {
            yield* Effect.sleep("1 millis")
          }
          expect(events[0]).toMatchObject({ _tag: "SessionStarted", model: "gemini-3.1-pro-high" })
        }).pipe(Effect.scoped, Effect.provide(baseNoEffortLayer))
      }

      // Config-only session (`models` absent) with `configOptions` reporting `gemini-3.1-pro` + `thought_level: "high"`:
      // must price with `gemini-3.1-pro-high` ($1,000/M -> $1.20 for 1200 tokens -> SpendCapReached) instead of cheaper base rate ($100/M).
      for (
        const table of [
          { "gemini-3.1-pro": { input: 100, output: 100 }, "gemini-3.1-pro-high": { input: 1000, output: 1000 } },
          { "gemini-3.1-pro-high": { input: 1000, output: 1000 } }
        ]
      ) {
        const configOnlyFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
          ...initFrames,
          {
            dir: "out",
            msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 2,
              result: {
                sessionId,
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-3.1-pro",
                    options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }]
                  },
                  {
                    id: "thought_level",
                    name: "Thinking Level",
                    category: "thought_level",
                    type: "select",
                    currentValue: "high",
                    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }]
                  }
                ]
              }
            }
          },
          {
            dir: "out",
            msg: {
              jsonrpc: "2.0",
              id: 3,
              method: "session/prompt",
              params: { sessionId, prompt: [{ type: "text", text: "go" }] }
            }
          },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 3,
              result: { stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 0 } }
            }
          }
        ]
        const configOnlyLayer = Layer.merge(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(configOnlyFrames)),
            Layer.provide(NodeServices.layer)
          ),
          Layer.succeed(AntigravityAgent.AntigravityPricing, table)
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: "/tmp", spendCapUsd: 0.5 })
          const exit = yield* session.turn("go").pipe(Effect.exit)
          expect(failureOf(exit)?._tag).toBe("SpendCapReached")
        }).pipe(Effect.scoped, Effect.provide(configOnlyLayer))
      }

      // Switching effort from an existing `-minimal` slug must strip `-minimal` (yielding `-high`, not `-minimal-high`)
      const fromMinimalFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: {
              sessionId,
              models: { availableModels: [], currentModelId: "gemini-3.1-pro-minimal" },
              configOptions: [
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select",
                  currentValue: "minimal",
                  options: [{ value: "minimal", name: "Minimal" }, { value: "high", name: "High" }]
                }
              ]
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/set_config_option",
            params: { sessionId, configId: "thought_level", value: "high" }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "go" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            result: { stopReason: "end_turn", usage: { inputTokens: 600, outputTokens: 0 } }
          }
        }
      ]
      const fromMinimalLayer = Layer.merge(
        AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(fromMinimalFrames)),
          Layer.provide(NodeServices.layer)
        ),
        Layer.succeed(AntigravityAgent.AntigravityPricing, {
          "gemini-3.1-pro": { input: 100, output: 100 },
          "gemini-3.1-pro-high": { input: 1000, output: 1000 }
        })
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", effort: "high", spendCapUsd: 0.5 })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        const exit = yield* session.turn("go").pipe(Effect.exit)
        expect(failureOf(exit)?._tag).toBe("SpendCapReached")
        for (let i = 0; i < 100 && !events.some((e) => e._tag === "SessionStarted"); i++) {
          yield* Effect.sleep("1 millis")
        }
        expect(events[0]).toMatchObject({ _tag: "SessionStarted", model: "gemini-3.1-pro-high" })
      }).pipe(Effect.scoped, Effect.provide(fromMinimalLayer))
    }))

  it.live("reconciles mid-turn and partial final usage in TurnEnded while preserving nullable reasoningTokens", () =>
    Effect.gen(function*() {
      const sessionId = "sess-reconcile-turn-usage"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "go" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cumulativeUsage: { inputTokens: 400 } } }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", usage: { outputTokens: 200 } } } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        yield* session.turn("go")
        for (let i = 0; i < 100 && !events.some((e) => e._tag === "TurnEnded"); i++) yield* Effect.sleep("1 millis")
        const ended = events.find((e) => e._tag === "TurnEnded")
        expect(ended?._tag === "TurnEnded" && ended.usage).toEqual({
          inputTokens: 400,
          cachedInputTokens: 0,
          outputTokens: 200,
          reasoningTokens: null
        })
      }).pipe(Effect.scoped, Effect.provide(layer))

      // Empty final `usage: {}` leaves TurnEnded.usage as null, whereas explicit `{ inputTokens: 0 }` records measured zero
      const emptyAndZeroFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "empty" }] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", usage: {} } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "zero" }] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 0 } } } }
      ]
      const emptyAndZeroLayer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(emptyAndZeroFrames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        yield* session.turn("empty")
        yield* session.turn("zero")
        for (let i = 0; i < 100 && events.filter((e) => e._tag === "TurnEnded").length < 2; i++) {
          yield* Effect.sleep("1 millis")
        }
        const ended = events.filter((e) => e._tag === "TurnEnded")
        expect(ended[0]?._tag === "TurnEnded" && ended[0].usage).toBeNull()
        expect(ended[1]?._tag === "TurnEnded" && ended[1].usage).toEqual({
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: null
        })
      }).pipe(Effect.scoped, Effect.provide(emptyAndZeroLayer))
    }))

  it.live(
    "emits MessageDropped when spendCapUsd drains queued messages so detached awaitMessage settles before end",
    () =>
      Effect.gen(function*() {
        const dir = mkdtempSync(join(tmpRoot, "ea-agy-drop-cap-"))
        try {
          const fakeAgy = join(dir, "fake-agy")
          const latchFile = join(dir, "release-turn-1")
          const script = [
            `#!/usr/bin/env sh`,
            `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
            `exec ${JSON.stringify(process.execPath)} -e '`,
            `const fs = require("node:fs");`,
            `const rl = require("node:readline").createInterface({ input: process.stdin });`,
            `rl.on("line", (line) => {`,
            `  const m = JSON.parse(line);`,
            `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");`,
            `  else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-drop-cap", models: { availableModels: [], currentModelId: "gemini-4-neon" } } }) + "\\n");`,
            `  else if (m.method === "session/close") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");`,
            `  else if (m.method === "session/prompt") {`,
            `    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-drop-cap", update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "read_file", title: "read", status: "in_progress" } } }) + "\\n");`,
            `    const timer = setInterval(() => {`,
            `      if (!fs.existsSync(${JSON.stringify(latchFile)})) return;`,
            `      clearInterval(timer);`,
            `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-drop-cap", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" } } }) + "\\n");`,
            `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 0 } } }) + "\\n");`,
            `    }, 10);`,
            `  }`,
            `});`,
            `'`
          ].join("\n")
          writeFileSync(fakeAgy, script)
          chmodSync(fakeAgy, 0o755)

          const layer = Layer.merge(
            DetachedAgent.layer({
              host,
              provider: "antigravity",
              dir,
              antigravity: { agyPath: fakeAgy }
            }).pipe(Layer.provide(NodeServices.layer)),
            Layer.succeed(AntigravityAgent.AntigravityPricing, { "*": { input: 1000, output: 1000 } })
          )
          yield* Effect.gen(function*() {
            const session = yield* (yield* Agent).open({ cwd: dir, spendCapUsd: 0.5 })
            if (!isDetached(session)) throw new Error("expected detached session")
            const events: Array<AgentEvent> = []
            const stream = yield* session.subscribe
            yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)

            yield* session.send("first")
            for (let i = 0; i < 500 && !events.some((e) => e._tag === "ToolCall"); i++) {
              yield* Effect.sleep("5 millis")
            }
            // Turn 1 is definitely active; second message queues and returns its MessageId
            const queuedId = yield* session.send("second")
            // Release turn 1 so it finishes over the $0.50 cap and drains queued messages
            writeFileSync(latchFile, "go")

            // Must settle BEFORE session.end via MessageDropped (no hang while session remains open)
            const awaitExit = yield* session.awaitMessage(queuedId).pipe(Effect.exit)
            expect(failureOf(awaitExit)?._tag).toBe("AgentError")
            for (let i = 0; i < 200 && !events.some((e) => e._tag === "MessageDropped"); i++) {
              yield* Effect.sleep("5 millis")
            }
            expect(events.some((e) => e._tag === "MessageDropped" && e.messageId === queuedId)).toBe(true)

            yield* session.end
          }).pipe(Effect.scoped, Effect.provide(layer))
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }),
    { timeout: 15_000 }
  )

  it.live("terminates the session cleanly if ACP closes stdout while staying alive", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpRoot, "ea-agy-stdout-eof-"))
      try {
        const fakeAgy = join(dir, "fake-agy")
        const script = [
          `#!/usr/bin/env sh`,
          `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
          `exec ${JSON.stringify(process.execPath)} -e '`,
          `const rl = require("node:readline").createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");`,
          `  else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-eof" } }) + "\\n");`,
          `  else if (m.method === "session/prompt") {`,
          `    require("node:fs").closeSync(1);`,
          `    setInterval(() => {}, 10000);`,
          `  }`,
          `});`,
          `'`
        ].join("\n")
        writeFileSync(fakeAgy, script)
        chmodSync(fakeAgy, 0o755)

        const layer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityAcp.layer({ agyPath: fakeAgy })),
          Layer.provide(NodeServices.layer)
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: dir })
          const exit = yield* session.turn("hi").pipe(Effect.exit)
          expect(failureOf(exit)?._tag).toBe("ProcessKilled")
          const endExit = yield* session.end.pipe(Effect.exit)
          expect(Exit.isFailure(endExit)).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(layer))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  it.live("handles out-of-range quota reset timestamps without crashing the actor", () =>
    Effect.gen(function*() {
      const sessionId = "sess-bad-reset-ts"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "hi" }] }
          }
        },
        {
          dir: "in",
          msg: { jsonrpc: "2.0", id: 3, error: { code: -32001, message: "quota exhausted", data: { resetsAt: 1e20 } } }
        },
        { dir: "out", msg: { jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: {} } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const exit = yield* session.turn("hi").pipe(Effect.exit)
        const err = failureOf(exit)
        expect(err?._tag).toBe("UsageLimited")
        expect(err?._tag === "UsageLimited" && err.resetsAt).toBeNull()
        yield* session.end
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("fails a pending prompt cleanly when ACP returns a malformed error payload", () =>
    Effect.gen(function*() {
      // Wire decoder must retain the request ID and normalize malformed `error` bodies
      const decoded = AntigravityAcp.decodeMessage(
        "{\"jsonrpc\":\"2.0\",\"id\":3,\"error\":{\"message\":\"missing code\"}}"
      )
      expect(Option.isSome(decoded)).toBe(true)
      if (Option.isSome(decoded)) {
        expect(decoded.value.id).toBe(3)
        expect(decoded.value.error?.code).toBe(-32603)
      }

      const sessionId = "sess-malformed-err"
      const jsonl = [
        JSON.stringify(initFrames[0]),
        JSON.stringify(initFrames[1]),
        JSON.stringify({
          dir: "out",
          msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }
        }),
        JSON.stringify({ dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } }),
        JSON.stringify({
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "hi" }] }
          }
        }),
        JSON.stringify({ dir: "in", msg: { jsonrpc: "2.0", id: 3, error: "broken error payload" } }),
        JSON.stringify({ dir: "out", msg: { jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId } } }),
        JSON.stringify({ dir: "in", msg: { jsonrpc: "2.0", id: 4, result: {} } })
      ].join("\n")

      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(jsonl)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const exit = yield* session.turn("hi").pipe(Effect.exit)
        expect(failureOf(exit)?._tag).toBe("AgentFailed")
        yield* session.end
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("ignores malformed usage_update notifications without crashing the actor", () =>
    Effect.gen(function*() {
      const sessionId = "sess-malformed-usage"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "hi" }] }
          }
        },
        // Missing currency, non-object cost, and non-object cumulativeUsage
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: { amount: 0.1 } } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", cost: "bad", cumulativeUsage: "bad" } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m1",
                content: { type: "text", text: "still alive" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: {} } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const done = yield* session.turn("hi")
        expect(done.finalText).toBe("still alive")
        yield* session.end
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("rejects malformed nested entries in session/list and session/new results with typed AgentError", () =>
    Effect.gen(function*() {
      const targetId = SessionId.make("sess-nested-bad")

      // 1. session/list containing `[null]`
      const badListFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/list", params: {} } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { sessions: [null] } } }
      ]
      const badListExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(badListFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(badListExit)?._tag).toBe("AgentError")

      // 2. session/new containing `configOptions: [null]`
      const badOpenFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "s1", configOptions: [null] } } }
      ]
      const badOpenExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).open({ cwd: "/tmp", model: "gemini-4-neon" })
      }).pipe(
        Effect.scoped,
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(badOpenFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(badOpenExit)?._tag).toBe("AgentError")
    }))

  it.effect(
    "rejects unsupported options (fork without resume, outputSchema, afterTool/beforeStop hooks, non-exact disable.tools, invalid mcpServers name)",
    () =>
      Effect.gen(function*() {
        const agent = yield* Agent
        const caps = yield* agent.capabilities
        expect(caps.hooks).toBe(false)
        expect(caps.refuseTool).toBe(true)

        const cases: ReadonlyArray<readonly [Parameters<Agent["Service"]["open"]>[0], RegExp]> = [
          [{ cwd: "/tmp", fork: true }, /fork:/],
          [{ cwd: "/tmp", outputSchema: { type: "object" } }, /outputSchema:/],
          [{ cwd: "/tmp", hooks: { afterTool: () => Effect.succeedNone } }, /afterTool/],
          [{ cwd: "/tmp", hooks: { beforeStop: () => Effect.succeedNone } }, /beforeStop/],
          [{ cwd: "/tmp", disable: { tools: [""] } }, /disable\.tools:.*non-empty/],
          [{ cwd: "/tmp", disable: { tools: ["   "] } }, /disable\.tools:.*non-empty/],
          [{ cwd: "/tmp", disable: { tools: [" run_command "] } }, /disable\.tools:.*whitespace/],
          [{ cwd: "/tmp", disable: { tools: ["run_*"] } }, /disable\.tools:.*exact tool names/],
          [{ cwd: "/tmp", disable: { tools: ["Bash(git push:*)"] } }, /disable\.tools:.*exact tool names/],
          [{ cwd: "/tmp", disable: { tools: ["Bash(git push"] } }, /disable\.tools:.*exact tool names/],
          [{ cwd: "/tmp", disable: { tools: ["Bash)"] } }, /disable\.tools:.*exact tool names/],
          [
            { cwd: "/tmp", mcpServers: { "bad/name": { type: "http" as const, url: "http://127.0.0.1:1/mcp" } } },
            /mcpServers:/
          ]
        ]
        for (const [opts, pattern] of cases) {
          const exit = yield* Effect.scoped(agent.open(opts)).pipe(Effect.exit)
          const err = failureOf(exit)
          expect(err?._tag).toBe("AgentError")
          expect(err?.message).toMatch(pattern)
        }
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(initFrames)),
            Layer.provide(NodeServices.layer)
          )
        )
      )
  )

  it.live(
    "accepts hooks.beforeTool locally and on detached sessions (rejecting afterTool/beforeStop and invalid disable.tools client-side)",
    () =>
      Effect.gen(function*() {
        const sessionId = "sess-before-tool"
        const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
          ...initFrames,
          {
            dir: "out",
            msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } }
          },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
          { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId } } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: {} } },
          { dir: "exit", exitCode: 0, signal: null }
        ]
        // Local open with beforeTool succeeds
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({
            cwd: "/tmp",
            hooks: { beforeTool: () => Effect.succeed(refuseTool("blocked")) }
          })
          expect(session.sessionId).toBe(sessionId)
          yield* session.end
        }).pipe(
          Effect.scoped,
          Effect.provide(
            AntigravityAgent.layer().pipe(
              Layer.provide(AntigravityReplay.layer(frames)),
              Layer.provide(NodeServices.layer)
            )
          )
        )

        // Detached open rejects non-exact disable.tools client-side before starting a host
        const deadHostDir = mkdtempSync(join(tmpRoot, "ea-agy-badtools-host-"))
        try {
          const deadHostLayer = DetachedAgent.layer({
            host: { command: "/nonexistent-host-command", args: [] },
            provider: "antigravity",
            dir: deadHostDir
          }).pipe(Layer.provide(NodeServices.layer))
          const badToolsExit = yield* Effect.gen(function*() {
            const hosts = yield* DetachedAgent.SessionHosts
            return yield* hosts.open({ cwd: "/tmp", disable: { tools: ["Bash(git push:*)"] } })
          }).pipe(Effect.scoped, Effect.provide(deadHostLayer), Effect.exit)
          const badToolsErr = failureOf(badToolsExit)
          expect(badToolsErr?._tag).toBe("AgentError")
          expect(badToolsErr?.message).toMatch(/disable\.tools:.*exact tool names/)
        } finally {
          rmSync(deadHostDir, { recursive: true, force: true })
        }

        // Detached open/attach with beforeTool succeeds and rejects afterTool/beforeStop
        const hostDir = mkdtempSync(join(tmpRoot, "ea-agy-hooks-host-"))
        const simpleFixture = join(import.meta.dirname, "fixtures", "antigravity", "simple.jsonl")
        try {
          const detachedLayer = DetachedAgent.layer({
            host,
            provider: "antigravity",
            replay: simpleFixture,
            dir: hostDir
          }).pipe(Layer.provide(NodeServices.layer))

          yield* Effect.gen(function*() {
            const hosts = yield* DetachedAgent.SessionHosts
            // Rejects afterTool on open
            const badOpen = yield* hosts.open({
              cwd: "/tmp/effect-agent-live/antigravity/work",
              hooks: { afterTool: () => Effect.succeedNone }
            }).pipe(Effect.exit)
            expect(failureOf(badOpen)?._tag).toBe("AgentError")
            expect(failureOf(badOpen)?.message).toMatch(/afterTool/)

            // Accepts beforeTool on open
            const session = yield* hosts.open({
              cwd: "/tmp/effect-agent-live/antigravity/work",
              hooks: { beforeTool: () => Effect.succeed(refuseTool("no push")) }
            })
            const info = yield* session.info
            expect(info.capabilities.hooks).toBe(false)
            expect(info.capabilities.refuseTool).toBe(true)

            // Attach with beforeTool succeeds; attach with beforeStop fails
            const attached = yield* hosts.attach(session.sessionId, {
              hooks: { beforeTool: () => Effect.succeedNone }
            })
            const badAttach = yield* hosts.attach(session.sessionId, {
              hooks: { beforeStop: () => Effect.succeedNone }
            }).pipe(Effect.exit)
            expect(failureOf(badAttach)?._tag).toBe("AgentError")
            expect(failureOf(badAttach)?.message).toMatch(/beforeStop/)

            yield* attached.detach
            yield* session.stop
          }).pipe(Effect.scoped, Effect.provide(detachedLayer))
        } finally {
          rmSync(hostDir, { recursive: true, force: true })
        }
      }),
    15_000
  )

  it.live("streams TextDelta and ThinkingDelta when SessionOptions.stream is enabled", () =>
    Effect.gen(function*() {
      const sessionId = "sess-stream"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: { sessionId, models: { availableModels: [], currentModelId: "gemini-4-neon-high" } }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "hi" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "hmm" } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "hi " } }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "a1",
                content: { type: "text", text: "world" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp", stream: { text: true, thinking: true } })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        const done = yield* session.turn("hi")
        expect(done.finalText).toBe("hi world")
        for (let i = 0; i < 100 && !events.some((e) => e._tag === "TurnEnded"); i++) yield* Effect.sleep("1 millis")
        expect(events.filter((e) => e._tag === "ThinkingDelta")).toEqual([
          expect.objectContaining({ _tag: "ThinkingDelta", key: "t1", text: "hmm" })
        ])
        expect(events.filter((e) => e._tag === "TextDelta")).toEqual([
          expect.objectContaining({ _tag: "TextDelta", key: "a1", text: "hi " }),
          expect.objectContaining({ _tag: "TextDelta", key: "a1", text: "world" })
        ])
        expect(events.filter((e) => e._tag === "Text")).toEqual([
          expect.objectContaining({ _tag: "Text", key: "a1", text: "hi world" })
        ])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("forks a session via session/fork and selects model and effort", () =>
    Effect.gen(function*() {
      const sourceId = SessionId.make("sess-orig")
      const forkedId = "sess-fork"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/fork",
            params: { sessionId: sourceId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            result: {
              sessionId: forkedId,
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-3.1-pro",
                  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }]
                },
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select",
                  currentValue: "low",
                  options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }]
                }
              ]
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/set_config_option",
            params: { sessionId: forkedId, configId: "model", value: "gemini-4-neon" }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            result: {
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-4-neon",
                  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }]
                },
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select",
                  currentValue: "low",
                  options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }]
                }
              ]
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/set_config_option",
            params: { sessionId: forkedId, configId: "thought_level", value: "high" }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: {} } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({
          cwd: "/tmp",
          resume: sourceId,
          fork: true,
          model: "gemini-4-neon",
          effort: "high"
        })
        expect(session.sessionId).toBe(forkedId)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("records mid-prompt process exit and settles truncated replays at EOF without hanging", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpRoot, "ea-agy-record-exit-"))
      try {
        const fakeAgy = join(dir, "fake-agy")
        const recordPath = join(dir, "recorded.jsonl")
        const script = [
          `#!/usr/bin/env sh`,
          `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
          `exec ${JSON.stringify(process.execPath)} -e '`,
          `const rl = require("node:readline").createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");`,
          `  else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-crash" } }) + "\\n");`,
          `  else if (m.method === "session/prompt") {`,
          `    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-crash", update: { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "halfway" } } } }) + "\\n", () => process.exit(137));`,
          `  }`,
          `});`,
          `'`
        ].join("\n")
        writeFileSync(fakeAgy, script)
        chmodSync(fakeAgy, 0o755)

        const liveLayer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityAcp.layer({ agyPath: fakeAgy, record: recordPath })),
          Layer.provide(NodeServices.layer)
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: dir })
          const exit = yield* session.turn("crash mid-turn").pipe(Effect.exit)
          const err = failureOf(exit)
          expect(err?._tag).toBe("ProcessKilled")
          expect(err?._tag === "ProcessKilled" && err.exitCode).toBe(137)
        }).pipe(Effect.scoped, Effect.provide(liveLayer))

        const recorded = readFileSync(recordPath, "utf8")
        const parsed = AntigravityReplay.parse(recorded)
        expect(parsed.at(-1)).toEqual({ dir: "exit", exitCode: 137, signal: null })

        // Replaying the recorded file fails cleanly with the recorded exit code
        const replayLayer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(recorded)),
          Layer.provide(NodeServices.layer)
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: dir })
          const exit = yield* session.turn("crash mid-turn").pipe(Effect.exit)
          const err = failureOf(exit)
          expect(err?._tag).toBe("ProcessKilled")
          expect(err?._tag === "ProcessKilled" && err.exitCode).toBe(137)
        }).pipe(Effect.scoped, Effect.provide(replayLayer))

        // Replaying a truncated recording (with the trailing exit frame removed) must also settle with ProcessKilled instead of hanging
        const truncated = parsed.slice(0, -1)
        const truncatedLayer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(truncated)),
          Layer.provide(NodeServices.layer)
        )
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open({ cwd: dir })
          const exit = yield* session.turn("crash mid-turn").pipe(Effect.exit)
          expect(failureOf(exit)?._tag).toBe("ProcessKilled")
        }).pipe(Effect.scoped, Effect.provide(truncatedLayer))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  it.live("replay rewrites only message-ID protocol fields and never assistant text matching a recorded messageId", () =>
    Effect.gen(function*() {
      const sessionId = "sess-replay-msgid"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "echo msg-1" }], messageId: "msg-1" }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: "msg-1",
                content: { type: "text", text: "msg-1" }
              }
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "ans-1",
                content: { type: "text", text: "msg-1" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", userMessageId: "msg-1" } } }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
        const done = yield* session.turn("echo msg-1")
        expect(done.finalText).toBe("msg-1")
        for (let i = 0; i < 100 && !events.some((e) => e._tag === "TurnEnded"); i++) yield* Effect.sleep("1 millis")
        const landed = events.find((e) => e._tag === "MessageLanded")
        const ended = events.find((e) => e._tag === "TurnEnded")
        expect(landed?._tag).toBe("MessageLanded")
        expect(ended?._tag).toBe("TurnEnded")
        if (landed?._tag === "MessageLanded" && ended?._tag === "TurnEnded") {
          expect(landed.messageId).not.toBe("msg-1")
          expect(ended.raw).toMatchObject({ userMessageId: landed.messageId })
        }
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("preserves a completed turn when a recorded process exit follows its prompt response", () =>
    Effect.gen(function*() {
      const sessionId = "sess-exit-after-response"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "done" } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        { dir: "exit", exitCode: 2, signal: null }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const done = yield* session.turn("first")
        expect(done._tag).toBe("Succeeded")
        expect(done.finalText).toBe("done")

        const secondExit = yield* session.turn("second").pipe(Effect.exit)
        const err = failureOf(secondExit)
        expect(err?._tag).toBe("SessionClosed")
        expect(err?.message).toContain("code 2")
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("preserves an acknowledged steer and completed turn when process exit follows their responses", () =>
    Effect.gen(function*() {
      const sessionId = "sess-steer-exit-after-response"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "first" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "c1",
                name: "read_file",
                title: "read",
                status: "in_progress"
              }
            }
          }
        },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 4,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "steer note" }] }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "done" } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
        { dir: "exit", exitCode: 2, signal: null }
      ]
      const layer = AntigravityAgent.layer().pipe(
        Layer.provide(AntigravityReplay.layer(frames)),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)

        const turnFiber = yield* session.turn("first").pipe(Effect.forkScoped)
        for (let i = 0; i < 200 && !events.some((e) => e._tag === "ToolCall"); i++) yield* Effect.sleep("1 millis")

        const steerResult = yield* session.steer("steer note")
        const done = yield* Fiber.join(turnFiber)
        expect(done._tag).toBe("Succeeded")
        expect(done.finalText).toBe("done")
        expect(steerResult).toMatchObject({ _tag: "Landed", turnId: done.turnId })

        for (let i = 0; i < 200 && !events.some((e) => e._tag === "TurnEnded"); i++) yield* Effect.sleep("1 millis")
        const landedIndices = events.flatMap((e, idx) => (e._tag === "MessageLanded" ? [idx] : []))
        const turnEndedIdx = events.findIndex((e) => e._tag === "TurnEnded")
        expect(landedIndices).toHaveLength(2)
        expect(turnEndedIdx).toBeGreaterThan(landedIndices[1])

        const secondExit = yield* session.turn("second").pipe(Effect.exit)
        const err = failureOf(secondExit)
        expect(err?._tag).toBe("SessionClosed")
        expect(err?.message).toContain("code 2")
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("settles a transport-lost steer with SessionClosed even when request failure precedes process exit", () =>
    Effect.gen(function*() {
      const sessionId = "sess-lost-steer-separate-exit"
      const prompt1Deferred = Deferred.makeUnsafe<never, AgentError>()
      const steerDeferred = Deferred.makeUnsafe<never, AgentError>()
      const steerStarted = Deferred.makeUnsafe<void>()
      const exitDeferred = Deferred.makeUnsafe<AntigravityAcp.ProcessExit>()
      let promptCalls = 0

      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } }
      ]
      const baseReplay = AntigravityReplay.layer(frames)
      const controlledAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) =>
              Effect.map(inner.connect(opts), (conn) => ({
                ...conn,
                exit: Deferred.await(exitDeferred),
                request: ((method, params) => {
                  if (method === "session/prompt") {
                    const n = ++promptCalls
                    if (n === 1) {
                      return (opts.onIncoming?.({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                          sessionId,
                          update: {
                            sessionUpdate: "tool_call",
                            toolCallId: "c1",
                            name: "read_file",
                            title: "read",
                            status: "in_progress"
                          }
                        }
                      }) ?? Effect.void).pipe(Effect.andThen(Deferred.await(prompt1Deferred)))
                    }
                    return Deferred.succeed(steerStarted, undefined).pipe(Effect.andThen(Deferred.await(steerDeferred)))
                  }
                  return conn.request(method, params)
                }) as typeof conn.request
              }))
          })
        })
      ).pipe(Layer.provide(baseReplay))

      const layer = AntigravityAgent.layer().pipe(Layer.provide(controlledAcp), Layer.provide(NodeServices.layer))
      yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        const events: Array<AgentEvent> = []
        const stream = yield* session.subscribe
        yield* stream.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)

        const turnFiber = yield* session.turn("first").pipe(Effect.exit, Effect.forkScoped)
        for (let i = 0; i < 200 && !events.some((e) => e._tag === "ToolCall"); i++) yield* Effect.sleep("1 millis")

        const steerFiber = yield* session.steer("mid-crash steer").pipe(Effect.exit, Effect.forkScoped)
        yield* Deferred.await(steerStarted)

        // Deliver transport-loss request failures BEFORE publishing process exit
        const loss = AgentError.make({ message: "agy acp stdout closed", provider: "antigravity" })
        yield* Deferred.fail(steerDeferred, loss)
        yield* Deferred.fail(prompt1Deferred, loss)
        // Allow the actor to process `Steered` and `PromptFinished` before `TransportEnded`
        yield* Effect.sleep("20 millis")
        yield* Deferred.succeed(exitDeferred, { exitCode: null, signal: "SIGTERM" })

        const steerExit = yield* Fiber.join(steerFiber)
        const turnExit = yield* Fiber.join(turnFiber)
        const steerErr = failureOf(steerExit)
        expect(steerErr?._tag).toBe("SessionClosed")
        expect(steerErr?.message).toContain("SIGTERM")
        expect(failureOf(turnExit)?._tag).toBe("ProcessKilled")
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.live("rejects initialize results with missing or unsupported ACP protocolVersion", () =>
    Effect.gen(function*() {
      for (const badResult of [{}, { protocolVersion: 2 }]) {
        const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
          initFrames[0],
          { dir: "in", msg: { jsonrpc: "2.0", id: 1, result: badResult } }
        ]
        const exit = yield* Effect.gen(function*() {
          return yield* (yield* Agent).open({ cwd: "/tmp" })
        }).pipe(
          Effect.scoped,
          Effect.provide(
            AntigravityAgent.layer().pipe(
              Layer.provide(AntigravityReplay.layer(frames)),
              Layer.provide(NodeServices.layer)
            )
          ),
          Effect.exit
        )
        const err = failureOf(exit)
        expect(err?._tag).toBe("AgentError")
        expect(err?.message).toContain("protocolVersion")
      }

      // Live transport also surfaces the protocolVersion diagnostic in AgentError.message when stderr is empty
      const dir = mkdtempSync(join(tmpRoot, "ea-agy-bad-proto-"))
      try {
        const fakeAgy = join(dir, "fake-agy")
        const script = [
          `#!/usr/bin/env sh`,
          `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
          `exec ${JSON.stringify(process.execPath)} -e '`,
          `const rl = require("node:readline").createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 2 } }) + "\\n");`,
          `});`,
          `'`
        ].join("\n")
        writeFileSync(fakeAgy, script)
        chmodSync(fakeAgy, 0o755)

        const liveLayer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityAcp.layer({ agyPath: fakeAgy })),
          Layer.provide(NodeServices.layer)
        )
        const liveExit = yield* Effect.gen(function*() {
          return yield* (yield* Agent).open({ cwd: dir })
        }).pipe(Effect.scoped, Effect.provide(liveLayer), Effect.exit)
        const err = failureOf(liveExit)
        expect(err?._tag).toBe("AgentError")
        expect(err?.message).toContain("protocolVersion")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  it.live("records usage snapshot during Agent.status and preserves quota windows on replay", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpRoot, "ea-agy-record-status-"))
      try {
        const fakeAgy = join(dir, "fake-agy")
        const recordPath = join(dir, "status.jsonl")
        const usageJson = JSON.stringify({
          plan: "pro",
          windows: [{ window: "five_hour", label: "5h", usedPercent: 25, resetsAt: "2026-12-13T00:00:00Z" }]
        })
        const script = [
          `#!/usr/bin/env sh`,
          `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
          `if [ "$1" = "usage" ]; then printf '%s\\n' ${JSON.stringify(usageJson)}; exit 0; fi`,
          `exec ${JSON.stringify(process.execPath)} -e '`,
          `const rl = require("node:readline").createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.5.13" } } }) + "\\n");`,
          `  else if (m.method === "session/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessions: [] } }) + "\\n");`,
          `});`,
          `'`
        ].join("\n")
        writeFileSync(fakeAgy, script)
        chmodSync(fakeAgy, 0o755)

        const liveLayer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityAcp.layer({ agyPath: fakeAgy, record: recordPath })),
          Layer.provide(NodeServices.layer)
        )
        const liveStatus = yield* Effect.gen(function*() {
          return yield* (yield* Agent).status()
        }).pipe(Effect.provide(liveLayer))
        expect(liveStatus).toMatchObject({ usable: true, plan: "pro" })
        expect(liveStatus.windows).toEqual([
          expect.objectContaining({ window: "five_hour", usedPercent: 25 })
        ])

        const recorded = readFileSync(recordPath, "utf8")
        const parsed = AntigravityReplay.parse(recorded)
        expect(parsed.some((f) => f.dir === "usage" && f.usage !== null)).toBe(true)

        const replayLayer = AntigravityAgent.layer().pipe(
          Layer.provide(AntigravityReplay.layer(recorded)),
          Layer.provide(NodeServices.layer)
        )
        const replayedStatus = yield* Effect.gen(function*() {
          return yield* (yield* Agent).status()
        }).pipe(Effect.provide(replayLayer))
        expect(replayedStatus).toMatchObject({ usable: true, plan: "pro" })
        expect(replayedStatus.windows).toEqual([
          expect.objectContaining({ window: "five_hour", usedPercent: 25 })
        ])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  it.live("replay dispatches recorded server requests concurrently without blocking subsequent frames", () =>
    Effect.gen(function*() {
      const sessionId = "sess-replay-server-req"
      const frames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "run tool" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 99,
            method: "session/request_permission",
            params: {
              sessionId,
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }]
            }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "a1",
                content: { type: "text", text: "after" }
              }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } }
      ]
      const seen: Array<string> = []
      const updateDelivered = Deferred.makeUnsafe<void>()
      const handlerDone = Deferred.makeUnsafe<void>()
      yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        const conn = yield* acp.connect({
          cwd: "/tmp",
          onIncoming: (msg) =>
            msg.method === "session/update"
              ? Deferred.succeed(updateDelivered, undefined).pipe(Effect.asVoid)
              : Effect.void,
          onServerRequest: (req) =>
            Effect.gen(function*() {
              seen.push(req.method)
              // Must not deadlock waiting for the next recorded frame to be delivered
              yield* Deferred.await(updateDelivered)
              yield* Deferred.succeed(handlerDone, undefined)
              return { outcome: { outcome: "selected", optionId: "allow" } }
            })
        })
        yield* conn.request("session/new", { cwd: "/tmp", mcpServers: [] })
        const res = yield* conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "run tool" }] })
        expect(res.stopReason).toBe("end_turn")
        yield* Deferred.await(handlerDone)
        expect(seen).toEqual(["session/request_permission"])
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(frames)))
    }))

  it.live("forwards disableTelemetry to status and history connections", () =>
    Effect.gen(function*() {
      const targetId = SessionId.make("sess-telemetry-check")
      const statusArgs: Array<ReadonlyArray<string> | undefined> = []
      const historyArgs: Array<ReadonlyArray<string> | undefined> = []

      const statusFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessions: [] } } }
      ]
      const spyStatusAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) => {
              statusArgs.push(opts.args)
              return inner.connect(opts)
            }
          })
        })
      ).pipe(Layer.provide(AntigravityReplay.layer(statusFrames)))

      yield* Effect.gen(function*() {
        yield* (yield* Agent).status()
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer({ disableTelemetry: true }).pipe(
            Layer.provide(spyStatusAcp),
            Layer.provide(NodeServices.layer)
          )
        )
      )
      expect(statusArgs).toEqual([["--disable-telemetry"]])

      const historyFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/load",
            params: { sessionId: targetId, cwd: "/tmp", mcpServers: [] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: targetId,
              update: { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "ok" } }
            }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: {} } }
      ]
      const spyHistoryAcp = Layer.effect(
        AntigravityAcp.AntigravityAcp,
        Effect.gen(function*() {
          const inner = yield* AntigravityAcp.AntigravityAcp
          return AntigravityAcp.AntigravityAcp.of({
            ...inner,
            connect: (opts) => {
              historyArgs.push(opts.args)
              return inner.connect(opts)
            }
          })
        })
      ).pipe(Layer.provide(AntigravityReplay.layer(historyFrames)))

      yield* Effect.gen(function*() {
        yield* (yield* Agent).history(targetId, { cwd: "/tmp" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer({ disableTelemetry: true }).pipe(
            Layer.provide(spyHistoryAcp),
            Layer.provide(NodeServices.layer)
          )
        )
      )
      expect(historyArgs).toEqual([["--disable-telemetry"]])

      // An incomplete replay missing `session/list` must fail Agent.status with AgentError (not `unauthenticated`)
      const missingStatusExit = yield* Effect.gen(function*() {
        return yield* (yield* Agent).status()
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(initFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      const missingStatusErr = failureOf(missingStatusExit)
      expect(missingStatusErr?._tag).toBe("AgentError")
      expect(missingStatusErr?.message).toContain("no recorded session/list request left")

      // An incomplete replay with `initialize` followed immediately by `session/list` (with or without a trailing exit behind it) must fail without hanging
      for (
        const missingInitResFrames of [
          [initFrames[0], { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } }] as const,
          [
            initFrames[0],
            { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
            { dir: "exit", exitCode: 1, signal: null }
          ] as const
        ]
      ) {
        const missingInitExit = yield* Effect.gen(function*() {
          return yield* (yield* Agent).status()
        }).pipe(
          Effect.provide(
            AntigravityAgent.layer().pipe(
              Layer.provide(AntigravityReplay.layer(missingInitResFrames)),
              Layer.provide(NodeServices.layer)
            )
          ),
          Effect.exit
        )
        const missingInitErr = failureOf(missingInitExit)
        expect(missingInitErr?._tag).toBe("AgentError")
        expect(missingInitErr?.message).toContain("initialize")
      }

      // A truncated replay with `out: session/prompt` followed by `out: session/close` (no prompt response or exit) must settle promptly
      const promptThenCloseFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "sess-prompt-close" } } },
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId: "sess-prompt-close", prompt: [{ type: "text", text: "hi" }] }
          }
        },
        {
          dir: "out",
          msg: { jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId: "sess-prompt-close" } }
        }
      ]
      const promptThenCloseExit = yield* Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd: "/tmp" })
        return yield* session.turn("hi")
      }).pipe(
        Effect.scoped,
        Effect.provide(
          AntigravityAgent.layer().pipe(
            Layer.provide(AntigravityReplay.layer(promptThenCloseFrames)),
            Layer.provide(NodeServices.layer)
          )
        ),
        Effect.exit
      )
      expect(failureOf(promptThenCloseExit)?._tag).toBe("ProcessKilled")

      // Concurrent overlapping requests on an initialized public Connection must both settle via replay
      const concurrentListFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/list", params: {} } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessions: [{ sessionId: "s1" }] } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { sessions: [{ sessionId: "s2" }] } } }
      ]
      const [list1, list2] = yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        const conn = yield* acp.connect({ cwd: "/tmp" })
        return yield* Effect.all([conn.request("session/list", {}), conn.request("session/list", {})], {
          concurrency: "unbounded"
        })
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(concurrentListFrames)))
      expect(list1.sessions.map((s) => s.sessionId)).toEqual(["s1"])
      expect(list2.sessions.map((s) => s.sessionId)).toEqual(["s2"])

      // Concurrent request arriving while an earlier request is suspended inside an async `onIncoming` handler
      // must not advance the replay cursor past the earlier request's recorded response.
      const asyncOverlapFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update" } }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessions: [{ sessionId: "s1" }] } } },
        { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/list", params: {} } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 3, result: { sessions: [{ sessionId: "s2" }] } } }
      ]
      const incomingEntered = Deferred.makeUnsafe<void>()
      const releaseIncoming = Deferred.makeUnsafe<void>()
      const [asyncList1, asyncList2] = yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        const conn = yield* acp.connect({
          cwd: "/tmp",
          onIncoming: () =>
            Deferred.succeed(incomingEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseIncoming)))
        })
        const f1 = yield* conn.request("session/list", {}).pipe(Effect.forkScoped)
        yield* Deferred.await(incomingEntered)
        const f2 = yield* conn.request("session/list", {}).pipe(Effect.forkScoped)
        yield* Effect.sleep("10 millis")
        yield* Deferred.succeed(releaseIncoming, undefined)
        return yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], { concurrency: "unbounded" })
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(asyncOverlapFrames)))
      expect(asyncList1.sessions.map((s) => s.sessionId)).toEqual(["s1"])
      expect(asyncList2.sessions.map((s) => s.sessionId)).toEqual(["s2"])

      // Sending `conn.notify("session/cancel", ...)` from inside `onIncoming` must not deadlock replay
      const cancelFromIncomingFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        {
          dir: "out",
          msg: {
            jsonrpc: "2.0",
            id: 2,
            method: "session/prompt",
            params: { sessionId: "s-cancel", prompt: [{ type: "text", text: "go" }] }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s-cancel",
              update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "bash", status: "in_progress" }
            }
          }
        },
        { dir: "out", msg: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s-cancel" } } },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { stopReason: "cancelled" } } }
      ]
      const cancelRes = yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        let connRef: AntigravityAcp.Connection | null = null
        const conn = yield* acp.connect({
          cwd: "/tmp",
          onIncoming: () =>
            connRef !== null
              ? connRef.notify("session/cancel", { sessionId: "s-cancel" }).pipe(Effect.ignore)
              : Effect.void
        })
        connRef = conn
        return yield* conn.request("session/prompt", { sessionId: "s-cancel", prompt: [{ type: "text", text: "go" }] })
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(cancelFromIncomingFrames)))
      expect(cancelRes.stopReason).toBe("cancelled")

      // Interrupting a request while `onIncoming` is suspended must not strand remaining frames or a trailing `exit`
      const interruptExitFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update" } }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessions: [{ sessionId: "s1" }] } } },
        { dir: "exit", exitCode: 7, signal: null }
      ]
      const exitEntered = Deferred.makeUnsafe<void>()
      const exitRelease = Deferred.makeUnsafe<void>()
      const exitInfo = yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        const conn = yield* acp.connect({
          cwd: "/tmp",
          onIncoming: () => Deferred.succeed(exitEntered, undefined).pipe(Effect.andThen(Deferred.await(exitRelease)))
        })
        const f = yield* conn.request("session/list", {}).pipe(Effect.forkScoped)
        yield* Deferred.await(exitEntered)
        yield* Fiber.interrupt(f)
        yield* Deferred.succeed(exitRelease, undefined)
        return yield* conn.exit
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(interruptExitFrames)))
      expect(exitInfo).toEqual({ exitCode: 7, signal: null })

      // A defect in `onIncoming` must settle pending requests, `conn.incoming`, `conn.exit`, and subsequent requests
      const defectFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update" } }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessions: [{ sessionId: "s1" }] } } }
      ]
      const defectResult = yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        const conn = yield* acp.connect({
          cwd: "/tmp",
          onIncoming: () => Effect.die(new Error("handler boom"))
        })
        const firstExit = yield* conn.request("session/list", {}).pipe(Effect.exit)
        const connExit = yield* conn.exit
        const remainingIncoming = yield* Stream.runCollect(conn.incoming)
        const followUpExit = yield* conn.request("session/list", {}).pipe(Effect.exit)
        return { firstExit, connExit, remainingIncoming, followUpExit }
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(defectFrames)))
      expect(failureOf(defectResult.firstExit)?._tag).toBe("AgentError")
      expect(failureOf(defectResult.firstExit)?.message).toContain("replay driver failed")
      expect(defectResult.connExit).toEqual({ exitCode: null, signal: null })
      expect(defectResult.remainingIncoming).toEqual([])
      expect(failureOf(defectResult.followUpExit)?._tag).toBe("AgentError")

      // Closing a replay connection while `onIncoming` is suspended must not invoke callbacks after `conn.exit`
      const twoNotifFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update" } }
          }
        },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update" } }
          }
        },
        { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessions: [{ sessionId: "s1" }] } } }
      ]
      for (const uninterruptible of [false, true]) {
        const closeEntered = Deferred.makeUnsafe<void>()
        const closeRelease = Deferred.makeUnsafe<void>()
        let callbackCount = 0
        const closedExit = yield* Effect.gen(function*() {
          const acp = yield* AntigravityAcp.AntigravityAcp
          const conn = yield* acp.connect({
            cwd: "/tmp",
            onIncoming: () => {
              callbackCount++
              const wait = Deferred.succeed(closeEntered, undefined).pipe(Effect.andThen(Deferred.await(closeRelease)))
              return uninterruptible ? Effect.uninterruptible(wait) : wait
            }
          })
          const f = yield* conn.request("session/list", {}).pipe(Effect.exit, Effect.forkScoped)
          yield* Deferred.await(closeEntered)
          yield* conn.close
          const ex = yield* conn.exit
          yield* Deferred.succeed(closeRelease, undefined)
          yield* Fiber.join(f)
          yield* Effect.sleep("10 millis")
          return ex
        }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(twoNotifFrames)))
        expect(closedExit).toEqual({ exitCode: null, signal: "SIGTERM" })
        expect(callbackCount).toBe(1)
      }

      // A recorded server request immediately followed by `exit` must not invoke `onServerRequest` after `conn.exit` resolves
      const permThenExitFrames: ReadonlyArray<AntigravityReplay.RecordLine> = [
        ...initFrames,
        { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/list", params: {} } },
        {
          dir: "in",
          msg: {
            jsonrpc: "2.0",
            id: 99,
            method: "session/request_permission",
            params: { sessionId: "s1", options: [{ optionId: "allow_once", kind: "allow_once" }] }
          }
        },
        { dir: "exit", exitCode: 7, signal: null }
      ]
      let serverReqCalls = 0
      const permExitResult = yield* Effect.gen(function*() {
        const acp = yield* AntigravityAcp.AntigravityAcp
        const conn = yield* acp.connect({
          cwd: "/tmp",
          onServerRequest: () =>
            Effect.sync(() => {
              serverReqCalls++
              return { outcome: { outcome: "cancelled" } }
            })
        })
        const listExit = yield* conn.request("session/list", {}).pipe(Effect.exit)
        const connExit = yield* conn.exit
        yield* Effect.sleep("10 millis")
        return { listExit, connExit }
      }).pipe(Effect.scoped, Effect.provide(AntigravityReplay.layer(permThenExitFrames)))
      expect(failureOf(permExitResult.listExit)?._tag).toBe("AgentError")
      expect(permExitResult.connExit).toEqual({ exitCode: 7, signal: null })
      expect(serverReqCalls).toBe(0)
    }))

  it.live("settles pending requests and exit when live onIncoming interrupts the reader", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpRoot, "ea-agy-reader-int-"))
      try {
        const fakeAgy = join(dir, "fake-agy")
        const script = [
          `#!/usr/bin/env sh`,
          `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
          `exec ${JSON.stringify(process.execPath)} -e '`,
          `const rl = require("node:readline").createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");`,
          `  else if (m.method === "session/list") {`,
          `    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update" } } }) + "\\n");`,
          `    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessions: [] } }) + "\\n"), 50);`,
          `  }`,
          `});`,
          `'`
        ].join("\n")
        writeFileSync(fakeAgy, script)
        chmodSync(fakeAgy, 0o755)

        const res = yield* Effect.gen(function*() {
          const acp = yield* AntigravityAcp.AntigravityAcp
          const conn = yield* acp.connect({
            cwd: dir,
            onIncoming: () => Effect.interrupt
          })
          const listExit = yield* conn.request("session/list", {}).pipe(Effect.exit)
          const connExit = yield* conn.exit
          return { listExit, connExit }
        }).pipe(
          Effect.scoped,
          Effect.provide(AntigravityAcp.layer({ agyPath: fakeAgy }).pipe(Layer.provide(NodeServices.layer)))
        )
        expect(failureOf(res.listExit)?._tag).toBe("AgentError")
        expect(failureOf(res.listExit)?.message).toContain("stdout reader failed")
        expect(res.connExit).toBeDefined()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  it.live("settles in-flight requests and exit waiters when the live connection scope closes", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpRoot, "ea-agy-scope-close-"))
      try {
        const fakeAgy = join(dir, "fake-agy")
        const script = [
          `#!/usr/bin/env sh`,
          `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
          `exec ${JSON.stringify(process.execPath)} -e '`,
          `const rl = require("node:readline").createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");`,
          `  else if (m.method === "session/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "ack", params: {} }) + "\\n");`,
          `});`,
          `'`
        ].join("\n")
        writeFileSync(fakeAgy, script)
        chmodSync(fakeAgy, 0o755)

        const acked = Deferred.makeUnsafe<void>()
        const res = yield* Effect.gen(function*() {
          const acp = yield* AntigravityAcp.AntigravityAcp
          const connScope = yield* Scope.make()
          const conn = yield* acp
            .connect({ cwd: dir, onIncoming: () => Deferred.succeed(acked, undefined).pipe(Effect.asVoid) })
            .pipe(Scope.provide(connScope))
          const reqFiber = yield* conn.request("session/list", {}).pipe(Effect.exit, Effect.forkScoped)
          const exitFiber = yield* conn.exit.pipe(Effect.forkScoped)
          yield* Deferred.await(acked)
          yield* Scope.close(connScope, Exit.void)
          const [reqExit, connExit] = yield* Effect.all([Fiber.join(reqFiber), Fiber.join(exitFiber)], {
            concurrency: "unbounded"
          })
          return { reqExit, connExit }
        }).pipe(
          Effect.scoped,
          Effect.provide(AntigravityAcp.layer({ agyPath: fakeAgy }).pipe(Layer.provide(NodeServices.layer)))
        )
        expect(failureOf(res.reqExit)?._tag).toBe("AgentError")
        expect(res.connExit).toBeDefined()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  it.live(
    "does not invoke live onIncoming for buffered frames after conn.exit resolves",
    () =>
      Effect.gen(function*() {
        const dir = mkdtempSync(join(tmpRoot, "ea-agy-post-exit-"))
        try {
          const fakeAgy = join(dir, "fake-agy")
          const script = [
            `#!/usr/bin/env sh`,
            `if [ "$1" = "--version" ]; then echo "1.5.13"; exit 0; fi`,
            `exec ${JSON.stringify(process.execPath)} -e '`,
            `const rl = require("node:readline").createInterface({ input: process.stdin });`,
            `rl.on("line", (line) => {`,
            `  const m = JSON.parse(line);`,
            `  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } } }) + "\\n");`,
            `  else if (m.method === "session/list") process.stdout.write("{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"first\\"}\\n{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"second\\"}\\n", () => process.exit(7));`,
            `});`,
            `'`
          ].join("\n")
          writeFileSync(fakeAgy, script)
          chmodSync(fakeAgy, 0o755)

          const gate = Deferred.makeUnsafe<void>()
          const seen: Array<string> = []
          const connExit = yield* Effect.gen(function*() {
            const acp = yield* AntigravityAcp.AntigravityAcp
            const conn = yield* acp.connect({
              cwd: dir,
              onIncoming: (msg) =>
                Effect.suspend(() => {
                  seen.push(msg.method)
                  return msg.method === "first" ? Deferred.await(gate) : Effect.void
                })
            })
            yield* conn.request("session/list", {}).pipe(Effect.ignore, Effect.forkScoped)
            const ex = yield* conn.exit
            yield* Deferred.succeed(gate, undefined)
            yield* Effect.sleep("30 millis")
            return ex
          }).pipe(
            Effect.scoped,
            Effect.provide(AntigravityAcp.layer({ agyPath: fakeAgy }).pipe(Layer.provide(NodeServices.layer)))
          )
          expect(connExit).toEqual({ exitCode: 7, signal: null })
          expect(seen).toEqual(["first"])
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }),
    { timeout: 15_000 }
  )

  it.live.skipIf(!hasAgy)(
    "reads real agy version and unauthenticated status via agy acp",
    () =>
      Effect.gen(function*() {
        const agent = yield* Agent
        const caps = yield* agent.capabilities
        expect(caps.provider).toBe("antigravity")
        expect(caps.version).toMatch(/^\d+\.\d+\.\d+/)
        // Point HOME to an empty dir so cached credentials are not touched.
        const status = yield* agent.status({
          env: { HOME: "/tmp/effect-agent-empty-agy-home", GEMINI_API_KEY: undefined, GOOGLE_CLOUD_PROJECT: undefined }
        })
        expect(status).toMatchObject({ provider: "antigravity", usable: false, reason: "unauthenticated" })
      }).pipe(
        Effect.provide(
          AntigravityAgent.layer({ disableTelemetry: true }).pipe(
            Layer.provide(AntigravityAcp.layer()),
            Layer.provide(NodeServices.layer)
          )
        )
      )
  )
})
