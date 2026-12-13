/**
 * An `AntigravityAcp` that replays a recorded session with no process.
 *
 * ```ts skip-type-checking
 * AntigravityAgent.layer().pipe(Layer.provide(AntigravityReplay.layer(jsonlText)))
 * ```
 *
 * A recording is what `AntigravityAcp.layer({ record })` writes: one JSON
 * object per line, `{"dir":"out","msg":...}` for client->server frames and
 * `{"dir":"in","msg":...}` for server->client frames. A line
 * `{"dir":"exit","exitCode":null,"signal":"SIGKILL"}` simulates `agy acp`
 * dying at that point; `{"dir":"usage","usage":...}` supplies the `agy usage`
 * snapshot for `Agent.status`.
 *
 * Each client request or notification (`session/cancel`) is matched to the
 * next recorded `out` frame with the same method; the recorded `in` frames
 * after it are then delivered, up to the next recorded `out` frame. Response
 * ids are rewritten to the client's request ids.
 *
 * @since 0.12.0
 */
import {
  Array as Arr,
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  pipe,
  Predicate,
  Queue,
  Schema,
  String as Str
} from "effect"
import { AgentError } from "../AgentError.ts"
import * as P from "../internal/antigravity/protocol.ts"
import {
  AntigravityAcp,
  type Connection,
  type ConnectOptions,
  decodeMessageValue,
  defaultServerRequestHandler,
  initializeParams,
  makeRpcCore,
  type ProcessExit
} from "./AntigravityAcp.ts"

/**
 * One line of a recording.
 *
 * @since 0.13.0
 * @category models
 */
export type RecordLine =
  | { readonly dir: "out" | "in"; readonly msg: P.Message }
  | { readonly dir: "exit"; readonly exitCode: number | null; readonly signal: string | null }
  | { readonly dir: "usage"; readonly usage: P.UsageSnapshot | null }

const RecordingLine = Schema.Union([
  Schema.Struct({ dir: Schema.Literals(["out", "in"]), msg: Schema.Unknown }),
  Schema.Struct({
    dir: Schema.Literal("exit"),
    exitCode: Schema.NullOr(Schema.Finite),
    signal: Schema.NullOr(Schema.String)
  }),
  Schema.Struct({ dir: Schema.Literal("usage"), usage: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)) })
])
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(RecordingLine))

/**
 * Parses JSONL recording text into `RecordLine`s. Throws on a line that isn't one.
 *
 * @since 0.13.0
 * @category testing
 */
export const parse = (jsonl: string): ReadonlyArray<RecordLine> =>
  Arr.flatMap(Str.split(jsonl, "\n"), (line, i): Array<RecordLine> => {
    if (Str.trim(line) === "") return []
    const fail = () => {
      throw new Error(`line ${i + 1} of the recording is not a recording line: ${Str.slice(0, 200)(line)}`)
    }
    const decoded = Option.getOrElse(decodeLine(line), fail)
    if (decoded.dir === "exit") return [decoded]
    if (decoded.dir === "usage") return [{ dir: "usage", usage: decoded.usage }]
    return [{ dir: decoded.dir, msg: Option.getOrElse(decodeMessageValue(decoded.msg), fail) }]
  })

const agentError = (message: string) => AgentError.make({ message, provider: "antigravity" })

/** Outgoing requests and client notifications (`session/cancel`), excluding responses to server requests. */
const isOutMethod = (f: RecordLine): f is { dir: "out"; msg: P.Message & { readonly method: string } } =>
  f.dir === "out" && f.msg.method !== undefined

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Arr.isArray(value)

const rewriteIdField = (
  obj: Readonly<Record<string, unknown>>,
  key: string,
  map: ReadonlyMap<string, string>
): Readonly<Record<string, unknown>> => {
  const value = obj[key]
  if (typeof value !== "string") return obj
  const mapped = map.get(value)
  return mapped === undefined ? obj : { ...obj, [key]: mapped }
}

