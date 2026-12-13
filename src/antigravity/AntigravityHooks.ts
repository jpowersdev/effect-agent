/**
 * Session-scoped tool refusal, MCP isolation, and `SessionOptions.mcp` allow/deny
 * enforcement for Antigravity, built on `agy acp --gemini-dir <tempdir>` and
 * Antigravity's documented `config/hooks.json` (`PreToolUse`) and
 * `config/mcp_config.json` files.
 *
 * Each live session gets a scoped temporary `--gemini-dir`:
 * - `antigravity-cli` is symlinked to the user's real `~/.gemini/antigravity-cli`
 *   so authentication, saved conversations (`resume`, `fork`, `history`),
 *   artifacts, and CLI settings stay in place untouched.
 * - `config/mcp_config.json` is empty (`{"mcpServers":{}}`) when `SessionOptions.mcp`
 *   is omitted (so global MCP servers never connect), or symlinked to the user's
 *   real `~/.gemini/config/mcp_config.json` when `SessionOptions.mcp` is set.
 * - `config/hooks.json` merges any existing user hooks with an `effect-agent`
 *   entry whose `PreToolUse` hooks:
 *   - hard-refuse `disable.askUser`, `disable.subagents`, `disable.tools`, and
 *     MCP resource tools (`list_resources`, `read_resource`) via a static shell
 *     command (zero runtime subprocesses unless a refused tool is called), and
 *   - check every MCP tool call (`call_mcp_tool` and eager `mcp_<server>_<tool>`)
 *     fail-closed over a per-session Unix socket relay (when `mcp` or
 *     `mcpServers` is configured) or refuse all MCP calls statically (when
 *     neither is configured).
 *
 * @internal
 */
import {
  Array as Arr,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  pipe,
  Predicate,
  Record,
  Schema,
  type Scope,
  String as Str,
  Tracer
} from "effect"
import type { SessionOptions } from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import * as Json from "../internal/json.ts"
import * as Mcp from "../internal/mcp.ts"
import { createServer, maxSocketPathBytes, type Socket, tmpdir } from "../internal/node.ts"

const provider = "antigravity"

/**
 * Environment variable holding the per-session MCP check socket path.
 *
 * @internal
 */
export const socketVariable = "EFFECT_AGENT_ANTIGRAVITY_HOOKS"

/**
 * Antigravity's built-in tool for asking the user questions.
 *
 * @internal
 */
export const askUserTools: ReadonlyArray<string> = ["ask_question"]

/**
 * Antigravity's built-in tools for spawning or coordinating subagents/swarms.
 *
 * @internal
 */
export const subagentTools: ReadonlyArray<string> = [
  "invoke_subagent",
  "define_subagent",
  "send_message",
  "manage_subagents",
  "swarm",
  "run_workflow"
]

/**
 * Antigravity's built-in tools that read MCP resources (naming the server in
 * arguments rather than in an MCP tool name, so `mcp.allow` cannot cover them).
 *
 * @internal
 */
export const mcpResourceTools: ReadonlyArray<string> = ["list_resources", "read_resource"]

/**
 * Tools hard-refused via `PreToolUse` for this session.
 *
 * @internal
 */
export const refusedTools = (options: Pick<SessionOptions, "disable">): ReadonlyArray<string> => [
  ...new Set([
    ...(options.disable?.tools ?? []),
    ...(options.disable?.askUser === true ? askUserTools : []),
    ...(options.disable?.subagents === true ? subagentTools : []),
    ...mcpResourceTools
  ])
]

