/**
 * Transport for `codex app-server`: one process per connection, speaking
 * newline-delimited JSON-RPC on stdio.
 *
 * ```ts skip-type-checking
 * CodexAppServer.layer().pipe(Layer.provide(NodeServices.layer))
 * ```
 *
 * The process is spawned through `ChildProcessSpawner`, wrapped by the
 * `Launcher` if one is provided (in the caller's context or the layer's),
 * and started in its own process group. Closing the connection's Scope
 * sends SIGTERM to that group and SIGKILLs it after `forceKillAfter`.
 *
 * Codex (0.162.1) runs each command in its own PTY session, so commands are
 * not in that group. They stop because app-server stops them on SIGTERM
 * (verified, including `nohup ... &` children of a running command).
 *
 * If app-server has to be SIGKILLed, a running command's foreground process
 * dies with its PTY, but a `nohup`ed background one survives. Use a
 * `Launcher` that puts the process in a cgroup (`systemd-run --scope`) to
 * catch those too.
 *
 * @since 0.1.0
 */
import {
  Array as Arr,
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  pipe,
  Predicate,
  Queue,
  Record as Rec,
  Schema,
  Scope,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { AgentError } from "../AgentError.ts"
import * as P from "../internal/codex/protocol.ts"
import * as Json from "../internal/json.ts"
import * as Recorder from "../internal/recorder.ts"
import * as Launcher from "../Launcher.ts"
import * as ProcessTree from "../ProcessTree.ts"

const provider = "codex"

/**
 * A JSON-RPC error response from app-server.
 *
 * @since 0.1.0
 * @category errors
 */
export class CodexRpcError
  extends Schema.TaggedError<CodexRpcError, { readonly brand: unique symbol }>()("CodexRpcError", {
    method: Schema.String,
    code: Schema.Finite,
    message: Schema.String,
    data: Schema.optional(Schema.Unknown)
  })
{}

/**
 * How app-server exited: an exit code, or the signal that killed it.
 *
 * @since 0.1.0
 * @category models
 */
export interface ProcessExit {
  readonly exitCode: number | null
  readonly signal: string | null
}

/**
 * A notification or a server-to-client request, in arrival order.
 *
 * @since 0.1.0
 * @category models
 */
export type Incoming = P.Incoming

/**
 * Options for `CodexAppServer.connect`.
 *
 * @since 0.1.0
 * @category models
 */
export interface ConnectOptions {
  readonly cwd: string
  /** Applied over the host environment; `undefined` removes a variable. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Extra arguments for this connection, after `Options.args`. */
  readonly args?: ReadonlyArray<string>
  /**
   * Answers server-to-client requests. Defaults to `defaultServerRequestHandler`,
   * which declines approvals, answers ask-user requests with no answers and
   * rejects anything else, so app-server never waits on us.
   */
  readonly onServerRequest?: (request: P.ServerRequest) => Effect.Effect<unknown, CodexRpcError>
}

/**
 * An initialized app-server connection, live or replayed. Closed with its Scope.
 *
 * @since 0.1.0
 * @category models
 */
export interface Connection {
  /** app-server's pid; null when replaying. */
  readonly pid: number | null
  readonly initialize: P.InitializeResponse
  readonly request: <M extends P.ClientMethod>(
    method: M,
    params: P.ClientRequests[M]["params"]
  ) => Effect.Effect<P.ClientRequests[M]["result"], CodexRpcError | AgentError>
  /**
   * Notifications and server requests in arrival order. Single consumer:
   * frames are buffered until read, and the stream ends when app-server's
   * stdout closes.
   */
  readonly incoming: Stream.Stream<Incoming>
  /** Waits for app-server to exit. */
  readonly exit: Effect.Effect<ProcessExit>
  /** The exit, if app-server has exited. */
  readonly exited: Effect.Effect<Option.Option<ProcessExit>>
  /** SIGTERM app-server (SIGKILL after the timeout) and wait for it. Idempotent. */
  readonly close: Effect.Effect<void>
  /**
   * Stop a server that stopped responding: SIGTERM its process group, SIGKILL
   * after 2 seconds. (The SIGTERM matters: Codex runs each command in its own
   * PTY session, outside the group, and only app-server's own shutdown
   * reliably stops them; a `nohup`ed background command survives a SIGKILL.)
   */
  readonly kill: Effect.Effect<void>
}

/**
 * Options for `make` and `layer`.
 *
 * @since 0.1.0
 * @category models
 */
export interface Options {
  /** Path to the `codex` binary. Default `codex` (resolved on PATH). */
  readonly codexPath?: string
  /** Extra arguments after `app-server`, e.g. `["-c", "model=\"o4\""]`. */
  readonly args?: ReadonlyArray<string>
  /**
   * Tee every frame to this JSONL file (`{"dir":"out"|"in","msg":...}` per
   * line). A connection truncates the file and records until it closes; one
   * that starts while another is recording isn't recorded (so a `status`
   * call during a session leaves the session's recording alone).
   */
  readonly record?: string
  /** How long to wait after SIGTERM before SIGKILL. Default 10 seconds. */
  readonly forceKillAfter?: Duration.Input
  readonly clientName?: string
  readonly clientVersion?: string
}

/**
 * Types for the `CodexAppServer` service.
 *
 * @since 0.15.0
 * @category services
 */
export declare namespace CodexAppServer {
  /**
   * The `CodexAppServer` service interface (`yield* CodexAppServer`).
   *
   * @since 0.15.0
   * @category models
   */
  export interface Service {
    readonly connect: (options: ConnectOptions) => Effect.Effect<Connection, AgentError, Scope.Scope>
    /** The codex version, without starting a session. */
    readonly version: Effect.Effect<string | null, AgentError>
  }
}

/**
 * Starts app-server connections.
 *
 * @since 0.1.0
 * @category services
 */
export class CodexAppServer extends Context.Service<CodexAppServer, CodexAppServer.Service>()(
  "@jpowersdev/effect-agent/codex/CodexAppServer"
) {}

/**
 * Notifications we never use; opting out keeps recordings small and free of account metadata.
 *
 * @internal
 */
export const optOutNotificationMethods: ReadonlyArray<P.NotificationMethod> = [
  "turn/moderationMetadata",
  "remoteControl/status/changed",
  "rawResponse/completed",
  "rawResponseItem/completed"
]

/**
 * The `initialize` params: client info and capabilities, opting out of `optOutNotificationMethods`.
 *
 * @internal
 */
export const initializeParams = (options: Pick<Options, "clientName" | "clientVersion"> = {}): P.InitializeParams => ({
  clientInfo: { name: options.clientName ?? "effect_agent", title: null, version: options.clientVersion ?? "0.0.0" },
  capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods }
})