/** Rewrite recorded client messageIds only in protocol message-ID fields, never in content text. */
const rewriteMessageIds = (msg: P.Message, map: ReadonlyMap<string, string>): P.Message => {
  if (map.size === 0) return msg
  let result = msg.result
  if (isRecord(result)) {
    result = rewriteIdField(rewriteIdField(result, "userMessageId", map), "messageId", map)
  }
  let params = msg.params
  if (isRecord(params)) {
    let nextParams = rewriteIdField(rewriteIdField(params, "userMessageId", map), "messageId", map)
    const update = nextParams["update"]
    if (isRecord(update)) {
      let nextUpdate = rewriteIdField(update, "userMessageId", map)
      if (nextUpdate["sessionUpdate"] === "user_message_chunk") {
        nextUpdate = rewriteIdField(nextUpdate, "messageId", map)
      }
      if (nextUpdate !== update) nextParams = { ...nextParams, update: nextUpdate }
    }
    params = nextParams
  }
  if (result === msg.result && params === msg.params) return msg
  return {
    ...msg,
    ...(result !== msg.result ? { result } : {}),
    ...(params !== msg.params ? { params } : {})
  }
}

const messageIdOf = (params: unknown): unknown =>
  Predicate.hasProperty(params, "messageId") ? params.messageId : undefined

const connect = (frames: ReadonlyArray<RecordLine>, options?: ConnectOptions) =>
  Effect.gen(function*() {
    let cursor = 0
    /** recorded request id -> client request id */
    const ids = new Map<P.RequestId, P.RequestId>()
    /** client request ids that have already been picked up by the replay driver */
    const writtenClientIds = new Set<P.RequestId>()
    /** recorded messageId -> client messageId */
    const strings = new Map<string, string>()
    let exited = false

    const scope = yield* Effect.scope
    const outQueue = yield* Queue.unbounded<P.Message, Cause.Done>()
    const write = (msg: P.Message): Effect.Effect<void> =>
      Effect.suspend(
        () => (msg.method === undefined || exited ? Effect.void : Effect.asVoid(Queue.offer(outQueue, msg)))
      )

    const core = yield* makeRpcCore(write, options?.onIncoming)
    const onServerRequest = options?.onServerRequest ?? defaultServerRequestHandler
    const answer = (req: P.ServerRequest): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (exited) return Effect.void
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

    const deliver = (msg: P.Message): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (exited) return Effect.void
        return core.dispatch(msg).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (req) => (exited ? Effect.void : Effect.forkIn(answer(req), scope))
            })
          ),
          Effect.asVoid
        )
      })
    const finish = (exit: ProcessExit, reason?: string) =>
      Effect.gen(function*() {
        if (yield* Deferred.isDone(core.exitSignal)) return
        yield* Queue.end(outQueue)
        yield* core.failPending(reason ?? `agy acp exited (${exit.signal ?? `code ${exit.exitCode}`})`)
        yield* core.endIncoming
        yield* Deferred.succeed(core.exitSignal, exit)
      })

    const hasWrittenPending = (): boolean => {
      for (const clientId of writtenClientIds) {
        if (core.isPending(clientId)) return true
        writtenClientIds.delete(clientId)
      }
      return false
    }

    const canSettlePending = (method: string): boolean => {
      for (let j = cursor; j < frames.length; j++) {
        const f = frames[j]
        if (isOutMethod(f)) {
          // Before `connect()` returns, the caller cannot issue another request to advance past `initialize`.
          if (method === "initialize") return false
          continue
        }
        if (f.dir === "exit") return true
        if (f.dir === "in" && P.isResponse(f.msg)) {
          const clientId = ids.get(f.msg.id)
          if (clientId !== undefined && core.isPending(clientId)) return true
        }
      }
      return false
    }

    const processOut = (msg: P.Message): Effect.Effect<void> =>
      Effect.gen(function*() {
        if (msg.method === undefined || exited) return
        const method = msg.method
        let i = cursor
        let recorded: (P.Message & { readonly method: string }) | undefined
        while (i < frames.length && recorded === undefined) {
          const frame = frames[i]
          if (isOutMethod(frame) && frame.msg.method === method) recorded = frame.msg
          else i++
        }
        if (recorded === undefined) {
          if (msg.id !== undefined) {
            yield* deliver({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32099, message: `replay: no recorded ${method} request left` }
            })
          }
          return
        }
        if (msg.id !== undefined) writtenClientIds.add(msg.id)
        if (recorded.id !== undefined && msg.id !== undefined) ids.set(recorded.id, msg.id)
        const recordedMsgId = messageIdOf(recorded.params)
        const clientMsgId = messageIdOf(msg.params)
        if (typeof recordedMsgId === "string" && typeof clientMsgId === "string") {
          strings.set(recordedMsgId, clientMsgId)
        }
        cursor = i + 1
        while (!exited && cursor < frames.length && !isOutMethod(frames[cursor])) {
          const frame = frames[cursor++]
          if (frame.dir === "exit") {
            exited = true
            yield* finish({ exitCode: frame.exitCode, signal: frame.signal })
            return
          }
          if (frame.dir !== "in") continue
          const m = rewriteMessageIds(frame.msg, strings)
          if (P.isResponse(m)) {
            const id = ids.get(m.id)
            if (id !== undefined) yield* deliver({ ...m, id })
          } else {
            yield* deliver(m)
          }
        }
        if (!exited && hasWrittenPending() && !canSettlePending(method)) {
          exited = true
          yield* finish(
            { exitCode: null, signal: null },
            cursor >= frames.length
              ? "replay: recording ended before response"
              : `replay: ${method} has no remaining response or exit in recording`
          )
        }
      })

    // Single connection-scoped driver owns cursor advancement, matching live stdio delivery:
    // outbound writes from `onIncoming` enqueue without deadlock, interrupting a caller
    // never stops delivery of remaining frames or a trailing `exit`, and any unexpected
    // driver termination settles pending requests, the incoming stream, and `exit`.
    const driver = yield* Queue.take(outQueue).pipe(
      Effect.flatMap(processOut),
      Effect.forever,
      Effect.ignore,
      Effect.onExit((driverExit) => {
        if (exited) return Effect.void
        exited = true
        const reason = Exit.isFailure(driverExit)
          ? `replay driver failed: ${Cause.pretty(driverExit.cause)}`
          : "replay driver stopped unexpectedly"
        return finish({ exitCode: null, signal: null }, reason)
      }),
      Effect.forkIn(scope)
    )

    const initialize = yield* core
      .request("initialize", initializeParams())
      .pipe(Effect.mapError((e) => agentError(`replay initialize failed: ${e.message}`)))

    const stop = (signal: string) =>
      Effect.uninterruptible(
        Effect.suspend(() => {
          exited = true
          return finish({ exitCode: null, signal }).pipe(
            Effect.andThen(Fiber.interrupt(driver).pipe(Effect.forkDetach)),
            Effect.asVoid
          )
        })
      )
    const close = stop("SIGTERM")
    yield* Effect.addFinalizer(() => close)

    return {
      pid: null,
      initialize,
      request: core.request,
      notify: core.notify,
      incoming: core.incomingStream,
      exit: Deferred.await(core.exitSignal),
      exited: Deferred.isDone(core.exitSignal).pipe(
        Effect.flatMap((done) => (done ? core.exitSignal.pipe(Deferred.await, Effect.asSome) : Effect.succeedNone))
      ),
      close,
      kill: stop("SIGKILL")
    } satisfies Connection
  })