const shellQuote = (s: string) => `'${Str.replaceAll("'", `'\\''`)(s)}'`
const escapeRegex = (s: string) => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(s)

/**
 * Matches exact tool names in Antigravity `PreToolUse`.
 *
 * @internal
 */
export const refuseMatcher = (tools: ReadonlyArray<string>): string =>
  `^(${pipe(tools, Arr.map(escapeRegex), Arr.join("|"))})$`

/**
 * Matches Antigravity MCP tool invocations: default lazy `call_mcp_tool` and
 * eager `mcp_<server>_<tool>` (or `mcp__<server>__<tool>`).
 *
 * @internal
 */
export const mcpMatcher = "^(call_mcp_tool|mcp_.*)$"

/**
 * Static `PreToolUse` command that denies a disabled tool without spawning node/bun.
 *
 * @internal
 */
export const refuseCommand = `printf '%s' '{"decision":"deny","reason":"This tool is disabled for this session."}'`

/**
 * Static `PreToolUse` command that denies any MCP call when neither `mcp` nor `mcpServers` is set.
 *
 * @internal
 */
export const denyAllMcpCommand =
  `printf '%s' '{"decision":"deny","reason":"This MCP tool call was refused: MCP is disabled for this session."}'`

/**
 * Fail-closed relay script: sends stdin JSON to the session's Unix socket and
 * prints the JSON decision. On any error or empty response, prints a deny
 * decision so MCP calls never fail open. No single quotes (see `mcpCommand`).
 */
const mcpScript = Arr.join("")([
  `const deny=JSON.stringify({decision:"deny",reason:"This MCP tool call was refused: effect-agent could not check it."});`,
  `let done=false;const finish=(s)=>{if(done)return;done=true;process.stdout.write(s||deny)};`,
  `process.on("uncaughtException",()=>{finish(deny);process.exit(0)});`,
  `const c=require("node:net").connect(process.env.${socketVariable});`,
  `let i="",o="";`,
  `c.setEncoding("utf8");`,
  `c.on("data",(d)=>{o+=d});`,
  `c.on("error",()=>{finish(deny)});`,
  `c.on("close",()=>{finish(o)});`,
  `process.stdin.setEncoding("utf8");`,
  `process.stdin.on("data",(d)=>{i+=d});`,
  `process.stdin.on("end",()=>{c.write(i.replace(/\\n/g," ")+"\\n")});`
])

/**
 * Fail-closed `PreToolUse` command that checks an MCP call through the session relay.
 * If the runtime fails to start, the fallback `printf` still outputs a deny decision.
 *
 * @internal
 */
export const mcpCommand = (execPath: string = process.execPath): string =>
  `ELECTRON_RUN_AS_NODE=1 BUN_BE_BUN=1 ${shellQuote(execPath)} -e ${
    shellQuote(mcpScript)
  } || printf '%s' '{"decision":"deny","reason":"This MCP tool call was refused: effect-agent could not check it."}'`

// ---------------------------------------------------------------------------
// MCP policy evaluation
// ---------------------------------------------------------------------------

const PreToolUseInput = Schema.Struct({
  hookEventName: Schema.optionalKey(Schema.String),
  toolCall: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      name: Schema.String,
      args: Schema.optionalKey(Schema.Unknown)
    })
  )
})
const decodePreToolUse = Schema.decodeUnknownOption(Schema.fromJsonString(PreToolUseInput))

const isDots = (segment: string) => segment === "." || segment === ".."

const validSegment = (s: unknown): s is string =>
  typeof s === "string" && s !== "" && !Str.includes("/")(s) && !isDots(s)

/**
 * Extracts `server/tool` readings from an Antigravity `PreToolUse` MCP call.
 *
 * - `call_mcp_tool`: reads `{ ServerName, ToolName }` from `args`.
 * - `mcp__<server>__<tool>`: uses `Mcp.readings`.
 * - `mcp_<server>_<tool>` (eager):
 *   - When `indexComplete` is `true`, matches against `knownServers` (every
 *     server in `mcpServers`, `mcp_config.json`, and loaded plugin configs) so
 *     servers containing `_` resolve without false ambiguity; unknown servers
 *     produce `[]` (fail closed).
 *   - When `indexComplete` is `false` (e.g. `plugins.json` or an unreadable
 *     config may define additional servers), conservatively produces every
 *     possible `_` split so every interpretation must pass the policy.
 *
 * @internal
 */
export const mcpReadingsOf = (
  name: string,
  args: unknown,
  knownServers: ReadonlySet<string>,
  indexComplete = true
): ReadonlyArray<string> => {
  if (name === "call_mcp_tool") {
    if (!Predicate.isObject(args)) return []
    const server = "ServerName" in args ? args.ServerName : undefined
    const tool = "ToolName" in args ? args.ToolName : undefined
    if (!validSegment(server) || !validSegment(tool)) return []
    return [`${server}/${tool}`]
  }
  const seen = new Set<string>()
  const add = (reading: string) => {
    seen.add(reading)
  }
  // Both `mcp__<server>__<tool>` and eager `mcp_<server>_<tool>` can match names
  // whose server starts with `_` (e.g. `_build` -> `mcp__build_run` or `mcp__build__run`).
  // Collect readings from every applicable syntax so all valid interpretations pass policy.
  if (Mcp.isMcpTool(name)) {
    for (const reading of Mcp.readings(name)) add(reading)
  }
  if (Str.startsWith("mcp_")(name)) {
    const rest = Str.slice("mcp_".length)(name)
    if (!Str.includes("/")(rest)) {
      if (!indexComplete) {
        for (let at = 0; at < rest.length; at++) {
          if (!Str.startsWith("_", at)(rest)) continue
          const server = Str.slice(0, at)(rest)
          const tool = Str.slice(at + 1)(rest)
          if (validSegment(server) && validSegment(tool)) add(`${server}/${tool}`)
        }
      } else {
        for (const server of knownServers) {
          const prefix = `${server}_`
          if (!Str.startsWith(prefix)(rest)) continue
          const tool = Str.slice(prefix.length)(rest)
          if (validSegment(server) && validSegment(tool)) add(`${server}/${tool}`)
        }
      }
    }
  }
  return [...seen]
}

/**
 * Policy enforced by the MCP relay: either a compiled `SessionOptions.mcp` glob
 * policy, or a set of session-only `SessionOptions.mcpServers` names when `mcp` is
 * omitted.
 *
 * @internal
 */
export type McpGate =
  | {
    readonly _tag: "Policy"
    readonly policy: Mcp.Policy
    readonly knownServers: ReadonlySet<string>
    readonly indexComplete?: boolean
  }
  | {
    readonly _tag: "ServersOnly"
    readonly allowedServers: ReadonlySet<string>
    readonly knownServers?: ReadonlySet<string>
    readonly indexComplete?: boolean
  }

const denyMcp = (reason: string) => Json.stringify({ decision: "deny", reason: Mcp.refusalMessage(reason) })

/**
 * Evaluates one `PreToolUse` JSON line against `gate` and returns the JSON
 * decision string (`{"decision":"allow"}` or `{"decision":"deny","reason":...}`).
 * Always fails closed.
 *
 * @internal
 */
export const checkMcp = (gate: McpGate, line: string): string => {
  const decoded = decodePreToolUse(line)
  if (Option.isNone(decoded) || decoded.value.toolCall === undefined) {
    return denyMcp("effect-agent could not read the MCP tool call")
  }
  const { name, args } = decoded.value.toolCall
  const known = gate._tag === "Policy" ? gate.knownServers : (gate.knownServers ?? gate.allowedServers)
  const readings = mcpReadingsOf(name, args, known, gate.indexComplete ?? true)
  if (readings.length === 0) {
    return denyMcp(`${name} does not match any allowed MCP server`)
  }
  if (gate._tag === "ServersOnly") {
    for (const reading of readings) {
      const slash = Str.indexOf("/")(reading)
      const server = Option.isSome(slash) ? Str.slice(0, slash.value)(reading) : ""
      if (!gate.allowedServers.has(server)) {
        return denyMcp(`${reading} is not a server in mcpServers`)
      }
    }
    return Json.stringify({ decision: "allow" })
  }
  for (const reading of readings) {
    const slash = Str.indexOf("/")(reading)
    if (Option.isNone(slash)) return denyMcp(`${reading} is not a valid server/tool name`)
    const server = Str.slice(0, slash.value)(reading)
    const tool = Str.slice(slash.value + 1)(reading)
    const reason = Mcp.refusal(gate.policy, `mcp__${server}__${tool}`)
    if (reason !== null) return denyMcp(reason)
  }
  return Json.stringify({ decision: "allow" })
}

// ---------------------------------------------------------------------------
// hooks.json generation
// ---------------------------------------------------------------------------

interface HookMatcherGroup {
  readonly matcher: string
  readonly hooks: ReadonlyArray<{ readonly type: "command"; readonly command: string }>
}

/**
 * Builds the `"effect-agent"` entry for Antigravity's `config/hooks.json`.
 *
 * @internal
 */
export const hookEntry = (
  options: Pick<SessionOptions, "disable" | "mcp" | "mcpServers">,
  execPath?: string
): { readonly entry: { readonly PreToolUse: ReadonlyArray<HookMatcherGroup> }; readonly needsRelay: boolean } => {
  const groups: Array<HookMatcherGroup> = []
  const refused = refusedTools(options)
  if (refused.length > 0) {
    groups.push({ matcher: refuseMatcher(refused), hooks: [{ type: "command", command: refuseCommand }] })
  }
  const hasMcp = options.mcp !== undefined
  const hasServers = Record.keys(options.mcpServers ?? {}).length > 0
  if (hasMcp || hasServers) {
    groups.push({ matcher: mcpMatcher, hooks: [{ type: "command", command: mcpCommand(execPath) }] })
  } else {
    groups.push({ matcher: mcpMatcher, hooks: [{ type: "command", command: denyAllMcpCommand }] })
  }
  return { entry: { PreToolUse: groups }, needsRelay: hasMcp || hasServers }
}

// ---------------------------------------------------------------------------
// Unix socket relay
// ---------------------------------------------------------------------------

const shortSocketPath = (
  fs: FileSystem.FileSystem,
  paths: Path.Path
): Effect.Effect<string, AgentError, Scope.Scope> =>
  Effect.gen(function*() {
    const mapDirError = Effect.mapError((cause: unknown) =>
      AgentError.make({ message: "cannot make a directory for the Antigravity hooks socket", provider, cause })
    )
    const fallbackRoot = "/tmp"
    const tryFallback = () =>
      Effect.gen(function*() {
        const hasFallback = yield* fs.exists(fallbackRoot).pipe(Effect.orElseSucceed(() => false))
        if (!hasFallback) return null
        const dir = yield* fs.makeTempDirectoryScoped({ directory: fallbackRoot, prefix: "ea-agy-" }).pipe(mapDirError)
        yield* fs.chmod(dir, 0o700).pipe(Effect.ignore)
        return dir
      })

    const estimated = paths.join(tmpdir(), "ea-agy-hooks-123456", "s")
    let dir: string
    if (Buffer.byteLength(estimated) > maxSocketPathBytes) {
      const fb = yield* tryFallback()
      dir = fb ?? (yield* fs.makeTempDirectoryScoped({ prefix: "ea-agy-hooks-" }).pipe(mapDirError))
    } else {
      dir = yield* fs.makeTempDirectoryScoped({ prefix: "ea-agy-hooks-" }).pipe(mapDirError)
      if (Buffer.byteLength(paths.join(dir, "s")) > maxSocketPathBytes) {
        const fb = yield* tryFallback()
        if (fb !== null) {
          yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
          dir = fb
        }
      }
    }
    const path = paths.join(dir, "s")
    if (Buffer.byteLength(path) > maxSocketPathBytes) {
      return yield* AgentError.make({ message: `cannot serve hooks on ${path}: too long for a unix socket`, provider })
    }
    return path
  })

/**
 * Serves the fail-closed MCP check relay on a scoped Unix socket.
 *
 * @internal
 */
export const serveMcpRelay = (
  gate: McpGate
): Effect.Effect<string, AgentError, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const context = yield* Effect.context()
    const run = Effect.runForkWith(Context.omit(Tracer.ParentSpan)(context))
    const path = yield* shortSocketPath(fs, paths)
    return yield* Effect.acquireRelease(
      Effect.callback<
        { readonly path: string; readonly stop: () => void; readonly running: Set<Fiber.Fiber<void>> },
        AgentError
      >(
        (resume) => {
          const sockets = new Set<Socket>()
          const running = new Set<Fiber.Fiber<void>>()
          const server = createServer((socket) => {
            sockets.add(socket)
            let input = ""
            let handled = false
            socket.setEncoding("utf8")
            socket.on("error", () => {})
            socket.on("close", () => {
              sockets.delete(socket)
            })
            socket.on("data", (data: string) => {
              input += data
              const end = Str.indexOf("\n")(input)
              if (Option.isNone(end) || handled) return
              handled = true
              const line = Str.slice(0, end.value)(input)
              const fiber = Effect.sync(() => checkMcp(gate, line)).pipe(
                Effect.map((output) => void socket.end(output)),
                run
              )
              running.add(fiber)
              fiber.addObserver(() => running.delete(fiber))
            })
          })
          const stop = () => {
            server.close()
            for (const socket of sockets) socket.destroy()
          }
          server.once("error", (cause) => {
            stop()
            resume(Effect.fail(AgentError.make({ message: `cannot serve hooks on ${path}`, provider, cause })))
          })
          server.listen(path, () => resume(Effect.succeed({ path, stop, running })))
        }
      ),
      ({ stop, running }) =>
        Effect.andThen(
          Effect.sync(stop),
          Effect.withFiber((self) => Fiber.interruptAll(Arr.filter(running, (call) => call.id !== self.id)))
        )
    ).pipe(Effect.map((served) => served.path))
  })

// ---------------------------------------------------------------------------
// Scoped --gemini-dir preparation
// ---------------------------------------------------------------------------

const McpConfigFile = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})
const decodeMcpConfig = Schema.decodeUnknownOption(Schema.fromJsonString(McpConfigFile))
const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/**
 * Prepared per-session `--gemini-dir` isolation and optional MCP relay socket.
 *
 * @internal
 */
export interface PreparedSessionDir {
  readonly geminiDir: string
  readonly socketPath: string | null
  readonly knownServers: ReadonlySet<string>
  readonly indexComplete: boolean
}

const configEntriesToSkip = (allowGlobalMcp: boolean): ReadonlySet<string> =>
  new Set([
    "hooks.json",
    "mcp_config.json",
    ".migrated",
    // Plugins (and plugins.json) can bundle their own mcp_config.json; skip them when MCP is isolated.
    ...(!allowGlobalMcp ? ["plugins", "plugins.json"] : [])
  ])

const mapFsError = (what: string) =>
  Effect.mapError((cause: unknown) =>
    AgentError.make({ message: `cannot prepare Antigravity session dir (${what})`, provider, cause })
  )

const indexMcpConfigFile = (
  fs: FileSystem.FileSystem,
  filePath: string,
  knownServers: Set<string>
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    const exists = yield* Effect.option(fs.exists(filePath))
    if (Option.isNone(exists)) return false
    if (!exists.value) return true
    const raw = yield* Effect.option(fs.readFileString(filePath))
    if (Option.isNone(raw)) return false
    const parsed = decodeMcpConfig(raw.value)
    if (Option.isNone(parsed)) return false
    if (parsed.value.mcpServers !== undefined) {
      for (const name of Record.keys(parsed.value.mcpServers)) knownServers.add(name)
    }
    return true
  })

const indexPluginsInRoot = (
  fs: FileSystem.FileSystem,
  paths: Path.Path,
  rootDir: string,
  knownServers: Set<string>
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    let complete = true
    // `plugins.json` can register arbitrary external plugin directories.
    const hasPluginsJson = yield* Effect.option(fs.exists(paths.join(rootDir, "plugins.json")))
    if (Option.isNone(hasPluginsJson) || hasPluginsJson.value) complete = false

    const pluginsDir = paths.join(rootDir, "plugins")
    const hasPluginsDir = yield* Effect.option(fs.exists(pluginsDir))
    if (Option.isNone(hasPluginsDir)) return false
    if (!hasPluginsDir.value) return complete

    const entries = yield* Effect.option(fs.readDirectory(pluginsDir))
    if (Option.isNone(entries)) return false

    for (const entry of entries.value) {
      const mcpPath = paths.join(pluginsDir, entry, "mcp_config.json")
      const ok = yield* indexMcpConfigFile(fs, mcpPath, knownServers)
      if (!ok) complete = false
    }
    return complete
  })

const workspaceCustomizationNames: ReadonlyArray<string> = [".agents", ".agent", "_agents", "_agent"]

/** @internal */
export const indexWorkspacePlugins = (
  fs: FileSystem.FileSystem,
  paths: Path.Path,
  cwd: string | undefined,
  knownServers: Set<string>,
  maxDepth = 64
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    if (cwd === undefined || cwd === "") return true
    let complete = true
    let reachedBoundary = false
    let dir = paths.resolve(cwd)
    for (let depth = 0; depth < maxDepth; depth++) {
      for (const sub of workspaceCustomizationNames) {
        const root = paths.join(dir, sub)
        const exists = yield* Effect.option(fs.exists(root))
        if (Option.isNone(exists)) {
          complete = false
          continue
        }
        if (!exists.value) continue
        const ok = yield* indexPluginsInRoot(fs, paths, root, knownServers)
        if (!ok) complete = false
      }
      const hasGit = yield* Effect.option(fs.exists(paths.join(dir, ".git")))
      const parent = paths.dirname(dir)
      if (Option.isNone(hasGit)) {
        complete = false
        if (parent === dir) {
          reachedBoundary = true
          break
        }
      } else if (hasGit.value || parent === dir) {
        reachedBoundary = true
        break
      }
      dir = parent
    }
    if (!reachedBoundary) complete = false
    return complete
  })

/**
 * Prepares a scoped temporary `--gemini-dir` for one `agy acp` session:
 * symlinks `antigravity-cli` to the user's real `~/.gemini/antigravity-cli`,
 * isolates or links `config/mcp_config.json`, writes `config/hooks.json`, and
 * starts the MCP check socket relay when needed.
 *
 * @internal
 */
export const prepareGeminiDir = (
  options: Pick<SessionOptions, "disable" | "mcp" | "mcpServers"> & { readonly cwd?: string },
  homeDir: string | undefined
): Effect.Effect<PreparedSessionDir, AgentError, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path

    const geminiDir = yield* fs.makeTempDirectoryScoped({ prefix: "ea-agy-dir-" }).pipe(mapFsError("temp dir"))
    const configDir = paths.join(geminiDir, "config")
    yield* fs.makeDirectory(configDir, { recursive: true, mode: 0o700 }).pipe(mapFsError("config dir"))
    // Prevent Antigravity's first-run migrator from overwriting our isolated config.
    yield* fs.writeFileString(paths.join(configDir, ".migrated"), "").pipe(mapFsError(".migrated"))

    const realGemini = homeDir !== undefined && homeDir !== "" ? paths.join(homeDir, ".gemini") : null
    const realConfig = realGemini !== null ? paths.join(realGemini, "config") : null

    if (realGemini !== null) {
      const realAppData = paths.join(realGemini, "antigravity-cli")
      const appDataExists = yield* fs.exists(realAppData).pipe(mapFsError("check antigravity-cli dir"))
      if (appDataExists) {
        const info = yield* fs.stat(realAppData).pipe(mapFsError("stat antigravity-cli dir"))
        if (info.type !== "Directory") {
          return yield* AgentError.make({
            message: `cannot prepare Antigravity session dir (${realAppData} is not a directory)`,
            provider
          })
        }
      } else {
        yield* fs.makeDirectory(realAppData, { recursive: true }).pipe(mapFsError("create antigravity-cli dir"))
      }
      yield* fs.symlink(realAppData, paths.join(geminiDir, "antigravity-cli")).pipe(
        mapFsError("symlink antigravity-cli")
      )
    }

    const allowGlobalMcp = options.mcp !== undefined
    const knownServers = new Set<string>(Record.keys(options.mcpServers ?? {}))
    let indexComplete = true

    // Symlink other user config entries (rules, skills, config.json, projects, etc.).
    const realConfigProbe = realConfig !== null ? yield* Effect.option(fs.exists(realConfig)) : Option.some(false)
    if (allowGlobalMcp && Option.isNone(realConfigProbe)) indexComplete = false
    const realConfigExists = realConfig !== null && Option.isSome(realConfigProbe) && realConfigProbe.value
    if (realConfig !== null && realConfigExists) {
      const skip = configEntriesToSkip(allowGlobalMcp)
      const entries = yield* fs.readDirectory(realConfig).pipe(Effect.orElseSucceed(() => [] as Array<string>))
      for (const name of entries) {
        if (skip.has(name)) continue
        yield* fs.symlink(paths.join(realConfig, name), paths.join(configDir, name)).pipe(Effect.ignore)
      }
    }

    // MCP config: empty when isolated; symlinked + server names indexed (including plugins) when `mcp` is set.
    const realMcpPath = realConfig !== null ? paths.join(realConfig, "mcp_config.json") : null
    const realMcpProbe = realMcpPath !== null ? yield* Effect.option(fs.exists(realMcpPath)) : Option.some(false)
    if (allowGlobalMcp && Option.isNone(realMcpProbe)) indexComplete = false
    const realMcpExists = realMcpPath !== null && Option.isSome(realMcpProbe) && realMcpProbe.value
    if (allowGlobalMcp && realMcpPath !== null && realMcpExists) {
      yield* fs.symlink(realMcpPath, paths.join(configDir, "mcp_config.json")).pipe(
        mapFsError("symlink mcp_config.json")
      )
      const rootOk = yield* indexMcpConfigFile(fs, realMcpPath, knownServers)
      if (!rootOk) indexComplete = false
    } else {
      yield* fs.writeFileString(paths.join(configDir, "mcp_config.json"), "{\"mcpServers\":{}}\n").pipe(
        mapFsError("write mcp_config.json")
      )
    }
    if (allowGlobalMcp && realConfig !== null && realConfigExists) {
      const globalPluginsOk = yield* indexPluginsInRoot(fs, paths, realConfig, knownServers)
      if (!globalPluginsOk) indexComplete = false
    }
    const workspacePluginsOk = yield* indexWorkspacePlugins(fs, paths, options.cwd, knownServers)
    if (!workspacePluginsOk) indexComplete = false

    // Hooks config: preserve any existing user hooks and add our PreToolUse gates.
    // Fail loudly if an existing hooks.json cannot be read or parsed rather than silently dropping user hooks.
    let existingHooks: Record<string, unknown> = {}
    const realHooksPath = realConfig !== null ? paths.join(realConfig, "hooks.json") : null
    const realHooksExists = realHooksPath !== null &&
      (yield* fs.exists(realHooksPath).pipe(mapFsError("check hooks.json")))
    if (realHooksPath !== null && realHooksExists) {
      const rawHooks = yield* fs.readFileString(realHooksPath).pipe(mapFsError("read hooks.json"))
      const parsed = decodeJsonObject(rawHooks)
      if (Option.isNone(parsed)) {
        return yield* AgentError.make({
          message: `cannot prepare Antigravity session dir (invalid hooks.json at ${realHooksPath})`,
          provider
        })
      }
      existingHooks = { ...parsed.value }
    }
    const { entry, needsRelay } = hookEntry(options)
    let groupKey = "effect-agent"
    for (let n = 1; groupKey in existingHooks; n++) {
      groupKey = `effect-agent-${n}`
    }
    const hooksConfig = { ...existingHooks, [groupKey]: entry }
    yield* fs.writeFileString(paths.join(configDir, "hooks.json"), `${Json.stringify(hooksConfig)}\n`).pipe(
      mapFsError("write hooks.json")
    )

    let socketPath: string | null = null
    if (needsRelay) {
      const gate: McpGate = options.mcp !== undefined
        ? { _tag: "Policy", policy: Mcp.policy(options.mcp), knownServers, indexComplete }
        : {
          _tag: "ServersOnly",
          allowedServers: new Set(Record.keys(options.mcpServers ?? {})),
          knownServers,
          indexComplete
        }
      socketPath = yield* serveMcpRelay(gate)
    }

    return { geminiDir, socketPath, knownServers, indexComplete }
  })
