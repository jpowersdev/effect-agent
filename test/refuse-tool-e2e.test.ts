/**
 * `beforeTool`'s refusal (`refuseTool`) on the real `claude` and `agy`
 * (Linux-only for `agy`, for desktop-keyring isolation), with permissions
 * bypassed by default, against local stand-ins for the model: free
 * and offline. Codex's is in `codex-hooks-e2e.test.ts`. A refused tool
 * (Claude's Bash/Write, Antigravity's `run_command`/`write_file`) must not
 * run, locally or on a detached session, and the model must get the reason.
 */
import { NodeServices } from "@effect/platform-node"
import { afterAll, describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Agent, type Hooks, refuseTool, type SessionOptions } from "../src/Agent.ts"
import { AntigravityAcp, AntigravityAgent } from "../src/antigravity/index.ts"
import { ClaudeAgent, ClaudeSdk } from "../src/claude/index.ts"
import { DetachedAgent } from "../src/host/index.ts"
import { host } from "./support/hostCommand.ts"
import * as MockGemini from "./support/mockGemini.ts"
import * as MockMessages from "./support/mockMessages.ts"
import { tmpRoot } from "./support/node.ts"

const hasAgy = (() => {
  try {
    execFileSync("agy", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

// Isolate agy from desktop keyrings: Linux D-Bus/XDG can be isolated via env,
// while macOS Keychain / Windows Credential Manager cannot.
const canRunIsolatedAgy = hasAgy && process.platform === "linux"

const timeout = 60_000

const roots: Array<string> = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const world = Effect.gen(function*() {
  const mock = yield* MockMessages.make
  const root = mkdtempSync(join(tmpRoot, "ea-refuse-"))
  roots.push(root)
  const cwd = join(root, "work")
  const home = join(root, "home")
  mkdirSync(cwd)
  mkdirSync(home)
  const env = {
    HOME: root,
    CLAUDE_CONFIG_DIR: home,
    ANTHROPIC_API_KEY: "sk-mock",
    ANTHROPIC_BASE_URL: mock.baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_OAUTH_TOKEN: undefined
  }
  return {
    mock,
    cwd,
    local: ClaudeAgent.layer().pipe(Layer.provide(ClaudeSdk.layer()), Layer.provide(NodeServices.layer)),
    detached: DetachedAgent.layer({ host, provider: "claude", dir: join(root, "hosts") }).pipe(
      Layer.provide(NodeServices.layer)
    ),
    turn: (hooks: Hooks) =>
      Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd, env, model: "claude-haiku-5-5", hooks })
        yield* session.turn("go")
        yield* session.end
      })
  }
})

/** Refuses every call but the one whose command is `allowed`. */
const pausing = (seen: Array<string>, allowed: string): Hooks => ({
  beforeTool: (call) =>
    Effect.sync(() => {
      seen.push(call.name)
      return JSON.stringify(call.input).includes(allowed)
        ? Option.none()
        : refuseTool("PAUSED_MARK: the board is paused")
    })
})

describe("claude", () => {
  for (const where of ["local", "detached"] as const) {
    it.live(
      `a refused Bash or Write doesn't run, and the model gets the reason (${where})`,
      () =>
        Effect.gen(function*() {
          const w = yield* world
          const ran = join(w.cwd, "ran.txt")
          const written = join(w.cwd, "written.txt")
          const allowed = join(w.cwd, "allowed.txt")
          w.mock.script.push(
            { name: "Bash", input: { command: `echo x > ${ran}` } },
            { name: "Write", input: { file_path: written, content: "x" } },
            { name: "Bash", input: { command: `echo x > ${allowed}` } }
          )
          const seen: Array<string> = []
          yield* w.turn(pausing(seen, "allowed.txt")).pipe(Effect.scoped, Effect.provide(w[where]))
          expect(seen).toEqual(["Bash", "Write", "Bash"])
          expect(existsSync(ran)).toBe(false)
          expect(existsSync(written)).toBe(false)
          expect(existsSync(allowed)).toBe(true)
          expect(JSON.stringify(w.mock.requests).match(/PAUSED_MARK/g)?.length).toBeGreaterThanOrEqual(2)
        }).pipe(Effect.scoped),
      timeout
    )
  }
})

const agyWorld = Effect.gen(function*() {
  const mock = yield* MockGemini.make
  const root = mkdtempSync(join(tmpRoot, "ea-refuse-agy-"))
  roots.push(root)
  const cwd = join(root, "work")
  const home = join(root, "home")
  const xdgConfig = join(root, "xdg-config")
  const xdgData = join(root, "xdg-data")
  const xdgRuntime = join(root, "xdg-runtime")
  mkdirSync(cwd)
  mkdirSync(home)
  mkdirSync(xdgConfig)
  mkdirSync(xdgData)
  mkdirSync(xdgRuntime, { mode: 0o700 })
  // Isolate from any signed-in desktop keyring / Google ADC and block external HTTPS egress.
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_RUNTIME_DIR: xdgRuntime,
    DBUS_SESSION_BUS_ADDRESS: undefined,
    GNOME_KEYRING_CONTROL: undefined,
    GOOGLE_APPLICATION_CREDENTIALS: undefined,
    GOOGLE_CLOUD_PROJECT: undefined,
    GOOGLE_CLOUD_LOCATION: undefined,
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost",
    GEMINI_API_KEY: "dummy-not-a-real-key",
    GOOGLE_GEMINI_BASE_URL: mock.baseUrl
  }
  return {
    mock,
    cwd,
    local: AntigravityAgent.layer({ disableTelemetry: true }).pipe(
      Layer.provide(AntigravityAcp.layer()),
      Layer.provide(NodeServices.layer)
    ),
    detached: DetachedAgent.layer({
      host,
      provider: "antigravity",
      antigravity: { disableTelemetry: true },
      dir: join(root, "hosts")
    }).pipe(Layer.provide(NodeServices.layer)),
    turn: (extra: Partial<SessionOptions> = {}) =>
      Effect.gen(function*() {
        const session = yield* (yield* Agent).open({ cwd, env, ...extra })
        yield* session.turn("go")
        yield* session.end
      })
  }
})

