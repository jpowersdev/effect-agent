/**
 * The relay between Codex's command hooks and `SessionOptions.hooks`: the plan,
 * the answers, and a real relay process talking to a real socket.
 */
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, FileSystem, Layer, Option, Schema, Scope } from "effect"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { connect, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Hooks, type ToolHookInput } from "../src/Agent.ts"
import { AgentError } from "../src/AgentError.ts"
import { CodexAgent, CodexAppServer } from "../src/codex/index.ts"
import { HostProtocol } from "../src/host/index.ts"
import * as CodexHooks from "../src/internal/codex/hooks.ts"
import type * as P from "../src/internal/codex/protocol.ts"
import { at, string } from "./support/fixture.ts"
import { liveNode } from "./support/node.ts"

const beforeTool: NonNullable<Hooks["beforeTool"]> = () => Effect.succeedNone
const flagsOf = (plan: CodexHooks.Plan | null) => plan!.flags.filter((f) => f !== "-c")
const nodePath = process.execPath

describe("plan", () => {
  it("is null when there's nothing to install", () => {
    expect(CodexHooks.plan(undefined, [])).toBeNull()
    expect(CodexHooks.plan({}, [])).toBeNull()
  })

  it("refused tools need no relay", () => {
    const plan = CodexHooks.plan(undefined, ["apply_patch"], false, "/bin/node")!
    expect(plan).toMatchObject({ relay: false, hookCount: 1 })
    expect([...plan.commands]).toEqual([CodexHooks.refuseCommand])
    expect(flagsOf(plan)).toEqual([
      `hooks.PreToolUse=[{matcher="^(collaboration)?(apply_patch)$",hooks=[{type="command",command=${
        JSON.stringify(CodexHooks.refuseCommand)
      }}]}]`
    ])
  })

  it("installs one hook per event, on the relay", () => {
    const hooks: Hooks = { beforeTool, afterTool: () => Effect.succeedNone, beforeStop: () => Effect.succeedNone }
    const plan = CodexHooks.plan(hooks, ["x"], false, "/bin/node")!
    const relay = JSON.stringify(CodexHooks.relayCommand("/bin/node"))
    expect(plan).toMatchObject({ relay: true, hookCount: 4 })
    expect(plan.commands.size).toBe(2)
    const flags = flagsOf(plan)
    expect(flags[0]).toContain(`{matcher="*",hooks=[{type="command",command=${relay}}]}`)
    expect(flags[1]).toBe(`hooks.PostToolUse=[{matcher="*",hooks=[{type="command",command=${relay}}]}]`)
    // Stop has no tool to match.
    expect(flags[2]).toBe(`hooks.Stop=[{hooks=[{type="command",command=${relay}}]}]`)
  })

  it("escapes tool names in the matcher, and allows the namespace", () => {
    const matcher = new RegExp(CodexHooks.refuseMatcher(["spawn_agent", "a.b"]))
    expect(matcher.test("spawn_agent")).toBe(true)
    expect(matcher.test("collaborationspawn_agent")).toBe(true)
    expect(matcher.test("a.b")).toBe(true)
    expect(matcher.test("axb")).toBe(false)
    expect(matcher.test("exec_command")).toBe(false)
  })

  it("quotes the runtime's path for the shell", () => {
    expect(CodexHooks.relayCommand("/o'dd path/node")).toContain(` '/o'\\''dd path/node' -e '`)
  })
})

const listed = (...hooks: ReadonlyArray<P.HookMetadata>): P.HooksListResponse => ({ data: [{ hooks }] })

