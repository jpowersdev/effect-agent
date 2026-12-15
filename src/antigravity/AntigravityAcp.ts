/**
 * Transport for `agy acp`: one process per connection, speaking
 * newline-delimited JSON-RPC 2.0 (Agent Client Protocol v1) on stdio.
 *
 * ```ts skip-type-checking
 * AntigravityAcp.layer().pipe(Layer.provide(NodeServices.layer))
 * ```
 *
 * The process is spawned through `ChildProcessSpawner`, wrapped by the
 * `Launcher` if one is provided (in the caller's context or the layer's),
 * and started in its own process group. Closing the connection's Scope
 * sends SIGTERM to that group and SIGKILLs it after `forceKillAfter`.
 *
 * @since 0.12.0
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
  Schema,
  Scope,
  Stream,
  String as Str
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { AgentError } from "../AgentError.ts"
import * as P from "../internal/antigravity/protocol.ts"
import * as Json from "../internal/json.ts"
import * as Recorder from "../internal/recorder.ts"
import * as Launcher from "../Launcher.ts"
import * as ProcessTree from "../ProcessTree.ts"

const provider = "antigravity"

/**
 * A JSON-RPC error response from `agy acp`.
 *
 * @since 0.12.0
 * @category errors
 */
export class AntigravityRpcError extends Schema.TaggedError<AntigravityRpcError, { readonly brand: unique symbol }>()(
  "AntigravityRpcError",
  {
    method: Schema.String,
    code: Schema.Finite,
    message: Schema.String,
    data: Schema.optional(Schema.Unknown)
  }
) {}

/**
 * How `agy acp` exited: an exit code, or the signal that killed it.
 *
 * @since 0.12.0
 * @category models
 */
export interface ProcessExit {
  readonly exitCode: number | null
  readonly signal: string | null
}

/**
 * A notification or a server-to-client request, in arrival order.
 *
 * @since 0.12.0
 * @category models
 */
export type Incoming = P.Incoming

/**
 * Options for `AntigravityAcp.connect`.
 *
 * @since 0.12.0
 * @category models
 */
export interface ConnectOptions {
  readonly cwd: string
  /** Applied over the host environment; `undefined` removes a variable. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Extra arguments for this connection, after `Options.args`. */
  readonly args?: ReadonlyArray<string>
  /**
   * Answers server-to-client requests (such as `session/request_permission`).
   * Defaults to `defaultServerRequestHandler`, which cancels permission
   * requests and rejects anything else with `METHOD_NOT_FOUND`.
   */
  readonly onServerRequest?: (request: P.ServerRequest) => Effect.Effect<unknown, AntigravityRpcError>
  /**
   * Optional hook invoked in wire order for every notification and server
   * request before the next frame (including a following JSON-RPC response) is
   * dispatched. When set, frames are delivered here instead of `incoming`
   * (callers choose one delivery path).
   *
   * @internal
   */
  readonly onIncoming?: (msg: Incoming) => Effect.Effect<void>
}

/**
 * An initialized `agy acp` connection, live or replayed. Closed with its Scope.
 *
 * @since 0.12.0
 * @category models
 */
export interface Connection {
  /** `agy acp`'s pid; null when replaying. */
  readonly pid: number | null
  readonly initialize: P.InitializeResponse
  readonly request: <M extends P.ClientMethod>(
    method: M,
    params: P.ClientRequests[M]["params"]
  ) => Effect.Effect<P.ClientRequests[M]["result"], AntigravityRpcError | AgentError>
  /** Sends a JSON-RPC notification (no response expected), e.g. `session/cancel`. */
  readonly notify: <M extends P.ClientNotificationMethod>(
    method: M,
    params: P.ClientNotifications[M]
  ) => Effect.Effect<void, AgentError>
  /**
   * Notifications and server requests in arrival order. Single consumer:
   * frames are buffered until read, and the stream ends when `agy acp`'s
   * stdout closes.
   */
  readonly incoming: Stream.Stream<Incoming>
  /** Waits for `agy acp` to exit. */
  readonly exit: Effect.Effect<ProcessExit>
  /** The exit, if `agy acp` has exited. */
  readonly exited: Effect.Effect<Option.Option<ProcessExit>>
  /** SIGTERM `agy acp` (SIGKILL after the timeout) and wait for it. Idempotent. */
  readonly close: Effect.Effect<void>
  /** Stop an unresponsive server: SIGTERM its process group, SIGKILL after 2 seconds. */
  readonly kill: Effect.Effect<void>
  /**
   * Append a `{"dir":"usage","usage":...}` frame to this connection's recording
   * if it owns the active recorder.
   *
   * @internal
   */
  readonly recordUsage?: (usage: P.UsageSnapshot | null) => Effect.Effect<void>
}