/**
 * `effect_agent/0.162.1 (NixOS ...)` -> `0.162.1`
 *
 * @internal
 */
export const parseUserAgentVersion = (userAgent: string): string | null =>
  /^[^/\s]+\/(\d[^\s]*)/.exec(userAgent)?.[1] ?? null

/**
 * Declines approvals and elicitations, answers ask-user requests with no answers and fails anything else with METHOD_NOT_FOUND.
 *
 * @since 0.1.0
 * @category rpc
 */
export const defaultServerRequestHandler = (request: P.ServerRequest): Effect.Effect<unknown, CodexRpcError> => {
  const M = P.ServerRequestMethods
  switch (request.method) {
    case M.commandApproval:
    case M.fileChangeApproval:
      return Effect.succeed<P.ApprovalDeclined>({ decision: "decline" })
    case M.legacyExecApproval:
    case M.legacyPatchApproval:
      return Effect.succeed<P.LegacyApprovalAborted>({ decision: "abort" })
    case M.requestUserInput:
      return Effect.succeed<P.UserInputAnswers>({ answers: {} })
    case M.mcpElicitation:
      return Effect.succeed<P.ElicitationDeclined>({ action: "decline", content: null, _meta: null })
    default:
      return Effect.fail(
        CodexRpcError.make({
          method: request.method,
          code: P.METHOD_NOT_FOUND,
          message: `effect-agent does not handle ${request.method}`
        })
      )
  }
}

const agentError = (message: string, cause?: unknown) =>
  AgentError.make({ message, provider, ...(cause !== undefined ? { cause } : {}) })

/**
 * The plumbing shared by the live and replay transports: request/response
 * correlation, the incoming queue and the exit signal. `write` sends one
 * frame.
 *
 * @internal
 */