describe("trust", () => {
  const plan = CodexHooks.plan({ beforeTool }, [], false, "/bin/node")!
  const command = [...plan.commands][0]
  const hook = (over: Partial<P.HookMetadata> = {}): P.HookMetadata => ({
    key: "/<session-flags>/config.toml:pre_tool_use:0:0",
    eventName: "preToolUse",
    source: "sessionFlags",
    enabled: true,
    isManaged: false,
    currentHash: "sha256:abc",
    trustStatus: "untrusted",
    command,
    ...over
  })

  it("names only its own hooks", () => {
    const own = CodexHooks.ownHooks(
      plan,
      listed(hook(), hook({ source: "user", key: "theirs" }), hook({ command: "other", key: "other" }))
    )
    expect(own.map((h) => h.key)).toEqual([hook().key])
    expect(CodexHooks.stateFlags(own)).toEqual([
      "-c",
      `hooks.state={"/<session-flags>/config.toml:pre_tool_use:0:0"={trusted_hash="sha256:abc"}}`
    ])
    expect(CodexHooks.stateFlags([])).toEqual([])
    expect(CodexHooks.stateFlags(own, [hook({ key: "user", source: "user" })])).toEqual([
      "-c",
      `hooks.state={"/<session-flags>/config.toml:pre_tool_use:0:0"={trusted_hash="sha256:abc"},"user"={enabled=false}}`
    ])
  })

  it("won't run when a hook is missing, untrusted or disabled", () => {
    expect(CodexHooks.notRunnable(plan, listed(hook({ trustStatus: "trusted" })))).toBeNull()
    expect(CodexHooks.notRunnable(plan, listed(hook({ trustStatus: "managed" })))).toBeNull()
    expect(CodexHooks.notRunnable(plan, listed())).toMatch(/found 0 of effect-agent's 1 hooks/)
    expect(CodexHooks.notRunnable(plan, listed(hook()))).toMatch(/preToolUse \(untrusted\)/)
    expect(CodexHooks.notRunnable(plan, listed(hook({ trustStatus: "trusted", enabled: false })))).toMatch(/disabled/)
  })
})

const item = (fields: object): P.Incoming => ({
  method: "item/completed",
  params: { threadId: "t", turnId: "u", item: { type: "commandExecution", id: "call_1", ...fields } }
})

describe("failedCallId", () => {
  it("finds commands that failed", () => {
    expect(CodexHooks.failedCallId(item({ status: "failed", exitCode: 3 }))).toBe("call_1")
    expect(CodexHooks.failedCallId(item({ status: "failed", exitCode: null }))).toBe("call_1")
    expect(CodexHooks.failedCallId(item({ status: "completed", exitCode: 0 }))).toBeNull()
    expect(CodexHooks.failedCallId({ method: "turn/started", params: {} })).toBeNull()
  })
})

const line = (call: object) => JSON.stringify(call)
const pre = line({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "c1", tool_input: { command: "ls" } })
const never = () => false
const post = (id: string, tool_response: unknown) =>
  line({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: id, tool_input: {}, tool_response })

const answers = (hooks: Hooks, input = pre) => CodexHooks.answer(hooks, input, never)

describe("answer", () => {
  it.effect("beforeTool gets the call, and its text goes back as context", () =>
    Effect.gen(function*() {
      let seen: unknown
      const out = yield* CodexHooks.answer(
        {
          beforeTool: (call) => {
            seen = call
            return Effect.succeedSome("note")
          }
        },
        pre,
        never
      )
      expect(seen).toEqual({ callId: "c1", name: "Bash", input: { command: "ls" } })
      expect(JSON.parse(out)).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "note" }
      })
    }))

  it.effect("afterTool gets the output and whether the command failed", () =>
    Effect.gen(function*() {
      const seen: Array<unknown> = []
      const hooks: Hooks = {
        afterTool: (call) => {
          seen.push(call)
          return Effect.succeedNone
        }
      }
      const failed = new Set(["bad"])
      const answer = yield* CodexHooks.answer(hooks, post("bad", "out\n"), (id) => failed.delete(id))
      expect(answer).toBe("")
      yield* CodexHooks.answer(hooks, post("good", { json: true }), (id) => failed.delete(id))
      expect(seen).toEqual([
        { callId: "bad", name: "Bash", input: {}, output: "out\n", isError: true },
        { callId: "good", name: "Bash", input: {}, output: `{"json":true}`, isError: false }
      ])
    }))

  it.effect("beforeStop's text continues the turn", () =>
    Effect.gen(function*() {
      const out = yield* CodexHooks.answer(
        { beforeStop: () => Effect.succeedSome("one more") },
        line({ hook_event_name: "Stop" }),
        never
      )
      expect(JSON.parse(out)).toEqual({ decision: "block", reason: "one more" })
    }))

  it.effect("adds nothing when there's no hook, no text, a failure or a defect", () =>
    Effect.gen(function*() {
      const noHook = yield* answers({})
      expect(noHook).toBe("")
      const emptyText = yield* answers({ beforeTool: () => Effect.succeedSome("") })
      expect(emptyText).toBe("")
      const defect = yield* answers({ beforeTool: () => Effect.die("boom") })
      expect(defect).toBe("")
      const thrown = yield* answers({
        beforeTool: () => {
          throw new Error("boom")
        }
      })
      expect(thrown).toBe("")
      const notJson = yield* answers({ beforeTool: () => Effect.succeedSome("x") }, "not json")
      expect(notJson).toBe("")
      const otherEvent = yield* answers(
        { beforeTool: () => Effect.succeedSome("x") },
        line({ hook_event_name: "SessionStart" })
      )
      expect(otherEvent).toBe("")
    }))

  it.effect("normalizes omitted tool_input to {} so detached HookCall JSON encoding succeeds", () =>
    Effect.gen(function*() {
      const seen: Array<ToolHookInput> = []
      const encodeCall = Schema.encodeEffect(Schema.toCodecJson(HostProtocol.HookCall))
      const out = yield* CodexHooks.answer(
        {
          beforeTool: (call) =>
            Effect.sync(() => {
              seen.push(call)
              return Option.none()
            })
        },
        line({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "c_no_args" }),
        never
      )
      expect(out).toBe("")
      expect(seen).toEqual([{ callId: "c_no_args", name: "Bash", input: {} }])
      const encoded = yield* encodeCall(seen[0])
      expect(encoded).toEqual({ callId: "c_no_args", name: "Bash", input: {} })
    }))
})