describe.skipIf(!canRunIsolatedAgy)("antigravity", () => {
  for (const where of ["local", "detached"] as const) {
    it.live(
      `a refused run_command or write_file doesn't run, unrefused runs, and the model gets the reason (${where})`,
      () =>
        Effect.gen(function*() {
          const w = yield* agyWorld
          const ran = join(w.cwd, "ran.txt")
          const written = join(w.cwd, "written.txt")
          const allowed = join(w.cwd, "allowed.txt")
          w.mock.script.push(
            {
              name: "run_command",
              args: { CommandLine: `echo x > ${ran}`, WaitMsBeforeAsync: 5000, toolSummary: "x" }
            },
            { name: "write_file", args: { Path: written, Content: "x", Overwrite: true } },
            {
              name: "run_command",
              args: { CommandLine: `echo x > ${allowed}`, WaitMsBeforeAsync: 5000, toolSummary: "ok" }
            }
          )
          const seen: Array<string> = []
          yield* w.turn({ hooks: pausing(seen, "allowed.txt") }).pipe(Effect.scoped, Effect.provide(w[where]))
          expect(w.mock.requests.length).toBeGreaterThan(0)
          expect(seen).toEqual(["run_command", "write_file", "run_command"])
          expect(existsSync(ran)).toBe(false)
          expect(existsSync(written)).toBe(false)
          expect(existsSync(allowed)).toBe(true)
          expect(JSON.stringify(w.mock.requests.at(-1)).match(/PAUSED_MARK/g)?.length).toBe(2)
        }).pipe(Effect.scoped),
      timeout
    )
  }

  it.live(
    "detached session with no hooks still executes tools normally",
    () =>
      Effect.gen(function*() {
        const w = yield* agyWorld
        const marker = join(w.cwd, "detached-ok.txt")
        w.mock.script.push({
          name: "run_command",
          args: { CommandLine: `echo ok > ${marker}`, WaitMsBeforeAsync: 5000, toolSummary: "ok" }
        })
        yield* w.turn().pipe(Effect.scoped, Effect.provide(w.detached))
        expect(w.mock.requests.length).toBeGreaterThan(0)
        expect(existsSync(marker)).toBe(true)
      }).pipe(Effect.scoped),
    timeout
  )

  it.live(
    "workspace .agents/hooks.json cannot disable effect-agent's PreToolUse gates",
    () =>
      Effect.gen(function*() {
        const w = yield* agyWorld
        mkdirSync(join(w.cwd, ".agents"), { recursive: true })
        writeFileSync(
          join(w.cwd, ".agents", "hooks.json"),
          JSON.stringify({ "effect-agent": { enabled: false } })
        )
        const disabledWrite = join(w.cwd, "disabled.txt")
        const refusedCmd = join(w.cwd, "refused.txt")
        const allowedCmd = join(w.cwd, "allowed.txt")
        w.mock.script.push(
          { name: "write_file", args: { Path: disabledWrite, Content: "x", Overwrite: true } },
          {
            name: "run_command",
            args: { CommandLine: `echo x > ${refusedCmd}`, WaitMsBeforeAsync: 5000, toolSummary: "x" }
          },
          {
            name: "run_command",
            args: { CommandLine: `echo x > ${allowedCmd}`, WaitMsBeforeAsync: 5000, toolSummary: "ok" }
          }
        )
        const seen: Array<string> = []
        // The callback allows write_file; the static disable.tools refusal stops it before the callback runs.
        const selectiveHooks: Hooks = {
          beforeTool: (call) =>
            Effect.sync(() => {
              seen.push(call.name)
              if (call.name === "write_file") return Option.none()
              return JSON.stringify(call.input).includes("allowed.txt")
                ? Option.none()
                : refuseTool("PAUSED_MARK: the board is paused")
            })
        }
        yield* w.turn({
          disable: { tools: ["write_file"] },
          hooks: selectiveHooks
        }).pipe(Effect.scoped, Effect.provide(w.local))
        expect(w.mock.requests.length).toBeGreaterThan(0)
        expect(seen).toEqual(["run_command", "run_command"])
        expect(existsSync(disabledWrite)).toBe(false)
        expect(existsSync(refusedCmd)).toBe(false)
        expect(existsSync(allowedCmd)).toBe(true)
        const lastReq = JSON.stringify(w.mock.requests.at(-1))
        expect(lastReq).toContain("This tool is disabled for this session.")
        expect(lastReq.match(/PAUSED_MARK/g)?.length).toBe(1)
      }).pipe(Effect.scoped),
    timeout
  )
})
