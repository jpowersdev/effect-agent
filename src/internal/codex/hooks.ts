/**
 * `SessionOptions.hooks` and refused tools on Codex, built on its command hooks.
 *
 * Codex runs a command for each hook, with the call as JSON on stdin, so the
 * functions in `SessionOptions.hooks` are reached through a relay: a one-line
 * script, run by this process's own runtime (node or bun), that sends the call
 * over a unix socket and prints the answer. The socket's path reaches it in an
 * environment variable, so the command is the same for every session.
 *
 * A tool that can't be removed is refused by a hook that needs no relay: a
 * shell command that exits 2, matched by tool name. The model still sees the
 * tool, and gets the refusal as its result.
 *
 * `SessionOptions.mcp` is checked through the relay, so that the session's own
 * process decides each MCP call, but by a command that fails closed: it lets
 * the call run only if the session says so, and refuses it if the session
 * can't be reached, or the runtime can't start. Codex names an MCP tool
 * `mcp__<server>__<tool>` in a hook, even where the model sees it in a
 * namespace or (with `features.non_prefixed_mcp_tool_names`) unprefixed, and
 * runs the hook for calls from code mode's `exec` too.
 *
 * Hooks can't be set per thread, so they are `-c` flags on app-server. Codex
 * skips hooks it doesn't trust: `hooks.state` records a hook's hash as trusted
 * (undocumented; `--dangerously-bypass-hook-trust` isn't accepted by
 * app-server, and would trust a repository's hooks too). Only hooks from these
 * flags are named, so hooks in the user's config keep whatever trust they have.
 * Where `features.hooks` is off, Codex lists none of these hooks. As on Claude,
 * whose `disableAllHooks` stops hooks from settings but not a session's own, they
 * run anyway and the user's stay off: hooks go on for this process, and
 * `hooks.state` disables every hook but these and managed ones. A managed policy
 * that stops these from running can't be overridden, unlike on Claude: `open`
 * fails, and a detached session that needs them for neither `hooks` nor `disable`
 * opens without them.
 * The agent's commands inherit the variable and could call the socket; they
 * run with full access anyway, as the same user.
 * `beforeTool`'s refusal is PreToolUse's JSON deny, through the same relay.
 * All of this was verified on 0.162.1 by `test/codex-hooks-e2e.test.ts`.
 *
 * Not covered, because Codex runs no hooks for them: hosted tools such as web
 * search (which has its own switch), and `write_stdin` (likewise). A failed
 * `apply_patch` runs no `PostToolUse`, so `afterTool` doesn't see it.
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
  Record,
  Schema,
  type Scope,
  String as Str,
  Tracer
} from "effect"
import { type Hooks, isToolRefusal } from "../../Agent.ts"
import { AgentError } from "../../AgentError.ts"
import * as Json from "../json.ts"
import * as Mcp from "../mcp.ts"
import { createServer, maxSocketPathBytes, type Socket, tmpdir } from "../node.ts"
import * as P from "./protocol.ts"

/**
 * Where the relay finds its session's socket.
 *
 * @internal
 */
export const socketVariable = "EFFECT_AGENT_CODEX_HOOKS"

/**
 * Sends stdin to the socket and prints the answer. Always exits 0: a hook that
 * can't reach the session adds nothing, like one that fails. No single quotes
 * (see `relayCommand`), and raw newlines can only be JSON whitespace, so one
 * line is one call.
 */
const relayScript = Arr.join("")([
  `process.on("uncaughtException",()=>process.exit(0));`,
  `const c=require("node:net").connect(process.env.${socketVariable});`,
  `let i="",o="";`,
  `c.setEncoding("utf8");`,
  `c.on("data",(d)=>{o+=d});`,
  `c.on("error",()=>{});`,
  `c.on("close",()=>{process.stdout.write(o)});`,
  `process.stdin.setEncoding("utf8");`,
  `process.stdin.on("data",(d)=>{i+=d});`,
  `process.stdin.on("end",()=>{c.write(i.replace(/\\n/g," ")+"\\n")});`
])

/**
 * Internal deadline for `mcpCommand` waiting on the session relay. Kept short
 * so a silent or hung relay still fails closed (exit 2) before Codex's own
 * hook command timeout kills the process.
 */
const mcpRelayTimeoutMs = 10_000

/**
 * Sends stdin to the socket as an MCP check, and exits 0 only if the answer is
 * `allow`; otherwise it prints the answer (the refusal) and fails, which
 * `mcpCommand` turns into a refusal. On error, empty response, or timeout,
 * prints a fail-closed refusal and exits non-zero. No single quotes (see
 * `relayCommand`).
 */