const runtimes: ReadonlyArray<readonly [string, string]> = [
  ["node", nodePath],
  ...(spawnSync("bun", ["--version"]).status === 0
    ? ([["bun", execFileSync("which", ["bun"]).toString().trim()]] as const)
    : [])
]

/** Runs the real hook command the way Codex does. */
const relay = (execPath: string, socket: string | undefined, input: string) =>
  Effect.promise(
    () =>
      new Promise<{ readonly code: number | null; readonly stdout: string }>((resolve) => {
        const child = spawn("sh", ["-c", CodexHooks.relayCommand(execPath)], {
          env: { ...process.env, [CodexHooks.socketVariable]: socket },
          stdio: ["pipe", "pipe", "ignore"]
        })
        let stdout = ""
        child.stdout.on("data", (d) => (stdout += d))
        child.on("close", (code) => resolve({ code, stdout }))
        child.stdin.end(input)
      })
  )

describe("the relay process", () => {
  for (const [name, execPath] of runtimes) {
    liveNode(`${name}: carries a call and its answer, multi-line JSON included`, () =>
      Effect.gen(function*() {
        const socket = yield* CodexHooks.serve(
          { beforeTool: (call) => Effect.succeedSome(`saw ${string(at(call.input, "text"))}`) },
          () => false
        )
        const input = JSON.stringify(
          { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "c1", tool_input: { text: "a\nb's" } },
          null,
          2
        )
        const { code, stdout } = yield* relay(execPath, socket, input)
        expect(code).toBe(0)
        expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toBe("saw a\nb's")
      }).pipe(Effect.scoped))

    liveNode(`${name}: prints nothing when the hook adds nothing`, () =>
      Effect.gen(function*() {
        const socket = yield* CodexHooks.serve({ beforeTool }, () => false)
        const relayed = yield* relay(execPath, socket, `{"hook_event_name":"PreToolUse"}`)
        expect(relayed).toEqual({ code: 0, stdout: "" })
      }).pipe(Effect.scoped))

    liveNode(`${name}: exits 0 with nothing to say when it can't reach the session`, () =>
      Effect.gen(function*() {
        const badSocket = yield* relay(execPath, "/nonexistent/socket", `{"hook_event_name":"Stop"}`)
        expect(badSocket).toEqual({ code: 0, stdout: "" })
        const noSocket = yield* relay(execPath, undefined, `{"hook_event_name":"Stop"}`)
        expect(noSocket).toEqual({ code: 0, stdout: "" })
      }))
  }

  liveNode("mcpCommand fails closed with exit 2 when the relay hangs without answering", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "ea-codex-silent-"))
      const silentSocket = join(dir, "s")
      const accepted = new Set<Socket>()
      const silentServer = createServer((sock) => {
        accepted.add(sock)
        sock.on("close", () => accepted.delete(sock))
        sock.on("error", () => {})
      })
      try {
        yield* Effect.promise(() => new Promise<void>((resolve) => silentServer.listen(silentSocket, resolve)))
        const fastCmd = CodexHooks.mcpCommand(nodePath, 200)
        const result = yield* Effect.promise(
          () =>
            new Promise<{ readonly code: number | null; readonly stderr: string }>((resolve) => {
              const child = spawn("sh", ["-c", fastCmd], {
                env: { ...process.env, [CodexHooks.socketVariable]: silentSocket },
                stdio: ["pipe", "ignore", "pipe"]
              })
              let stderr = ""
              child.stderr.on("data", (d) => (stderr += d))
              child.on("close", (code) => resolve({ code, stderr }))
              child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "mcp__srv__tool" }))
            })
        )
        expect(result.code).toBe(2)
        expect(result.stderr).toContain("effect-agent could not check it")
      } finally {
        for (const sock of accepted) sock.destroy()
        silentServer.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }))

  liveNode("a relay that goes away interrupts its call", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const socket = yield* CodexHooks.serve(
        {
          beforeTool: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
            )
        },
        () => false
      )
      const child = spawn("sh", ["-c", CodexHooks.relayCommand(nodePath)], {
        env: { ...process.env, [CodexHooks.socketVariable]: socket },
        stdio: ["pipe", "ignore", "ignore"],
        detached: true
      })
      child.stdin.end(`{"hook_event_name":"PreToolUse"}`)
      yield* Deferred.await(started)
      process.kill(-child.pid!, "SIGKILL")
      yield* Deferred.await(interrupted)
    }).pipe(Effect.scoped))

  liveNode(
    "falls back to a short temp directory when TMPDIR is too long for a unix socket",
    () =>
      Effect.gen(function*() {
        const previous = process.env.TMPDIR
        const longTmp = `/tmp/${"x".repeat(200)}`
        process.env.TMPDIR = longTmp
        mkdirSync(longTmp, { recursive: true })
        let socketPath = ""
        try {
          yield* Effect.gen(function*() {
            socketPath = yield* CodexHooks.serve({ beforeTool: () => Effect.succeedSome("note") }, () => false)
            expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(107)
            const relayed = yield* relay(
              nodePath,
              socketPath,
              JSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                tool_use_id: "c1",
                tool_input: { command: "ls" }
              })
            )
            expect(relayed.code).toBe(0)
            expect(JSON.parse(relayed.stdout)).toMatchObject({ hookSpecificOutput: { additionalContext: "note" } })
          }).pipe(Effect.scoped)
          expect(existsSync(socketPath)).toBe(false)
        } finally {
          rmSync(longTmp, { recursive: true, force: true })
          if (previous === undefined) delete process.env.TMPDIR
          else process.env.TMPDIR = previous
        }
      })
  )

  liveNode("a socket it can't listen on fails, rather than hanging", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const oversizedFs = FileSystem.FileSystem.of({
        ...fs,
        exists: () => Effect.succeed(false),
        makeTempDirectoryScoped: () => Effect.succeed(`/tmp/${"y".repeat(200)}`)
      })
      const error = yield* CodexHooks.serve({ beforeTool }, () => false).pipe(
        Effect.provideService(FileSystem.FileSystem, oversizedFs),
        Effect.scoped,
        Effect.flip
      )
      expect(error).toMatchObject({ _tag: "AgentError", message: expect.stringMatching(/cannot serve hooks/) })
    }))

  liveNode("its socket goes away with the scope", () =>
    Effect.gen(function*() {
      const socket = yield* CodexHooks.serve({ beforeTool }, () => false).pipe(Effect.scoped)
      expect(existsSync(socket)).toBe(false)
      const relayed = yield* relay(nodePath, socket, `{"hook_event_name":"Stop"}`)
      expect(relayed).toEqual({ code: 0, stdout: "" })
    }))
})