/**
 * Options for `make` and `layer`.
 *
 * @since 0.12.0
 * @category models
 */
export interface Options {
  /** Path to the `agy` binary. Default `agy` (resolved on PATH). */
  readonly agyPath?: string
  /** Extra arguments after `acp`, e.g. `["--sandbox"]`. */
  readonly args?: ReadonlyArray<string>
  /**
   * Tee every frame to this JSONL file (`{"dir":"out"|"in","msg":...}` per
   * line). A connection truncates the file and records until it closes; one
   * that starts while another is recording isn't recorded.
   */
  readonly record?: string
  /** How long to wait after SIGTERM before SIGKILL. Default 10 seconds. */
  readonly forceKillAfter?: Duration.Input
  readonly clientName?: string
  readonly clientVersion?: string
}

/**
 * Types for the `AntigravityAcp` service.
 *
 * @since 0.15.0
 * @category services
 */
export declare namespace AntigravityAcp {
  /**
   * The `AntigravityAcp` service interface (`yield* AntigravityAcp`).
   *
   * @since 0.15.0
   * @category models
   */
  export interface Service {
    readonly connect: (options: ConnectOptions) => Effect.Effect<Connection, AgentError, Scope.Scope>
    /** The `agy` CLI version, without starting a session. */
    readonly version: Effect.Effect<string | null, AgentError>
    /**
     * Reads account quota via `agy usage --json` (CLI v1.5.22+), or `null`
     * when unavailable (older CLI, API-key login, or unsupported).
     */
    readonly usage: (env?: Readonly<Record<string, string | undefined>>) => Effect.Effect<P.UsageSnapshot | null>
  }
}

/**
 * Starts `agy acp` connections.
 *
 * @since 0.12.0
 * @category services
 */
export class AntigravityAcp extends Context.Service<AntigravityAcp, AntigravityAcp.Service>()(
  "@jpowersdev/effect-agent/antigravity/AntigravityAcp"
) {}

/**
 * The `initialize` params: ACP protocol version 1, client info, and client capabilities.
 *
 * @internal
 */
export const initializeParams = (options: Pick<Options, "clientName" | "clientVersion"> = {}): P.InitializeParams => ({
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { name: options.clientName ?? "effect_agent", title: null, version: options.clientVersion ?? "0.0.0" }
})

/**
 * Selects a permission option matching one of `kinds`, or cancels when none match.
 *
 * @internal
 */
export const pickPermissionOption = (
  options: ReadonlyArray<P.PermissionOption> | undefined,
  kinds: ReadonlyArray<string>
): P.RequestPermissionResponse => {
  for (const kind of kinds) {
    const match = Arr.findFirst(options ?? [], (o) => o.kind === kind)
    if (Option.isSome(match)) return { outcome: { outcome: "selected", optionId: match.value.optionId } }
  }
  return { outcome: { outcome: "cancelled" } }
}

/**
 * Answers `session/request_permission` by selecting a reject option (or
 * cancelling) and fails anything else with `METHOD_NOT_FOUND`.
 *
 * @since 0.12.0
 * @category rpc
 */
export const defaultServerRequestHandler = (request: P.ServerRequest): Effect.Effect<unknown, AntigravityRpcError> => {
  if (P.isRequestPermission(request)) {
    return Effect.succeed<P.RequestPermissionResponse>(
      pickPermissionOption(request.params.options, ["reject_once", "reject_always"])
    )
  }
  return Effect.fail(
    AntigravityRpcError.make({
      method: request.method,
      code: P.METHOD_NOT_FOUND,
      message: `effect-agent does not handle ${request.method}`
    })
  )
}