const makeMcpScript = (timeoutMs: number) =>
  Arr.join("")([
    `const deny="This MCP tool call was refused: effect-agent could not check it.";`,
    `let done=false,t;const finish=(ok,s)=>{if(done)return;done=true;clearTimeout(t);if(ok)process.exit(0);process.stderr.write(s||deny);process.exit(1)};`,
    `process.on("uncaughtException",()=>finish(false,deny));`,
    `const c=require("node:net").connect(process.env.${socketVariable});`,
    `t=setTimeout(()=>{try{c.destroy()}catch{};finish(false,deny)},${timeoutMs});`,
    `let i="",o="";`,
    `c.setEncoding("utf8");`,
    `c.on("data",(d)=>{o+=d});`,
    `c.on("error",()=>{finish(false,deny)});`,
    `c.on("close",()=>{finish(o==="allow",o)});`,
    `process.stdin.setEncoding("utf8");`,
    `process.stdin.on("data",(d)=>{i+=d});`,
    `process.stdin.on("end",()=>{c.write("mcp "+i.replace(/\\n/g," ")+"\\n")});`
  ])

const shellQuote = (s: string) => `'${Str.replaceAll("'", `'\\''`)(s)}'`

/**
 * The hook command that relays to the session.
 *
 * @internal
 */
export const relayCommand = (execPath: string = process.execPath): string =>
  // In an Electron app or a compiled Bun binary, `execPath` is the app; these make it the runtime, for this command only.
  `ELECTRON_RUN_AS_NODE=1 BUN_BE_BUN=1 ${shellQuote(execPath)} -e ${shellQuote(relayScript)}`

/**
 * The hook command that checks an MCP call against `SessionOptions.mcp`. Anything
 * but the session's `allow`, including a runtime that won't start or a relay
 * that does not answer within `timeoutMs`, exits 2, which refuses the call.
 *
 * @internal
 */
export const mcpCommand = (execPath: string = process.execPath, timeoutMs: number = mcpRelayTimeoutMs): string =>
  `ELECTRON_RUN_AS_NODE=1 BUN_BE_BUN=1 ${shellQuote(execPath)} -e ${shellQuote(makeMcpScript(timeoutMs))} || exit 2`

/**
 * Matches MCP tools by the name a hook sees.
 *
 * @internal
 */
export const mcpMatcher = "^mcp__"

/**
 * The hook command that refuses a tool call.
 *
 * @internal
 */
export const refuseCommand = `echo 'This tool is disabled for this session.' >&2; exit 2`

const escapeRegex = (s: string) => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(s)

/**
 * Matches the tools by the name a hook sees. Tools in Codex's `collaboration`
 * namespace (multi-agent v2) arrive with the namespace as a prefix.
 *
 * @internal
 */
export const refuseMatcher = (tools: ReadonlyArray<string>): string =>
  `^(collaboration)?(${pipe(tools, Arr.map(escapeRegex), Arr.join("|"))})$`

/**
 * The app-server flags for a session's hooks.
 *
 * @internal
 */
export interface Plan {
  readonly flags: ReadonlyArray<string>
  /** How many hooks the flags define, each running one of `commands`. */
  readonly hookCount: number
  readonly commands: ReadonlySet<string>
  /** Whether the session must serve the relay. */
  readonly relay: boolean
}

const toml = (s: string) => Json.stringify(s)

/**
 * What in `CodexAgent.layer`'s `config` would stop hooks; null if nothing would.
 * That config applies when the thread starts, after hooks are verified, and
 * nothing can check them afterwards. A `hooks` key there stops these ones even
 * if it's empty (verified on 0.162.1).
 *
 * @internal
 */
export const stoppedByConfig = (config: Readonly<Record<string, P.JsonValue>> | undefined): string | null => {
  if (config === undefined) return null
  const features = config["features"]
  const nestedHooks = typeof features === "object" && features !== null && "hooks" in features
    ? features.hooks
    : undefined
  if (config["features.hooks"] === false || nestedHooks === false) return "features.hooks"
  return pipe(
    Record.keys(config),
    Arr.findFirst((key) => key === "hooks" || Str.startsWith("hooks.")(key)),
    Option.getOrNull
  )
}

const flag = (
  event: string,
  groups: ReadonlyArray<string>
) => (groups.length > 0 ? ["-c", `hooks.${event}=[${Arr.join(groups, ",")}]`] : [])

const group = (matcher: string | null, command: string) =>
  `{${matcher !== null ? `matcher=${toml(matcher)},` : ""}hooks=[{type="command",command=${toml(command)}}]}`

/**
 * The flags for `hooks`, the tools to refuse and, with `mcp`, the MCP check;
 * null if there's nothing to install.
 *
 * @internal
 */
export const plan = (
  hooks: Hooks | undefined,
  refused: ReadonlyArray<string>,
  mcp = false,
  execPath?: string
): Plan | null => {
  const command = relayCommand(execPath)
  const check = mcpCommand(execPath)
  const refuse = refused.length > 0 ? [group(refuseMatcher(refused), refuseCommand)] : []
  const checks = mcp ? [group(mcpMatcher, check)] : []
  const before = hooks?.beforeTool !== undefined ? [group("*", command)] : []
  const after = hooks?.afterTool !== undefined ? [group("*", command)] : []
  const stop = hooks?.beforeStop !== undefined ? [group(null, command)] : []
  const relayed = before.length + after.length + stop.length
  if (relayed + refuse.length + checks.length === 0) return null
  return {
    flags: [
      ...flag("PreToolUse", [...refuse, ...checks, ...before]),
      ...flag("PostToolUse", after),
      ...flag("Stop", stop)
    ],
    hookCount: relayed + refuse.length + checks.length,
    commands: new Set([
      ...(refuse.length > 0 ? [refuseCommand] : []),
      ...(checks.length > 0 ? [check] : []),
      ...(relayed > 0 ? [command] : [])
    ]),
    relay: relayed + checks.length > 0
  }
}

/**
 * The hooks in a `hooks/list` answer that came from the plan's flags.
 *
 * @internal
 */
export const ownHooks = (hookPlan: Plan, listed: P.HooksListResponse): ReadonlyArray<P.HookMetadata> =>
  pipe(
    listed.data,
    Arr.flatMap((entry) => entry.hooks),
    Arr.filter((h) => h.source === "sessionFlags" && h.command !== undefined && hookPlan.commands.has(h.command))
  )

/**
 * The hooks in a `hooks/list` answer that stay off when hooks are off in config:
 * all but the plan's and managed ones, which run regardless, as on Claude.
 *
 * @internal
 */
export const otherHooks = (hookPlan: Plan, listed: P.HooksListResponse): ReadonlyArray<P.HookMetadata> => {
  const own = new Set(Arr.map(ownHooks(hookPlan, listed), (h) => h.key))
  return pipe(
    listed.data,
    Arr.flatMap((entry) => entry.hooks),
    Arr.filter((h) => !own.has(h.key) && !h.isManaged)
  )
}

/**
 * Turns hooks on for one process, where config has them off.
 *
 * @internal
 */
export const hooksOn: ReadonlyArray<string> = ["-c", "features.hooks=true"]

/**
 * The flags that mark these hooks as trusted, and disable `others`.
 *
 * @internal
 */
export const stateFlags = (
  own: ReadonlyArray<P.HookMetadata>,
  others: ReadonlyArray<P.HookMetadata> = []
): ReadonlyArray<string> =>
  own.length + others.length === 0
    ? []
    : [
      "-c",
      `hooks.state={${
        Arr.join([
          ...Arr.map(own, (h) => `${toml(h.key)}={trusted_hash=${toml(h.currentHash)}}`),
          ...Arr.map(others, (h) => `${toml(h.key)}={enabled=false}`)
        ], ",")
      }}`
    ]

/**
 * Why Codex wouldn't run the plan's hooks; null if it will. A session whose
 * hooks are skipped would silently run tools it was told to refuse.
 *
 * @internal
 */
export const notRunnable = (hookPlan: Plan, listed: P.HooksListResponse): string | null => {
  const own = ownHooks(hookPlan, listed)
  if (own.length !== hookPlan.hookCount) {
    return `Codex found ${own.length} of effect-agent's ${hookPlan.hookCount} hooks (is a managed policy turning hooks off, or restricting them to managed ones?)`
  }
  const stopped = Arr.filter(own, (h) => !h.enabled || (h.trustStatus !== "trusted" && h.trustStatus !== "managed"))
  return stopped.length === 0
    ? null
    : `Codex won't run ${
      pipe(stopped, Arr.map((h) => `${h.eventName} (${h.enabled ? h.trustStatus : "disabled"})`), Arr.join(", "))
    }`
}