const within = <A>(deferred: Deferred.Deferred<A>) =>
  Deferred.await(deferred).pipe(Effect.timeoutOption("2 seconds"), Effect.map(Option.isSome))

describe("closing the relay", () => {
  liveNode(
    "waits for a running hook's cleanup, so that it can still use what the caller holds",
    () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        let cleanedUp = false
        const scope = yield* Scope.make()
        const socket = yield* CodexHooks.serve(
          {
            beforeTool: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sleep("50 millis").pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        cleanedUp = true
                      })
                    )
                  )
                )
              )
          },
          () => false
        ).pipe(Scope.provide(scope))
        const client = connect(socket)
        client.on("error", () => {})
        client.write(
          `${JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "c", tool_input: {} })}\n`
        )
        yield* Deferred.await(started)
        yield* Scope.close(scope, Exit.void)
        expect(cleanedUp).toBe(true)
      })
  )

  liveNode("doesn't wait for the hook that's closing it, which would never finish", () =>
    Effect.gen(function*() {
      const hookFinished = yield* Deferred.make<void>()
      const otherFinalizer = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Scope.addFinalizer(scope, otherFinalizer.pipe(Deferred.succeed<void>(undefined), Effect.asVoid))
      const socket = yield* CodexHooks.serve(
        {
          beforeTool: () =>
            Scope.close(scope, Exit.void).pipe(
              Effect.andThen(Deferred.succeed(hookFinished, undefined)),
              Effect.as(Option.none<string>())
            )
        },
        () => false
      ).pipe(Scope.provide(scope))
      const client = connect(socket)
      client.on("error", () => {})
      client.write(
        `${JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "c", tool_input: {} })}\n`
      )
      const hookDone = yield* within(hookFinished)
      expect(hookDone).toBe(true)
      const finalizerDone = yield* within(otherFinalizer)
      expect(finalizerDone).toBe(true)
      expect(existsSync(socket)).toBe(false)
    }))
})