export const makeRpcCore = Effect.fnUntraced(function*(write: (msg: P.Message) => Effect.Effect<void>) {
  let nextId = 1
  const pending = new Map<
    P.RequestId,
    { method: string; deferred: Deferred.Deferred<unknown, CodexRpcError | AgentError> }
  >()
  const incoming = yield* Queue.unbounded<Incoming, Cause.Done>()
  const exitSignal = yield* Deferred.make<ProcessExit>()
  let closedReason: string | null = null

  const failPending = (reason: string) =>
    Effect.suspend(() => {
      closedReason ??= reason
      const all = [...pending.values()]
      pending.clear()
      return Effect.forEach(all, (p) => Deferred.fail(p.deferred, agentError(`${reason} (waiting for ${p.method})`)), {
        concurrency: 1,
        discard: true
      })
    })

  const request = <M extends P.ClientMethod>(
    method: M,
    params: P.ClientRequests[M]["params"]
  ): Effect.Effect<P.ClientRequests[M]["result"], CodexRpcError | AgentError> =>
    Effect.suspend(() => {
      if (closedReason !== null) return Effect.fail(agentError(`${closedReason}; cannot send ${method}`))
      const id = nextId++
      const deferred = Deferred.makeUnsafe<unknown, CodexRpcError | AgentError>()
      pending.set(id, { method, deferred })
      const msg: P.Message = params === undefined ? { id, method } : { id, method, params }
      return write(msg).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.onInterrupt(() => Effect.sync(() => pending.delete(id)))
      ) as Effect.Effect<P.ClientRequests[M]["result"], CodexRpcError | AgentError>
    })

  /** Route one frame from the server. Returns server requests for the caller to answer. */
  const dispatch = (msg: P.Message): Effect.Effect<Option.Option<P.ServerRequest>> =>
    Effect.suspend(() => {
      if (P.isResponse(msg)) {
        const p = pending.get(msg.id!)
        if (p === undefined) return Effect.succeedNone
        pending.delete(msg.id!)
        const done = msg.error !== undefined
          ? Deferred.fail(
            p.deferred,
            CodexRpcError.make({
              method: p.method,
              code: msg.error.code,
              message: msg.error.message,
              ...(msg.error.data !== undefined ? { data: msg.error.data } : {})
            })
          )
          : Deferred.succeed(p.deferred, msg.result)
        return Effect.as(done, Option.none())
      }
      if (P.isServerRequest(msg)) return Effect.as(Queue.offer(incoming, msg), Option.some(msg))
      if (P.isNotification(msg)) return Effect.as(Queue.offer(incoming, msg), Option.none())
      return Effect.succeedNone
    })

  return {
    request,
    dispatch,
    failPending,
    incoming,
    incomingStream: Stream.fromQueue(incoming),
    endIncoming: Queue.end(incoming),
    exitSignal
  }
})

const RpcErrorBody = Schema.Struct({
  code: Schema.Finite,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown)
})

/**
 * One JSON-RPC frame as app-server writes it. `error: null` (which some
 * servers send alongside a result) counts as no error.
 */
const WireMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: RpcErrorBody.pipe(Schema.NullOr, Schema.optionalKey),
  emittedAtMs: Schema.optionalKey(Schema.Finite)
})
const fromWire = ({ error, ...rest }: typeof WireMessage.Type): P.Message =>
  error === null || error === undefined ? rest : { ...rest, error }
const decodeWireLine = Schema.decodeUnknownOption(Schema.fromJsonString(WireMessage))
const decodeWire = Schema.decodeUnknownOption(WireMessage)

/**
 * A line of app-server output as a `Message`; none for anything that isn't a JSON-RPC object.
 *
 * @internal
 */
export const decodeMessage = (line: string): Option.Option<P.Message> => Option.map(decodeWireLine(line), fromWire)

/**
 * An already-parsed frame as a `Message`; none for anything that isn't a JSON-RPC object.
 *
 * @internal
 */
export const decodeMessageValue = (value: unknown): Option.Option<P.Message> => Option.map(decodeWire(value), fromWire)

/** JSON-RPC "internal error": our handler for a server request failed unexpectedly. */
const INTERNAL_ERROR = -32603

/** Builds the env passed to the spawner: `extendEnv` semantics, `undefined` removes. */
const childEnv = (env: Readonly<Record<string, string | undefined>> | undefined) => ({ ...env })

const signalOf = (error: unknown): string | null => {
  const cause: unknown = Predicate.hasProperty(error, "cause") ? (error.cause ?? "") : ""
  const text = `${String(error)} ${String(cause)}`
  return /signal:? '?(SIG[A-Z0-9]+)/.exec(text)?.[1] ?? null
}