/**
 * The call id of a command that just failed. `PostToolUse` carries no exit
 * code, so `afterTool`'s `isError` comes from this: app-server reports the
 * command's end, with the same id, before it starts the hook.
 *
 * @internal
 */
export const failedCallId = (msg: P.Incoming): string | null => {
  if (!P.isKnownNotification(msg) || msg.method !== "item/completed") return null
  const { item } = msg.params
  return P.isItem(item, "commandExecution") &&
      (item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0))
    ? item.id
    : null
}

const HookCall = Schema.Struct({
  hook_event_name: Schema.String,
  tool_name: Schema.optionalKey(Schema.String),
  tool_use_id: Schema.optionalKey(Schema.String),
  tool_input: Schema.optionalKey(Schema.Unknown),
  tool_response: Schema.optionalKey(Schema.Unknown)
})
const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(HookCall))

const toolResponseText = (response: unknown): string => {
  if (typeof response === "string") return response
  return response === undefined ? "" : Json.stringify(response)
}

const addContext = (hookEventName: string, additionalContext: string) => ({
  hookSpecificOutput: { hookEventName, additionalContext }
})

/** PreToolUse's deny, which Codex gives the model as "Command blocked by PreToolUse hook: <reason>". Its reason can't be empty. */
const refusal = (reason: string) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
})

