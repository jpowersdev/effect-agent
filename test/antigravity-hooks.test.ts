import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, FileSystem, Layer, Option, Path, PlatformError, Predicate, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createNetServer, type Socket as NetSocket } from "node:net"
import { join } from "node:path"
import { AntigravityAcp, AntigravityAgent } from "../src/antigravity/index.ts"
import { DetachedAgent, HostProtocol } from "../src/host/index.ts"
import { Agent, refuseTool } from "../src/index.ts"
import * as Hooks from "../src/internal/antigravity/hooks.ts"
import * as Mcp from "../src/internal/mcp.ts"
import { host } from "./support/hostCommand.ts"
import { tmpRoot } from "./support/node.ts"

const hasAgy = (() => {
  try {
    execFileSync("agy", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

describe("AntigravityHooks", () => {
  it("computes refusedTools and matcher for askUser, subagents, tools, and MCP resources", () => {
    const tools = Hooks.refusedTools({
      disable: { askUser: true, subagents: true, tools: ["run_command", "edit_file"] }
    })
    expect(tools).toContain("ask_question")
    expect(tools).toContain("invoke_subagent")
    expect(tools).toContain("swarm")
    expect(tools).toContain("run_command")
    expect(tools).toContain("edit_file")
    expect(tools).toContain("list_resources")
    expect(tools).toContain("read_resource")

    const re = new RegExp(Hooks.refuseMatcher(tools))
    expect(re.test("ask_question")).toBe(true)
    expect(re.test("run_command")).toBe(true)
    expect(re.test("read_file")).toBe(false)
  })

  it("evaluates call_mcp_tool and eager mcp_<server>_<tool> calls fail-closed against Mcp.Policy", () => {
    const gate: Hooks.McpGate = {
      _tag: "Policy",
      policy: Mcp.policy({ allow: ["perch/*", "my_srv/read_*"], deny: ["perch/tell_mags"] }),
      knownServers: new Set(["perch", "my_srv"])
    }

    const run = (name: string, args: unknown = {}) =>
      JSON.parse(
        Hooks.checkMcp(gate, JSON.stringify({ hookEventName: "PreToolUse", toolCall: { id: "1", name, args } }))
      )

    expect(run("call_mcp_tool", { ServerName: "perch", ToolName: "get_home", Arguments: {} })).toEqual({
      decision: "allow"
    })
    expect(run("call_mcp_tool", { ServerName: "perch", ToolName: "tell_mags", Arguments: {} })).toMatchObject({
      decision: "deny"
    })
    expect(run("call_mcp_tool", { ServerName: "other", ToolName: "get_home", Arguments: {} })).toMatchObject({
      decision: "deny"
    })
    expect(run("call_mcp_tool", {})).toMatchObject({ decision: "deny" })

    // Eager single-underscore naming with known server containing `_`
    expect(run("mcp_my_srv_read_items")).toEqual({ decision: "allow" })
    expect(run("mcp_my_srv_delete_items")).toMatchObject({ decision: "deny" })
    // Unknown server fails closed
    expect(run("mcp_unknown_read_items")).toMatchObject({ decision: "deny" })
    // Malformed payload fails closed
    expect(JSON.parse(Hooks.checkMcp(gate, "not json"))).toMatchObject({ decision: "deny" })

    // Server starting with `_` (`_build` -> eager `mcp__build_run`) and ambiguous `mcp__build__run`
    const underscoreGate: Hooks.McpGate = {
      _tag: "Policy",
      policy: Mcp.policy({ allow: ["_build/run", "build/*"], deny: ["_build/_run"] }),
      knownServers: new Set(["_build", "build"]),
      indexComplete: true
    }
    const runU = (name: string) =>
      JSON.parse(Hooks.checkMcp(underscoreGate, JSON.stringify({ toolCall: { name, args: {} } })))
    expect(runU("mcp__build_run")).toEqual({ decision: "allow" })
    expect(runU("mcp__build_delete")).toMatchObject({ decision: "deny" })
    // `mcp__build__run` matches both `build/run` (allowed) and `_build/_run` (denied) -> must deny!
    expect(runU("mcp__build__run")).toMatchObject({ decision: "deny" })
  })

  it("enforces ServersOnly when mcp is omitted and mcpServers is set", () => {
    const gate: Hooks.McpGate = { _tag: "ServersOnly", allowedServers: new Set(["perch"]) }
    const run = (name: string, args: unknown = {}) =>
      JSON.parse(Hooks.checkMcp(gate, JSON.stringify({ toolCall: { name, args } })))

    expect(run("call_mcp_tool", { ServerName: "perch", ToolName: "btw" })).toEqual({ decision: "allow" })
    expect(run("call_mcp_tool", { ServerName: "slack", ToolName: "post" })).toMatchObject({ decision: "deny" })
    expect(run("mcp_perch_btw")).toEqual({ decision: "allow" })
    expect(run("mcp_slack_post")).toMatchObject({ decision: "deny" })
  })

  it.live("runs beforeToolCommand over the relay, honoring refuseTool and failing open with allow on errors", () =>
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const seen: Array<{ readonly callId: string; readonly name: string; readonly input: unknown }> = []
      const socketPath = yield* Hooks.serveRelay({
        mcp: { _tag: "ServersOnly", allowedServers: new Set(["studio"]) },
        beforeTool: (call) =>
          Effect.gen(function*() {
            seen.push(call)
            const cmd = Predicate.isObject(call.input) && typeof call.input["CommandLine"] === "string"
              ? call.input["CommandLine"]
              : ""
            if (call.name === "run_command" && cmd.includes("git push")) {
              return refuseTool("git push is blocked on this task")
            }
            if (call.name === "defect_tool") return yield* Effect.die("hook boom")
            if (call.name === "context_tool") return Option.some("context not supported")
            return Option.none()
          })
      })

      const invoke = (cmd: string, payload: unknown, env: Record<string, string | undefined>) =>
        spawner
          .string(
            ChildProcess.make("sh", ["-c", cmd], {
              stdin: Stream.make(JSON.stringify(payload)).pipe(Stream.encodeText),
              env,
              extendEnv: true
            })
          )
          .pipe(Effect.map((out) => JSON.parse(out)))

      const env = { [Hooks.socketVariable]: socketPath }
      const beforeCmd = Hooks.beforeToolCommand()

      // Refused command -> deny with reason
      const denied = yield* invoke(
        beforeCmd,
        { toolCall: { id: "c1", name: "run_command", args: { CommandLine: "git push origin main" } } },
        env
      )
      expect(denied).toEqual({ decision: "deny", reason: "git push is blocked on this task" })

      // Allowed command -> {"decision":"allow"} (real agy treats {} as deny)
      const allowed = yield* invoke(
        beforeCmd,
        { toolCall: { id: "c2", name: "run_command", args: { CommandLine: "git status" } } },
        env
      )
      expect(allowed).toEqual({ decision: "allow" })

      // Hook defect -> fails open with {"decision":"allow"}
      const defected = yield* invoke(beforeCmd, { toolCall: { id: "c3", name: "defect_tool", args: {} } }, env)
      expect(defected).toEqual({ decision: "allow" })

      // Context text returned -> ignored with {"decision":"allow"}
      const ignoredContext = yield* invoke(beforeCmd, { toolCall: { id: "c4", name: "context_tool", args: {} } }, env)
      expect(ignoredContext).toEqual({ decision: "allow" })

      // Unreachable socket -> fails open with {"decision":"allow"}
      const unreachable = yield* invoke(
        beforeCmd,
        { toolCall: { id: "c5", name: "run_command", args: { CommandLine: "git push" } } },
        { [Hooks.socketVariable]: "/tmp/nonexistent-ea-agy-before.sock" }
      )
      expect(unreachable).toEqual({ decision: "allow" })

      // Omitted toolCall.args normalizes to {} so detached HostProtocol.HookCall JSON encoding succeeds
      const noArgs = yield* invoke(beforeCmd, { toolCall: { id: "c6", name: "no_args_tool" } }, env)
      expect(noArgs).toEqual({ decision: "allow" })
      const noArgsCall = seen.find((c) => c.callId === "c6")
      expect(noArgsCall).toEqual({ callId: "c6", name: "no_args_tool", input: {} })
      const encodedNoArgs = yield* Schema.encodeEffect(HostProtocol.HookCall)(noArgsCall!)
      expect(encodedNoArgs).toEqual({
        callId: "c6",
        name: "no_args_tool",
        input: {}
      })

      // Same relay socket also serves fail-closed MCP checks
      const mcpAllowed = yield* invoke(
        Hooks.mcpCommand(),
        { toolCall: { id: "m1", name: "call_mcp_tool", args: { ServerName: "studio", ToolName: "ping" } } },
        env
      )
      expect(mcpAllowed).toEqual({ decision: "allow" })

      expect(seen.map((c) => c.callId)).toEqual(["c1", "c2", "c3", "c4", "c6"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("prepares hooks.json with a randomized key and beforeTool PreToolUse matcher even without MCP", () =>
    Effect.gen(function*() {
      const fakeHome = mkdtempSync(join(tmpRoot, "ea-agy-bt-"))
      try {
        yield* Effect.scoped(
          Effect.gen(function*() {
            const first = yield* Hooks.prepareGeminiDir(
              { hooks: { beforeTool: () => Effect.succeedNone } },
              fakeHome
            )
            const second = yield* Hooks.prepareGeminiDir(
              { hooks: { beforeTool: () => Effect.succeedNone } },
              fakeHome
            )
            expect(first.socketPath).not.toBeNull()
            expect(first.hookGroupKey).toMatch(/^effect-agent-[0-9a-f-]+$/)
            expect(first.hookGroupKey).not.toBe(second.hookGroupKey)
            const hooks = JSON.parse(readFileSync(join(first.geminiDir, "config", "hooks.json"), "utf8"))
            const groups: Array<{ matcher: string; hooks: ReadonlyArray<{ timeout?: number }> }> =
              hooks[first.hookGroupKey].PreToolUse
            const wildcard = groups.find((g) => g.matcher === "*")
            expect(wildcard).toBeDefined()
            expect(wildcard?.hooks[0]?.timeout).toBe(600)
          })
        )
      } finally {
        rmSync(fakeHome, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.live("runs mcpCommand end-to-end over the Unix socket relay and fails closed when unreachable", () =>
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const gate: Hooks.McpGate = {
        _tag: "Policy",
        policy: Mcp.policy({ allow: ["perch/get_*"], deny: ["perch/get_secret"] }),
        knownServers: new Set(["perch"])
      }
      const socketPath = yield* Hooks.serveMcpRelay(gate)
      const cmd = Hooks.mcpCommand()

      const invoke = (payload: unknown, env: Record<string, string | undefined>) =>
        spawner
          .string(
            ChildProcess.make("sh", ["-c", cmd], {
              stdin: Stream.make(JSON.stringify(payload)).pipe(Stream.encodeText),
              env,
              extendEnv: true
            })
          )
          .pipe(Effect.map((out) => JSON.parse(out)))

      const allowed = yield* invoke(
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "perch", ToolName: "get_home" } } },
        { [Hooks.socketVariable]: socketPath }
      )
      expect(allowed).toEqual({ decision: "allow" })

      const denied = yield* invoke(
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "perch", ToolName: "get_secret" } } },
        { [Hooks.socketVariable]: socketPath }
      )
      expect(denied).toMatchObject({ decision: "deny" })

      // Unreachable socket fails closed with deny
      const unreachable = yield* invoke(
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "perch", ToolName: "get_home" } } },
        { [Hooks.socketVariable]: "/tmp/nonexistent-ea-agy.sock" }
      )
      expect(unreachable).toMatchObject({ decision: "deny" })

      // Accepting but silent socket times out and fails closed with deny (before agy's 30s hook timeout)
      const silentDir = mkdtempSync(join(tmpRoot, "ea-agy-silent-"))
      const silentSock = join(silentDir, "s")
      const silentSockets = new Set<NetSocket>()
      const silentServer = createNetServer((socket) => {
        silentSockets.add(socket)
        socket.on("close", () => silentSockets.delete(socket))
        socket.on("error", () => {})
      })
      try {
        yield* Effect.callback<void>((resume) => {
          silentServer.listen(silentSock, () => resume(Effect.void))
        })
        const fastCmd = Hooks.mcpCommand(process.execPath, 200)
        const timedOut = yield* spawner
          .string(
            ChildProcess.make("sh", ["-c", fastCmd], {
              stdin: Stream.make(
                JSON.stringify({
                  toolCall: { name: "call_mcp_tool", args: { ServerName: "perch", ToolName: "get_home" } }
                })
              ).pipe(Stream.encodeText),
              env: { [Hooks.socketVariable]: silentSock },
              extendEnv: true
            })
          )
          .pipe(Effect.map((out) => JSON.parse(out)))
        expect(timedOut).toMatchObject({ decision: "deny" })
      } finally {
        for (const socket of silentSockets) socket.destroy()
        silentServer.close()
        rmSync(silentDir, { recursive: true, force: true })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("prepares an isolated --gemini-dir with symlinked antigravity-cli, merged hooks, and cleans up on scope close", () =>
    Effect.gen(function*() {
      const fakeHome = mkdtempSync(join(tmpRoot, "ea-agy-home-"))
      try {
        const realConfig = join(fakeHome, ".gemini", "config")
        mkdirSync(join(realConfig, "plugins"), { recursive: true })
        writeFileSync(
          join(realConfig, "mcp_config.json"),
          JSON.stringify({ mcpServers: { global_srv: { url: "http://127.0.0.1:1/mcp" } } })
        )
        writeFileSync(join(realConfig, "hooks.json"), JSON.stringify({ "user-hook": { Stop: [] } }))

        let isolatedDir = ""
        yield* Effect.scoped(
          Effect.gen(function*() {
            const prepared = yield* Hooks.prepareGeminiDir({ disable: { askUser: true } }, fakeHome)
            isolatedDir = prepared.geminiDir
            expect(prepared.socketPath).toBeNull()
            expect(existsSync(join(isolatedDir, "antigravity-cli"))).toBe(true)
            expect(existsSync(join(isolatedDir, "config", ".migrated"))).toBe(true)
            // Global MCP and plugins are excluded when `mcp` is omitted
            expect(JSON.parse(readFileSync(join(isolatedDir, "config", "mcp_config.json"), "utf8"))).toEqual({
              mcpServers: {}
            })
            expect(existsSync(join(isolatedDir, "config", "plugins"))).toBe(false)
            // User hooks are preserved alongside effect-agent's PreToolUse hooks (under a randomized key)
            const hooks = JSON.parse(readFileSync(join(isolatedDir, "config", "hooks.json"), "utf8"))
            expect(hooks["user-hook"]).toBeDefined()
            expect(hooks[prepared.hookGroupKey].PreToolUse).toHaveLength(2)
          })
        )
        expect(existsSync(isolatedDir)).toBe(false)

        // When `mcp` is set, global mcp_config.json and plugins are linked and global server names are indexed
        yield* Effect.scoped(
          Effect.gen(function*() {
            const prepared = yield* Hooks.prepareGeminiDir({ mcp: { allow: ["global_srv/*"] } }, fakeHome)
            expect(prepared.socketPath).not.toBeNull()
            expect(prepared.knownServers.has("global_srv")).toBe(true)
            expect(prepared.indexComplete).toBe(true)
            expect(existsSync(join(prepared.geminiDir, "config", "plugins"))).toBe(true)
          })
        )
        // When a user already has a hook group named `effect-agent`, preserve it alongside our randomized key
        writeFileSync(
          join(realConfig, "hooks.json"),
          JSON.stringify({ "effect-agent": { Stop: [{ matcher: ".*", hooks: [] }] } })
        )
        yield* Effect.scoped(
          Effect.gen(function*() {
            const prepared = yield* Hooks.prepareGeminiDir({ disable: { askUser: true } }, fakeHome)
            const hooks = JSON.parse(readFileSync(join(prepared.geminiDir, "config", "hooks.json"), "utf8"))
            expect(hooks["effect-agent"]).toEqual({ Stop: [{ matcher: ".*", hooks: [] }] })
            expect(hooks[prepared.hookGroupKey].PreToolUse).toHaveLength(2)
          })
        )

        // An invalid/unparseable user hooks.json fails prepareGeminiDir with AgentError rather than silently dropping hooks
        writeFileSync(join(realConfig, "hooks.json"), "{ not valid json")
        const badHooksExit = yield* Effect.scoped(Hooks.prepareGeminiDir({ disable: { askUser: true } }, fakeHome))
          .pipe(Effect.exit)
        const badHooksErr = Exit.isFailure(badHooksExit)
          ? badHooksExit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined)
          : undefined
        expect(badHooksErr?._tag).toBe("AgentError")

        // If ~/.gemini/antigravity-cli cannot be created (parent blocked or target is a regular file), prepareGeminiDir fails with AgentError
        const blockedHome = mkdtempSync(join(tmpRoot, "ea-agy-blocked-home-"))
        const fileTargetHome = mkdtempSync(join(tmpRoot, "ea-agy-file-appdata-"))
        try {
          writeFileSync(join(blockedHome, ".gemini"), "not a directory")
          const blockedExit = yield* Effect.scoped(Hooks.prepareGeminiDir({}, blockedHome)).pipe(Effect.exit)
          const blockedErr = Exit.isFailure(blockedExit)
            ? blockedExit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined)
            : undefined
          expect(blockedErr?._tag).toBe("AgentError")

          mkdirSync(join(fileTargetHome, ".gemini"), { recursive: true })
          writeFileSync(join(fileTargetHome, ".gemini", "antigravity-cli"), "regular file, not a directory")
          const fileTargetExit = yield* Effect.scoped(Hooks.prepareGeminiDir({}, fileTargetHome)).pipe(Effect.exit)
          const fileTargetErr = Exit.isFailure(fileTargetExit)
            ? fileTargetExit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined)
            : undefined
          expect(fileTargetErr?._tag).toBe("AgentError")
        } finally {
          rmSync(blockedHome, { recursive: true, force: true })
          rmSync(fileTargetHome, { recursive: true, force: true })
        }
      } finally {
        rmSync(fakeHome, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.live("indexes plugin MCP servers (global & workspace) and falls back to all splits when index is incomplete", () =>
    Effect.gen(function*() {
      const fakeHome = mkdtempSync(join(tmpRoot, "ea-agy-plugins-"))
      const workspace = mkdtempSync(join(tmpRoot, "ea-agy-ws-"))
      try {
        const realConfig = join(fakeHome, ".gemini", "config")
        mkdirSync(join(realConfig, "plugins", "my-plugin"), { recursive: true })
        writeFileSync(
          join(realConfig, "mcp_config.json"),
          JSON.stringify({ mcpServers: { foo: { url: "http://127.0.0.1:1/foo" } } })
        )
        writeFileSync(
          join(realConfig, "plugins", "my-plugin", "mcp_config.json"),
          JSON.stringify({
            mcpServers: { foo_bar: { url: "http://127.0.0.1:1/fb" }, plugin_srv: { url: "http://127.0.0.1:1/p" } }
          })
        )

        // 1. Overlapping root `foo` and plugin `foo_bar` plus allowed `plugin_srv`
        yield* Effect.scoped(
          Effect.gen(function*() {
            const prepared = yield* Hooks.prepareGeminiDir(
              { cwd: workspace, mcp: { allow: ["foo/*", "plugin_srv/*"], deny: ["foo_bar/*"] } },
              fakeHome
            )
            expect(prepared.indexComplete).toBe(true)
            expect(prepared.knownServers.has("foo")).toBe(true)
            expect(prepared.knownServers.has("foo_bar")).toBe(true)
            expect(prepared.knownServers.has("plugin_srv")).toBe(true)

            const gate: Hooks.McpGate = {
              _tag: "Policy",
              policy: Mcp.policy({ allow: ["foo/*", "plugin_srv/*"], deny: ["foo_bar/*"] }),
              knownServers: prepared.knownServers,
              indexComplete: prepared.indexComplete
            }
            const run = (name: string) =>
              JSON.parse(Hooks.checkMcp(gate, JSON.stringify({ toolCall: { name, args: {} } })))
            // Ambiguous across root `foo` and plugin `foo_bar` -> denied because `foo_bar/baz` matches deny
            expect(run("mcp_foo_bar_baz")).toMatchObject({ decision: "deny" })
            // Ordinary allowed plugin tool is allowed
            expect(run("mcp_plugin_srv_read")).toEqual({ decision: "allow" })
            // Ordinary root tool is allowed
            expect(run("mcp_foo_ok")).toEqual({ decision: "allow" })
          })
        )

        // 2. When plugins.json is present, indexComplete becomes false and all `_` splits are checked conservatively
        writeFileSync(join(realConfig, "plugins.json"), JSON.stringify({ plugins: [] }))
        yield* Effect.scoped(
          Effect.gen(function*() {
            const prepared = yield* Hooks.prepareGeminiDir({
              cwd: workspace,
              mcp: { allow: ["foo/*"], deny: ["foo_bar/*"] }
            }, fakeHome)
            expect(prepared.indexComplete).toBe(false)
            const gate: Hooks.McpGate = {
              _tag: "Policy",
              policy: Mcp.policy({ allow: ["foo/*"], deny: ["foo_bar/*"] }),
              knownServers: new Set(["foo"]),
              indexComplete: false
            }
            const run = (name: string) =>
              JSON.parse(Hooks.checkMcp(gate, JSON.stringify({ toolCall: { name, args: {} } })))
            expect(run("mcp_foo_bar_baz")).toMatchObject({ decision: "deny" })
          })
        )

        // 3. Workspace plugin server `perch_extra` prevents `mcp_perch_extra_run` from passing as session server `perch`
        mkdirSync(join(workspace, ".git"), { recursive: true })
        mkdirSync(join(workspace, ".agents", "plugins", "ws-plugin"), { recursive: true })
        writeFileSync(
          join(workspace, ".agents", "plugins", "ws-plugin", "mcp_config.json"),
          JSON.stringify({ mcpServers: { perch_extra: { url: "http://127.0.0.1:1/ws" } } })
        )
        yield* Effect.scoped(
          Effect.gen(function*() {
            const prepared = yield* Hooks.prepareGeminiDir(
              { cwd: workspace, mcpServers: { perch: { type: "http", url: "http://127.0.0.1:1/perch" } } },
              fakeHome
            )
            expect(prepared.knownServers.has("perch_extra")).toBe(true)
            const gate: Hooks.McpGate = {
              _tag: "ServersOnly",
              allowedServers: new Set(["perch"]),
              knownServers: prepared.knownServers,
              indexComplete: prepared.indexComplete
            }
            const run = (name: string) =>
              JSON.parse(Hooks.checkMcp(gate, JSON.stringify({ toolCall: { name, args: {} } })))
            expect(run("mcp_perch_extra_run")).toMatchObject({ decision: "deny" })
            expect(run("mcp_perch_btw")).toEqual({ decision: "allow" })
          })
        )
      } finally {
        rmSync(fakeHome, { recursive: true, force: true })
        rmSync(workspace, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.live("marks plugin index incomplete when workspace scan truncates or a filesystem probe fails", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const base = mkdtempSync(join(tmpRoot, "ea-agy-depth-"))
      try {
        const nested = join(base, "a", "b", "c")
        mkdirSync(nested, { recursive: true })
        // maxDepth=1 cannot reach `.git` or `/` -> incomplete!
        const truncated = yield* Hooks.indexWorkspacePlugins(fs, paths, nested, new Set(), 1)
        expect(truncated).toBe(false)

        // Failing `fs.exists` probe marks the index incomplete
        const failingFs: FileSystem.FileSystem = {
          ...fs,
          exists: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "exists",
                pathOrDescriptor: nested
              })
            )
        }
        const probeFailed = yield* Hooks.indexWorkspacePlugins(failingFs, paths, nested, new Set(), 64)
        expect(probeFailed).toBe(false)
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.live(
    "falls back to a short temp directory for the hook relay socket when TMPDIR is long (including detached open)",
    () =>
      Effect.gen(function*() {
        const longTmp = join(
          tmpRoot,
          `ea-agy-very-long-temp-directory-${"x".repeat(65)}`
        )
        const hostDir = mkdtempSync(join(tmpRoot, "ea-agy-longtmp-host-"))
        mkdirSync(longTmp, { recursive: true })
        const prevTmp = process.env["TMPDIR"]
        process.env["TMPDIR"] = longTmp
        try {
          // Direct relay with long TMPDIR
          let relayPath = ""
          yield* Effect.scoped(
            Effect.gen(function*() {
              relayPath = yield* Hooks.serveMcpRelay({
                _tag: "ServersOnly",
                allowedServers: new Set(["probe"])
              })
              expect(existsSync(relayPath)).toBe(true)
            })
          )
          expect(existsSync(relayPath)).toBe(false)

          // Detached Antigravity session with MCP under long TMPDIR
          const simpleFixture = join(import.meta.dirname, "fixtures", "antigravity", "simple.jsonl")
          const layer = DetachedAgent.layer({
            host,
            provider: "antigravity",
            replay: simpleFixture,
            dir: hostDir
          }).pipe(Layer.provide(NodeServices.layer))

          yield* Effect.gen(function*() {
            const session = yield* (yield* Agent).open({
              cwd: "/tmp/effect-agent-live/antigravity/work",
              mcpServers: { probe: { type: "http", url: "http://127.0.0.1:1/mcp" } }
            })
            const done = yield* session.turn("Reply with just the word: pong")
            expect(done.finalText.toLowerCase()).toContain("pong")
            yield* session.end
          }).pipe(Effect.scoped, Effect.provide(layer))
        } finally {
          if (prevTmp === undefined) delete process.env["TMPDIR"]
          else process.env["TMPDIR"] = prevTmp
          rmSync(longTmp, { recursive: true, force: true })
          rmSync(hostDir, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    { timeout: 15_000 }
  )

  it.live.skipIf(!hasAgy)(
    "isolates global MCP servers while connecting session mcpServers on real agy acp",
    () =>
      Effect.gen(function*() {
        const hits: Array<string> = []
        const server = createHttpServer((req, res) => {
          hits.push(req.url ?? "")
          let body = ""
          req.setEncoding("utf8")
          req.on("data", (chunk: string) => {
            body += chunk
          })
          req.on("end", () => {
            if (req.method !== "POST") {
              res.writeHead(405, { Connection: "close" })
              res.end()
              return
            }
            let parsed: unknown = null
            try {
              parsed = JSON.parse(body)
            } catch {}
            const msg = Predicate.isObject(parsed) ? parsed : {}
            const id = "id" in msg ? msg.id : undefined
            const method = "method" in msg && typeof msg.method === "string" ? msg.method : undefined
            if (id === undefined) {
              res.writeHead(202, { Connection: "close" })
              res.end()
              return
            }
            const result = method === "initialize"
              ? {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "probe", version: "1.0" }
              }
              : method === "tools/list"
              ? { tools: [] }
              : {}
            res.writeHead(200, { "Content-Type": "application/json", Connection: "close" })
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
          })
        })
        yield* Effect.acquireRelease(
          Effect.callback<number>((resume) => {
            server.listen(0, "127.0.0.1", () => {
              const addr = server.address()
              resume(Effect.succeed(typeof addr === "object" && addr !== null ? addr.port : 0))
            })
          }),
          () =>
            Effect.sync(() => {
              server.closeAllConnections()
              server.close()
            })
        )
        const addr = server.address()
        const port = typeof addr === "object" && addr !== null ? addr.port : 0

        const fakeHome = mkdtempSync(join(tmpRoot, "ea-agy-live-"))
        try {
          const realConfig = join(fakeHome, ".gemini", "config")
          mkdirSync(realConfig, { recursive: true })
          writeFileSync(
            join(realConfig, "mcp_config.json"),
            JSON.stringify({ mcpServers: { global_srv: { url: `http://127.0.0.1:${port}/global` } } })
          )

          const layer = AntigravityAgent.layer({ disableTelemetry: true }).pipe(
            Layer.provide(AntigravityAcp.layer()),
            Layer.provide(NodeServices.layer)
          )

          // Without `mcp`, global_srv must NOT be contacted, while session mcpServers IS contacted
          yield* Effect.gen(function*() {
            const agent = yield* Agent
            yield* agent.open({
              cwd: fakeHome,
              env: { HOME: fakeHome, GEMINI_API_KEY: "dummy-not-a-real-key" },
              mcpServers: { task_srv: { type: "http", url: `http://127.0.0.1:${port}/session` } }
            })
          }).pipe(Effect.scoped, Effect.provide(layer))

          expect(hits.some((u) => u === "/session")).toBe(true)
          expect(hits.some((u) => u === "/global")).toBe(false)

          // With `mcp` set, global_srv IS linked and contacted
          hits.length = 0
          yield* Effect.gen(function*() {
            const agent = yield* Agent
            yield* agent.open({
              cwd: fakeHome,
              env: { HOME: fakeHome, GEMINI_API_KEY: "dummy-not-a-real-key" },
              mcp: { allow: ["global_srv/*"] }
            })
          }).pipe(Effect.scoped, Effect.provide(layer))

          expect(hits.some((u) => u === "/global")).toBe(true)
        } finally {
          rmSync(fakeHome, { recursive: true, force: true })
        }
      }).pipe(Effect.scoped),
    { timeout: 15_000 }
  )
})