/**
 * `recording` is JSONL text (as written by `record`) or parsed frames.
 *
 * @since 0.12.0
 * @category testing
 */
export const layer = (recording: string | ReadonlyArray<RecordLine>): Layer.Layer<AntigravityAcp> => {
  const frames = typeof recording === "string" ? parse(recording) : recording
  const init = pipe(
    frames,
    Arr.findFirst(
      (f, i) =>
        f.dir === "in" &&
        P.isResponse(f.msg) &&
        i > 0 &&
        Arr.some(Arr.take(frames, i), (g) => g.dir === "out" && g.msg.method === "initialize")
    ),
    Option.flatMap((f) => (f.dir === "in" ? Option.some(f.msg.result) : Option.none())),
    Option.getOrUndefined
  )
  const agentInfo = Predicate.hasProperty(init, "agentInfo") && Predicate.isObject(init.agentInfo)
    ? init.agentInfo
    : undefined
  const version =
    agentInfo !== undefined && Predicate.hasProperty(agentInfo, "version") && typeof agentInfo.version === "string"
      ? agentInfo.version
      : null
  const usageSnapshot = pipe(
    frames,
    Arr.findFirst((f): f is { readonly dir: "usage"; readonly usage: P.UsageSnapshot | null } => f.dir === "usage"),
    Option.map((f) => f.usage),
    Option.getOrNull
  )
  return Layer.succeed(
    AntigravityAcp,
    AntigravityAcp.of({
      connect: (options) => connect(frames, options),
      version: Effect.succeed(version),
      usage: () => Effect.succeed(usageSnapshot)
    })
  )
}

/**
 * `layer` for a recording file, read when the layer is built.
 *
 * @since 0.13.0
 * @category testing
 */
export const layerFile = (path: string): Layer.Layer<AntigravityAcp, never, FileSystem.FileSystem> =>
  // A recording that can't be read is a bug in the caller's setup.
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
    Effect.orDie,
    Effect.map(layer),
    Layer.unwrap
  )