const none = Effect.succeed(Option.none<string>())

/**
 * The answer to an MCP check: `allow`, or the refusal. Fails closed: without
 * a policy, or a tool name, the call is refused.
 *
 * @internal
 */
export const checkMcp = (policy: Mcp.Policy | undefined, line: string): string => {
  const name = Option.flatMap(decodeCall(line), (call) => Option.fromUndefinedOr(call.tool_name))
  if (policy === undefined || Option.isNone(name)) return Mcp.refusalMessage("effect-agent could not check it")
  const reason = Mcp.refusal(policy, name.value)
  return reason === null ? "allow" : Mcp.refusalMessage(reason)
}

const respond = (hook: Effect.Effect<Option.Option<string>>, output: (text: string) => unknown) =>
  Effect.map(hook, (text) => (Option.isSome(text) && text.value !== "" ? Json.stringify(output(text.value)) : ""))

/**
 * The JSON to print for one hook call, or "" to add nothing (for an MCP
 * check against `mcp`, see `checkMcp`). `beforeTool`'s refusal is a deny. A
 * hook that fails or defects adds nothing, and refuses nothing.
 * `consumeFailed` says whether the call's command failed.
 *
 * @internal
 */
export const answer = (
  hooks: Hooks,
  line: string,
  consumeFailed: (callId: string) => boolean,
  mcp?: Mcp.Policy
): Effect.Effect<string> =>
  Effect.suspend(() => {
    if (Str.startsWith("mcp ")(line)) return Effect.succeed(checkMcp(mcp, Str.slice("mcp ".length)(line)))
    const decoded = decodeCall(line)
    if (Option.isNone(decoded)) return Effect.succeed("")
    const call = decoded.value
    const tool = { callId: call.tool_use_id ?? "", name: call.tool_name ?? "", input: call.tool_input ?? {} }
    switch (call.hook_event_name) {
      case "PreToolUse":
        return hooks.beforeTool === undefined
          ? Effect.succeed("")
          : Effect.map(hooks.beforeTool(tool), (result) =>
            isToolRefusal(result)
              ? Json.stringify(refusal(result.reason))
              : Option.isSome(result) && result.value !== ""
              ? Json.stringify(addContext("PreToolUse", result.value))
              : "")
      case "PostToolUse":
        return respond(
          hooks.afterTool?.({
            ...tool,
            output: toolResponseText(call.tool_response),
            isError: consumeFailed(tool.callId)
          }) ?? none,
          (text) => addContext("PostToolUse", text)
        )
      case "Stop":
        // Not a rejection: Codex continues the turn with `reason` as a prompt.
        return respond(hooks.beforeStop?.() ?? none, (reason) => ({ decision: "block", reason }))
      default:
        return Effect.succeed("")
    }
  }).pipe(Effect.catchCause(() =>
    Effect.succeed(Str.startsWith("mcp ")(line) ? Mcp.refusalMessage("effect-agent could not check it") : "")
  ))