const agentError = (message: string, cause?: unknown) =>
  AgentError.make({ message, provider, ...(cause !== undefined ? { cause } : {}) })

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => Predicate.isObject(v) && !Arr.isArray(v)

const isConfigChoice = (v: unknown): boolean => isRecord(v) && typeof v["value"] === "string"

const isConfigOption = (v: unknown): boolean => {
  if (!isRecord(v) || typeof v["id"] !== "string") return false
  const opts = v["options"]
  if (opts === undefined || opts === null) return true
  if (!Arr.isArray(opts)) return false
  return Arr.every(opts, (entry) =>
    isRecord(entry) && "options" in entry
      ? Arr.isArray(entry["options"]) && Arr.every(entry["options"], isConfigChoice)
      : isConfigChoice(entry))
}

const hasValidSessionConfig = (v: Readonly<Record<string, unknown>>): boolean => {
  const models = v["models"]
  if (models !== undefined && models !== null) {
    if (!isRecord(models)) return false
    const avail = models["availableModels"]
    if (avail !== undefined && avail !== null) {
      if (!Arr.isArray(avail) || !Arr.every(avail, (m) => isRecord(m) && typeof m["modelId"] === "string")) return false
    }
  }
  const configOptions = v["configOptions"]
  if (configOptions !== undefined && configOptions !== null) {
    if (!Arr.isArray(configOptions) || !Arr.every(configOptions, isConfigOption)) return false
  }
  return true
}

const validateRpcResult = (
  method: P.ClientMethod,
  result: unknown
): { readonly _tag: "Ok"; readonly value: unknown } | { readonly _tag: "Invalid"; readonly message: string } => {
  switch (method) {
    case "authenticate":
    case "session/close":
    case "session/set_model":
    case "session/set_mode":
      if (result === null || result === undefined) return { _tag: "Ok", value: {} }
      if (isRecord(result)) return { _tag: "Ok", value: result }
      return { _tag: "Invalid", message: `expected object or null result for ${method}` }
    case "initialize":
      if (isRecord(result) && (result["agentInfo"] == null || isRecord(result["agentInfo"]))) {
        if (result["protocolVersion"] !== 1) {
          return {
            _tag: "Invalid",
            message: `unsupported ACP protocolVersion ${String(result["protocolVersion"])} (expected 1)`
          }
        }
        return { _tag: "Ok", value: result }
      }
      return { _tag: "Invalid", message: `expected object result for ${method}` }
    case "session/resume":
    case "session/load":
      if (isRecord(result) && hasValidSessionConfig(result)) return { _tag: "Ok", value: result }
      return { _tag: "Invalid", message: `expected valid session config object for ${method}` }
    case "session/set_config_option":
      if (
        isRecord(result) &&
        (result["configOptions"] == null ||
          (Arr.isArray(result["configOptions"]) && Arr.every(result["configOptions"], isConfigOption)))
      ) {
        return { _tag: "Ok", value: result }
      }
      return { _tag: "Invalid", message: `expected valid configOptions object for ${method}` }
    case "session/new":
    case "session/fork":
      if (
        isRecord(result) && typeof result["sessionId"] === "string" && result["sessionId"] !== "" &&
        hasValidSessionConfig(result)
      ) {
        return { _tag: "Ok", value: result }
      }
      return { _tag: "Invalid", message: `expected valid object result with non-empty sessionId for ${method}` }
    case "session/list":
      if (
        isRecord(result) &&
        Arr.isArray(result["sessions"]) &&
        Arr.every(result["sessions"], (s) => isRecord(s) && typeof s["sessionId"] === "string") &&
        (result["nextCursor"] == null || typeof result["nextCursor"] === "string")
      ) {
        return { _tag: "Ok", value: result }
      }
      return { _tag: "Invalid", message: `expected object result with valid sessions array for ${method}` }
    case "session/prompt":
      if (
        isRecord(result) &&
        typeof result["stopReason"] === "string" &&
        result["stopReason"] !== "" &&
        (result["usage"] == null || isRecord(result["usage"]))
      ) {
        return { _tag: "Ok", value: result }
      }
      return { _tag: "Invalid", message: `expected object result with stopReason for ${method}` }
  }
  return method satisfies never
}