describe("a failed open", () => {
  liveNode("stops serving the relay, without waiting for the caller's scope", () =>
    Effect.gen(function*() {
      let socket: string | undefined
      const server = Layer.succeed(
        CodexAppServer.CodexAppServer,
        CodexAppServer.CodexAppServer.of({
          connect: (options) => {
            socket = options.env?.[CodexHooks.socketVariable]
            return Effect.fail(AgentError.make({ message: "no app-server", provider: "codex" }))
          },
          version: Effect.succeed(null)
        })
      )
      const agent = yield* Agent.pipe(Effect.provide(CodexAgent.layer().pipe(Layer.provide(server))))
      const failed = yield* Effect.flip(agent.open({ cwd: "/tmp", hooks: { beforeTool } }))
      expect(failed.message).toBe("no app-server")
      expect(socket).toBeDefined()
      expect(existsSync(socket!)).toBe(false)
    }).pipe(Effect.scoped))
})

describe("stoppedByConfig", () => {
  it("finds what would stop hooks once thread settings apply", () => {
    expect(CodexHooks.stoppedByConfig({ "features.hooks": false })).toBe("features.hooks")
    expect(CodexHooks.stoppedByConfig({ features: { hooks: false } })).toBe("features.hooks")
    expect(CodexHooks.stoppedByConfig({ hooks: {} })).toBe("hooks")
    expect(CodexHooks.stoppedByConfig({ "hooks.PreToolUse": [] })).toBe("hooks.PreToolUse")
  })

  it("leaves everything else alone", () => {
    expect(CodexHooks.stoppedByConfig(undefined)).toBeNull()
    expect(CodexHooks.stoppedByConfig({})).toBeNull()
    expect(CodexHooks.stoppedByConfig({ "features.hooks": true })).toBeNull()
    expect(CodexHooks.stoppedByConfig({ features: { hooks: true, apps: false } })).toBeNull()
    expect(CodexHooks.stoppedByConfig({ hooks_extra: 1, "features.apps": false })).toBeNull()
  })
})