const shortSocketPath = (
  fs: FileSystem.FileSystem,
  paths: Path.Path
): Effect.Effect<string, AgentError, Scope.Scope> =>
  Effect.gen(function*() {
    const mapDirError = Effect.mapError((cause: unknown) =>
      AgentError.make({ message: "cannot make a directory for the hooks socket", provider: "codex", cause })
    )
    const fallbackRoot = "/tmp"
    const tryFallback = () =>
      Effect.gen(function*() {
        const hasFallback = yield* fs.exists(fallbackRoot).pipe(Effect.orElseSucceed(() => false))
        if (!hasFallback) return null
        const dir = yield* fs.makeTempDirectoryScoped({ directory: fallbackRoot, prefix: "ea-hk-" }).pipe(mapDirError)
        yield* fs.chmod(dir, 0o700).pipe(Effect.ignore)
        return dir
      })

    const estimated = paths.join(tmpdir(), "ea-hooks-123456", "s")
    let dir: string
    if (Buffer.byteLength(estimated) > maxSocketPathBytes) {
      const fb = yield* tryFallback()
      dir = fb ?? (yield* fs.makeTempDirectoryScoped({ prefix: "ea-hooks-" }).pipe(mapDirError))
    } else {
      dir = yield* fs.makeTempDirectoryScoped({ prefix: "ea-hooks-" }).pipe(mapDirError)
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
      return yield* AgentError.make({
        message: `cannot serve hooks on ${path}: too long for a unix socket`,
        provider: "codex"
      })
    }
    return path
  })

/**
 * Serves the relay (hooks, and MCP checks against `mcp`) for the session's
 * scope, and returns the socket's path. A relay that goes away (Codex stopped
 * the hook) interrupts its call, as the abort signal does on Claude. Closing
 * the scope interrupts the calls still running and waits for their cleanup,
 * except a call that is itself closing it, as with `Effect.forkIn`.
 *
 * @internal
 */
export const serve = (
  hooks: Hooks,
  consumeFailed: (callId: string) => boolean,
  mcp?: Mcp.Policy
): Effect.Effect<string, AgentError, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const context = yield* Effect.context()
    const run = Effect.runForkWith(Context.omit(Tracer.ParentSpan)(context))
    // Removed when the scope closes, after the server has stopped (finalizers run in reverse).
    const path = yield* shortSocketPath(fs, paths)
    return yield* Effect.acquireRelease(
      Effect.callback<
        { readonly path: string; readonly stop: () => void; readonly running: Set<Fiber.Fiber<void>> },
        AgentError
      >((resume) => {
        const sockets = new Set<Socket>()
        const running = new Set<Fiber.Fiber<void>>()
        // Set by `stop`: from then on the release interrupts the calls, sparing the one that is closing the scope.
        let stopping = false
        const server = createServer((socket) => {
          sockets.add(socket)
          let input = ""
          let fiber: Fiber.Fiber<void> | null = null
          let responded = false
          socket.setEncoding("utf8")
          socket.on("error", () => {})
          socket.on("close", () => {
            sockets.delete(socket)
            if (fiber !== null && !stopping) {
              const interrupted = fiber.pipe(Fiber.interrupt)
              const cleanup = responded
                ? interrupted
                : Effect.logWarning(
                  "Codex hook relay client disconnected before response (hook timed out or was cancelled)"
                ).pipe(Effect.andThen(interrupted))
              run(cleanup)
            }
          })
          socket.on("data", (data: string) => {
            input += data
            const end = Str.indexOf("\n")(input)
            if (Option.isNone(end) || fiber !== null) return
            // Not started until it's in `running`: a hook's first step could end up closing this scope.
            const call = Effect.yieldNow.pipe(
              Effect.andThen(answer(hooks, Str.slice(0, end.value)(input), consumeFailed, mcp)),
              Effect.map((output) => {
                responded = true
                socket.end(output)
              }),
              run
            )
            fiber = call
            running.add(call)
            call.addObserver(() => running.delete(call))
          })
        })
        const stop = () => {
          stopping = true
          server.close()
          for (const socket of sockets) socket.destroy()
        }
        server.once("error", (cause) => {
          stop()
          resume(Effect.fail(AgentError.make({ message: `cannot serve hooks on ${path}`, provider: "codex", cause })))
        })
        server.listen(path, () => resume(Effect.succeed({ path, stop, running })))
      }),
      ({ stop, running }) =>
        Effect.andThen(
          Effect.sync(stop),
          Effect.withFiber((self) => Fiber.interruptAll(Arr.filter(running, (call) => call.id !== self.id)))
        )
    ).pipe(Effect.map((served) => served.path))
  })