/**
 * The plumbing shared by the live and replay transports: request/response
 * correlation, notifications, the incoming queue and the exit signal.
 *
 * @internal
 */
export const makeRpcCore = Effect.fnUntraced(function*(
  write: (msg: P.Message) => Effect.Effect<void>,
  onIncoming?: (msg: Incoming) => Effect.Effect<void>
) {
  let nextId = 1
  const pending = new Map<
    P.RequestId,
    { method: P.ClientMethod; deferred: Deferred.Deferred<unknown, AntigravityRpcError | AgentError> }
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
  ): Effect.Effect<P.ClientRequests[M]["result"], AntigravityRpcError | AgentError> =>
    Effect.suspend(() => {
      if (closedReason !== null) return Effect.fail(agentError(`${closedReason}; cannot send ${method}`))
      const id = nextId++
      const deferred = Deferred.makeUnsafe<unknown, AntigravityRpcError | AgentError>()
      pending.set(id, { method, deferred })
      const msg: P.Message = params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params }
      // JSON-RPC responses are correlated by request id and typed by method in ClientRequests.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      return write(msg).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.onInterrupt(() => Effect.sync(() => pending.delete(id)))
      ) as Effect.Effect<P.ClientRequests[M]["result"], AntigravityRpcError | AgentError>
    })

  const notify = <M extends P.ClientNotificationMethod>(
    method: M,
    params: P.ClientNotifications[M]
  ): Effect.Effect<void, AgentError> =>
    Effect.suspend(() => {
      if (closedReason !== null) return Effect.fail(agentError(`${closedReason}; cannot send ${method}`))
      return write({ jsonrpc: "2.0", method, params })
    })

  /** Route one frame from the server. Returns server requests for the caller to answer. */
  const dispatch = (msg: P.Message): Effect.Effect<Option.Option<P.ServerRequest>> =>
    Effect.suspend(() => {
      if (P.isResponse(msg)) {
        const p = pending.get(msg.id)
        if (p === undefined) return Effect.succeedNone
        pending.delete(msg.id)
        if (msg.error !== undefined) {
          const err = normalizeErrorBody(msg.error)
          const done = Deferred.fail(
            p.deferred,
            AntigravityRpcError.make({
              method: p.method,
              code: err.code,
              message: err.message,
              ...(err.data !== undefined ? { data: err.data } : {})
            })
          )
          return Effect.as(done, Option.none())
        }
        const validated = validateRpcResult(p.method, msg.result)
        const done = validated._tag === "Ok"
          ? Deferred.succeed(p.deferred, validated.value)
          : Deferred.fail(
            p.deferred,
            AntigravityRpcError.make({
              method: p.method,
              code: P.INTERNAL_ERROR,
              message: `Invalid ${p.method} result: ${validated.message}`
            })
          )
        return Effect.as(done, Option.none())
      }
      if (P.isServerRequest(msg)) {
        const deliver = onIncoming !== undefined ? onIncoming(msg) : Queue.offer(incoming, msg)
        return Effect.as(deliver, Option.some(msg))
      }
      if (P.isNotification(msg)) {
        const deliver = onIncoming !== undefined ? onIncoming(msg) : Queue.offer(incoming, msg)
        return Effect.as(deliver, Option.none())
      }
      return Effect.succeedNone
    })

  return {
    request,
    notify,
    dispatch,
    failPending,
    hasPending: () => pending.size > 0,
    isPending: (id: P.RequestId) => pending.has(id),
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
const decodeErrorBody = Schema.decodeUnknownOption(RpcErrorBody)

const normalizeErrorBody = (error: unknown): P.RpcError => {
  const decoded = decodeErrorBody(error)
  if (Option.isSome(decoded)) return decoded.value
  return {
    code: P.INTERNAL_ERROR,
    message: `Invalid JSON-RPC error payload: ${Json.stringify(error)}`,
    data: error
  }
}

const WireMessage = Schema.Struct({
  jsonrpc: Schema.optionalKey(Schema.Literal("2.0")),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  params: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown)
})