const REDACTED = "[REDACTED]"

/**
 * Clone an outbound JSON-RPC message for recording, redacting MCP server
 * headers and environment variables so credentials are never persisted.
 *
 * @internal
 */
export const redactForRecording = (msg: P.Message): P.Message => {
  if (!Predicate.isObject(msg.params)) return msg
  const params = msg.params as Record<string, unknown>
  const config = params["config"]
  if (!Predicate.isObject(config)) return msg
  const servers = (config as Record<string, unknown>)["mcp_servers"]
  if (!Predicate.isObject(servers)) return msg
  let changed = false
  const redactedServers: Record<string, unknown> = {}
  for (const [name, server] of Rec.toEntries(servers)) {
    if (!Predicate.isObject(server)) {
      redactedServers[name] = server
      continue
    }
    const s = server as Record<string, unknown>
    let next: Record<string, unknown> | null = null
    for (const field of ["http_headers", "env"] as const) {
      const map = s[field]
      if (Predicate.isObject(map)) {
        const masked: Record<string, string> = {}
        for (const k of Rec.keys(map)) masked[k] = REDACTED
        next = { ...(next ?? s), [field]: masked }
        changed = true
      }
    }
    redactedServers[name] = next ?? server
  }
  if (!changed) return msg
  return {
    ...msg,
    params: {
      ...params,
      config: {
        ...(config as Record<string, unknown>),
        mcp_servers: redactedServers
      }
    }
  }
}

/**
 * Spawns `codex app-server` through `ChildProcessSpawner`, one process per connection.
 *
 * @since 0.1.0
 * @category constructors
 */