const fromWire = ({ error, method, ...rest }: typeof WireMessage.Type): P.Message => ({
  ...rest,
  ...(method !== null && method !== undefined ? { method } : {}),
  ...(error !== null && error !== undefined ? { error: normalizeErrorBody(error) } : {})
})
const decodeWireLine = Schema.decodeUnknownOption(Schema.fromJsonString(WireMessage))
const decodeWire = Schema.decodeUnknownOption(WireMessage)

/**
 * A line of `agy acp` output as a `Message`; none for anything that isn't a JSON-RPC object.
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

const childEnv = (env: Readonly<Record<string, string | undefined>> | undefined) => ({ ...env })

const signalOf = (error: unknown): string | null => {
  const cause: unknown = Predicate.hasProperty(error, "cause") ? (error.cause ?? "") : ""
  const text = `${String(error)} ${String(cause)}`
  return /signal:? '?(SIG[A-Z0-9]+)/.exec(text)?.[1] ?? null
}

const REDACTED = "[REDACTED]"

/**
 * Clone an outbound ACP message for recording, redacting MCP server header
 * and environment values so credentials are never persisted.
 *
 * @internal
 */
export const redactForRecording = (msg: P.Message): P.Message => {
  if (!Predicate.isObject(msg.params)) return msg
  const params = msg.params as Record<string, unknown>
  const servers = params["mcpServers"]
  if (!Arr.isArray(servers)) return msg
  let changed = false
  const redactPairs = (list: unknown): unknown => {
    if (!Arr.isArray(list)) return list
    let localChanged = false
    const mapped = Arr.map(list, (item) => {
      if (Predicate.isObject(item) && "value" in item) {
        localChanged = true
        return { ...(item as Record<string, unknown>), value: REDACTED }
      }
      return item
    })
    if (localChanged) changed = true
    return localChanged ? mapped : list
  }
  const redactedServers = Arr.map(servers, (server) => {
    if (!Predicate.isObject(server)) return server
    const s = server as Record<string, unknown>
    const headers = "headers" in s ? redactPairs(s["headers"]) : undefined
    const env = "env" in s ? redactPairs(s["env"]) : undefined
    if (headers === s["headers"] && env === s["env"]) return server
    return {
      ...s,
      ...(headers !== undefined && { headers }),
      ...(env !== undefined && { env })
    }
  })
  if (!changed) return msg
  return {
    ...msg,
    params: {
      ...params,
      mcpServers: redactedServers
    }
  }
}

/**
 * Spawns `agy acp` through `ChildProcessSpawner`, one process per connection.
 *
 * @since 0.12.0
 * @category constructors
 */
export const make = (options: Options = {}) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const withFs = Effect.provideService(FileSystem.FileSystem, fs)
    const agyPath = options.agyPath ?? "agy"
    const forceKillAfter = options.forceKillAfter ?? Duration.seconds(10)
    const launcher = yield* Effect.serviceOption(Launcher.Launcher)
    const prepareWrap = Launcher.prepareWithFallback(launcher)

    let recording = false

    const version = yield* Effect.cached(
      spawner.string(ChildProcess.make(agyPath, ["--version"], { stderr: "ignore" })).pipe(
        Effect.timeoutOption(Duration.seconds(10)),
        Effect.mapBoth({
          onSuccess: (out) => (Option.isSome(out) ? /(\d+\.\d+\.\d+\S*)/.exec(out.value)?.[1] ?? null : null),
          onFailure: (cause) => agentError(`could not run ${agyPath} --version`, cause)
        })
      )
    )

    const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
    const usage = (env?: Readonly<Record<string, string | undefined>>): Effect.Effect<P.UsageSnapshot | null> =>
      spawner
        .string(
          ChildProcess.make(agyPath, ["usage", "--json"], {
            stderr: "ignore",
            env: childEnv(env),
            extendEnv: true
          })
        )
        .pipe(
          Effect.timeoutOption(Duration.seconds(15)),
          Effect.map((out): P.UsageSnapshot | null => Option.flatMap(out, decodeUsage).pipe(Option.getOrNull)),
          Effect.orElseSucceed(() => null)
        )

    const connect = (connectOptions: ConnectOptions): Effect.Effect<Connection, AgentError, Scope.Scope> =>
      Effect.gen(function*() {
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
        const marker = ProcessTree.newMarker()
        const command = wrap({
          command: agyPath,
          args: ["acp", ...(options.args ?? []), ...(connectOptions.args ?? [])]
        })
        const stdinQueue = yield* Queue.unbounded<string, Cause.Done>()
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(command.command, [...command.args], {
              cwd: connectOptions.cwd,
              detached: true,
              env: { ...childEnv(connectOptions.env), [ProcessTree.markerVariable]: marker },
              extendEnv: true,
              stdin: Stream.fromQueue(stdinQueue).pipe(Stream.encodeText),
              stdout: "pipe",
              stderr: "pipe",
              killSignal: "SIGTERM",
              forceKillAfter
            })
          )
          .pipe(Effect.mapError((cause) => agentError(`could not start ${command.command} (agy acp)`, cause)))
        const tracker = yield* ProcessTree.track(() => handle.pid)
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
            return Effect.asVoid(Queue.offer(stdinQueue, `${Json.stringify(msg)}\n`))
          })
        const core = yield* makeRpcCore(write, connectOptions.onIncoming)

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
        const answer = (req: P.ServerRequest): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (closing || exited) return Effect.void
            return Effect.suspend(() => onServerRequest(req)).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) => {
                  const error = Cause.findErrorOption(cause)
                  return write({
                    jsonrpc: "2.0",
                    id: req.id,
                    error: Option.isSome(error)
                      ? { code: error.value.code, message: error.value.message }
                      : { code: P.INTERNAL_ERROR, message: `effect-agent failed to handle ${req.method}` }
                  })
                },
                onSuccess: (result) => write({ jsonrpc: "2.0", id: req.id, result })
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
              onNone: () => Effect.void,
              onSome: (msg) =>
                Effect.suspend(() => {
                  if (closing || exited) return Effect.void
                  if ("method" in msg && msg.method === "session/update" && Predicate.isObject(msg.params)) {
                    const update = msg.params["update"]
                    const tag = Predicate.isObject(update) ? update["sessionUpdate"] : undefined
                    if (tag === "tool_call" || tag === "tool_call_update") tracker.nudge()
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
              ? `agy acp stdout reader failed: ${Cause.pretty(readerExit.cause)}`
              : "agy acp stdout closed"
            const log = failed ? Effect.logError("agy acp reader failed", readerExit.cause) : Effect.void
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
                `agy acp exited (${info.signal ?? `code ${info.exitCode}`})${
                  stderrTail.length > 0 ? `: ${pipe(stderrTail, Arr.takeRight(3), Arr.join(" | "))}` : ""
                }`
              )
              yield* core.endIncoming
              yield* Deferred.succeed(core.exitSignal, info)
            })
            return Effect.gen(function*() {
              yield* Effect.suspend(() =>
                ProcessTree.kill(marker, { grace: Duration.seconds(2), groups: tracker.groups() })
              ).pipe(withFs, Effect.forkScoped)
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
          Effect.mapError((cause) => {
            const reason = cause.message
            const stderr = stderrTail.length > 0 ? Arr.join(stderrTail, " | ") : ""
            const suffix = reason !== "" && stderr !== "" && !Str.includes(stderr)(reason)
              ? `${reason} (${stderr})`
              : reason !== ""
              ? reason
              : stderr
            return agentError(`agy acp initialize failed${suffix !== "" ? `: ${suffix}` : ""}`, cause)
          })
        )

        const recordUsage = (snapshot: P.UsageSnapshot | null): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (!owns) return Effect.void
            recorder.record({ dir: "usage", usage: snapshot })
            return flush
          })

        return {
          pid: handle.pid,
          initialize,
          request: core.request,
          notify: core.notify,
          incoming: core.incomingStream,
          exit: Deferred.await(core.exitSignal),
          exited: Deferred.isDone(core.exitSignal).pipe(
            Effect.flatMap((done) => (done ? core.exitSignal.pipe(Deferred.await, Effect.asSome) : Effect.succeedNone))
          ),
          close,
          kill,
          recordUsage
        } satisfies Connection
      })

    return AntigravityAcp.of({ connect, version, usage })
  })

/**
 * @since 0.12.0
 * @category layers
 */
export const layer = (
  options: Options = {}
): Layer.Layer<AntigravityAcp, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(AntigravityAcp, make(options))