export const make = (options: Options = {}) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    /** The process sweeps read /proc with the layer's `FileSystem`, so a connection's effects need no services. */
    const withFs = Effect.provideService(FileSystem.FileSystem, fs)
    const codexPath = options.codexPath ?? "codex"
    const forceKillAfter = options.forceKillAfter ?? Duration.seconds(10)
    // A Launcher provided to the layer applies when the caller doesn't provide its own.
    const launcher = yield* Effect.serviceOption(Launcher.Launcher)
    const prepareWrap = Launcher.prepareWithFallback(launcher)

    /** Whether a connection is recording; another one that starts meanwhile isn't. */
    let recording = false

    const version = yield* Effect.cached(
      spawner.string(ChildProcess.make(codexPath, ["--version"], { stderr: "ignore" })).pipe(
        Effect.timeoutOption(Duration.seconds(10)),
        Effect.mapBoth({
          onSuccess: (out) => (Option.isSome(out) ? /(\d+\.\d+\.\d+\S*)/.exec(out.value)?.[1] ?? null : null),
          onFailure: (cause) => agentError(`could not run ${codexPath} --version`, cause)
        })
      )
    )

    const connect = (connectOptions: ConnectOptions): Effect.Effect<Connection, AgentError, Scope.Scope> =>
      Effect.gen(function*() {
        // A connection that starts while another is recording isn't recorded.
        // Check and claim the recording in one step (another connection may be starting too);
        // only the connection that claimed it records, and gives it up when it closes.
        const recordPath = options.record
        const owns = recordPath === undefined
          ? false
          : yield* Effect.acquireRelease(
            Effect.sync(() => {
              if (recording) return false
              recording = true
              return true
            }),
            (claimed) =>
              Effect.sync(() => {
                if (claimed) recording = false
              })
          )
        const recorder = owns && recordPath !== undefined
          ? yield* Recorder.make(recordPath, { truncate: true }).pipe(
            withFs,
            Effect.provideService(Path.Path, paths),
            Effect.mapError((cause) => agentError(`cannot write recording ${recordPath}`, cause))
          )
          : Recorder.none
        const record = (dir: "in" | "out", msg: unknown) => recorder.record({ dir, msg })
        const flush = recorder.flush

        const wrap = yield* prepareWrap({ provider, cwd: connectOptions.cwd })
        // Inherited by app-server and every command it runs (each in its own PTY session,
        // outside our process group), so they can all be found and stopped.
        const marker = ProcessTree.newMarker()
        const command = wrap({
          command: codexPath,
          args: ["app-server", ...(options.args ?? []), ...(connectOptions.args ?? [])]
        })
        const stdinQueue = yield* Queue.unbounded<string, Cause.Done>()
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(command.command, [...command.args], {
              cwd: connectOptions.cwd,
              // Own process group: kills (scope close, `close`, `kill`) signal the whole group.
              detached: true,
              env: { ...childEnv(connectOptions.env), [ProcessTree.markerVariable]: marker },
              extendEnv: true,
              // Frames are written in order as they are queued; the spawner pipes them in.
              stdin: Stream.fromQueue(stdinQueue).pipe(Stream.encodeText),
              stdout: "pipe",
              stderr: "pipe",
              killSignal: "SIGTERM",
              forceKillAfter
            })
          )
          .pipe(Effect.mapError((cause) => agentError(`could not start ${command.command} (codex app-server)`, cause)))
        const tracker = yield* ProcessTree.track(() => handle.pid)
        // Runs before the spawner's own kill (finalizers run in reverse): SIGTERM app-server
        // and everything carrying the marker, SIGKILL leftovers after the grace period.
        const sweep = tracker.sample.pipe(
          Effect.andThen(
            Effect.suspend(() =>
              withFs(ProcessTree.kill(marker, { pid: handle.pid, grace: forceKillAfter, groups: tracker.groups() }))
            )
          )
        )
        yield* Effect.addFinalizer(() => sweep)

        const write = (msg: P.Message) =>
          Effect.suspend(() => {
            record("out", redactForRecording(msg))
            return Effect.asVoid(Queue.offer(stdinQueue, Json.stringify(msg) + "\n"))
          })
        const core = yield* makeRpcCore(write)

        // Keep the last stderr lines for error messages; stderr must be drained anyway.
        const stderrTail: Array<string> = []
        yield* Stream.decodeText(handle.stderr).pipe(
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.sync(() => {
              stderrTail.push(line)
              if (stderrTail.length > 20) stderrTail.shift()
            })
          ),
          Effect.ignore,
          Effect.forkScoped
        )

        let closing = false
        let exited = false
        let exitRecorded = false

        const onServerRequest = connectOptions.onServerRequest ?? defaultServerRequestHandler
        // Always answer: app-server waits on a server request until it gets one.
        const answer = (req: P.ServerRequest) =>
          Effect.suspend(() => {
            if (closing || exited) return Effect.void
            return Effect.suspend(() => onServerRequest(req)).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) => {
                  const error = Cause.findErrorOption(cause)
                  return write({
                    id: req.id,
                    error: Option.isSome(error)
                      ? { code: error.value.code, message: error.value.message }
                      : { code: INTERNAL_ERROR, message: `effect-agent failed to handle ${req.method}` }
                  })
                },
                onSuccess: (result) => write({ id: req.id, result })
              })
            )
          })

        const recordExit = (info: ProcessExit): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (closing || exitRecorded) return Effect.void
            exitRecorded = true
            recorder.record({ dir: "exit", exitCode: info.exitCode, signal: info.signal })
            return flush
          })

        const reader = yield* Stream.decodeText(handle.stdout).pipe(
          Stream.splitLines,
          Stream.runForEach((line) =>
            Option.match(decodeMessage(line), {
              // Not JSON-RPC (a blank line, a log line): nothing to route.
              onNone: () => Effect.void,
              onSome: (msg) =>
                Effect.suspend(() => {
                  if (closing || exited) return Effect.void
                  if ("method" in msg && (msg.method === "item/started" || msg.method === "item/completed")) {
                    tracker.nudge()
                  }
                  record("in", msg)
                  return core.dispatch(msg).pipe(
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.void,
                        onSome: (req) => (closing || exited ? Effect.void : Effect.forkScoped(answer(req)))
                      })
                    ),
                    Effect.asVoid
                  )
                })
            })
          ),
          Effect.forkScoped
        )

        yield* Fiber.await(reader).pipe(
          Effect.flatMap((readerExit) => {
            if (closing) return Effect.void
            const failed = Exit.isFailure(readerExit)
            const reason = failed
              ? `codex app-server stdout reader failed: ${Cause.pretty(readerExit.cause)}`
              : "codex app-server stdout closed"
            const log = failed ? Effect.logError("codex app-server reader failed", readerExit.cause) : Effect.void
            // Give a normally exiting process a short window to report its real exit code before killing it.
            const grace = failed ? Duration.zero : Duration.millis(250)
            return log.pipe(
              Effect.andThen(Deferred.await(core.exitSignal).pipe(Effect.timeoutOption(grace))),
              Effect.flatMap((settledExit) => {
                if (Option.isSome(settledExit) || closing) return Effect.void
                return Effect.gen(function*() {
                  yield* core.failPending(reason)
                  yield* tracker.sample
                  yield* Effect.ignore(handle.kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(2) }))
                  yield* withFs(
                    ProcessTree.kill(marker, { pid: handle.pid, grace: Duration.seconds(2), groups: tracker.groups() })
                  )
                  const settled = yield* Deferred.await(core.exitSignal).pipe(Effect.timeoutOption(Duration.seconds(2)))
                  if (Option.isNone(settled)) {
                    const fallback: ProcessExit = { exitCode: null, signal: "SIGTERM" }
                    exited = true
                    yield* recordExit(fallback)
                    yield* core.endIncoming
                    yield* Deferred.succeed(core.exitSignal, fallback)
                  }
                })
              })
            )
          }),
          Effect.forkScoped
        )

        // Exit watcher: let the reader drain what's left, then end everything.
        yield* handle.exitCode.pipe(
          Effect.exit,
          Effect.flatMap((exit) => {
            const info: ProcessExit = Exit.isSuccess(exit)
              ? { exitCode: exit.value, signal: null }
              : { exitCode: null, signal: exit.cause.pipe(Cause.squash, signalOf) }
            const ended = Effect.gen(function*() {
              exited = true
              yield* recordExit(info)
              yield* core.failPending(
                `codex app-server exited (${info.signal ?? `code ${info.exitCode}`})${
                  stderrTail.length > 0 ? `: ${pipe(stderrTail, Arr.takeRight(3), Arr.join(" | "))}` : ""
                }`
              )
              yield* core.endIncoming
              yield* Deferred.succeed(core.exitSignal, info)
            })
            return Effect.gen(function*() {
              // Whatever still carries the marker is an orphan of a dead app-server.
              yield* Effect.suspend(() =>
                ProcessTree.kill(marker, { grace: Duration.seconds(2), groups: tracker.groups() })
              ).pipe(withFs, Effect.forkScoped)
              // Let the reader drain what's left; however it ends, the connection ends with it.
              yield* Fiber.await(reader).pipe(Effect.timeoutOption(Duration.seconds(2)))
            }).pipe(Effect.ensuring(ended))
          }),
          Effect.forkScoped
        )

        // Registered after the scoped fibers so LIFO scope finalization marks `closing`
        // before interrupting `reader`, and unconditionally settles pending requests,
        // `incoming`, and `exit` even if teardown interrupts the exit watcher early.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function*() {
            closing = true
            exited = true
            yield* core.failPending("connection closed")
            yield* core.endIncoming
            yield* Deferred.succeed(core.exitSignal, { exitCode: null, signal: "SIGTERM" })
          })
        )

        const close = Effect.gen(function*() {
          closing = true
          yield* core.failPending("connection closed")
          yield* tracker.sample
          yield* Effect.ignore(handle.kill({ killSignal: "SIGTERM", forceKillAfter }))
          yield* sweep
          yield* flush
        })
        const kill = Effect.gen(function*() {
          closing = true
          yield* core.failPending("connection killed")
          yield* tracker.sample
          yield* Effect.ignore(handle.kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(2) }))
          yield* withFs(
            ProcessTree.kill(marker, { pid: handle.pid, grace: Duration.seconds(2), groups: tracker.groups() })
          )
          yield* flush
        })

        const initialize = yield* core.request("initialize", initializeParams(options)).pipe(
          Effect.timeout(Duration.seconds(30)),
          Effect.mapError((cause) =>
            agentError(
              `codex app-server initialize failed${stderrTail.length > 0 ? `: ${Arr.join(stderrTail, " | ")}` : ""}`,
              cause
            )
          )
        )
        yield* write({ method: "initialized" })

        return {
          pid: handle.pid,
          initialize,
          request: core.request,
          incoming: core.incomingStream,
          exit: Deferred.await(core.exitSignal),
          exited: Deferred.isDone(core.exitSignal).pipe(
            Effect.flatMap((done) => (done ? core.exitSignal.pipe(Deferred.await, Effect.asSome) : Effect.succeedNone))
          ),
          close,
          kill
        } satisfies Connection
      })

    return CodexAppServer.of({ connect, version })
  })

/**
 * @since 0.1.0
 * @category layers
 */
export const layer = (
  options: Options = {}
): Layer.Layer<CodexAppServer, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(CodexAppServer, make(options))
