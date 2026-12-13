/**
 * A `CodexAppServer` that replays a recorded session with no process.
 *
 * ```ts skip-type-checking
 * CodexAgent.layer().pipe(Layer.provide(CodexReplay.layer(jsonlText)))
 * ```
 *
 * A recording is what `CodexAppServer.layer({ record })` writes: one JSON
 * object per line, `{"dir":"out","msg":...}` for client->server frames and
 * `{"dir":"in","msg":...}` for server->client frames. A line
 * `{"dir":"exit","exitCode":null,"signal":"SIGKILL"}` simulates app-server
 * dying at that point.
 *
 * Each client request is matched to the next recorded `out` request with the
 * same method; the recorded `in` frames after it are then delivered, up to
 * the next recorded `out` request. Response ids are rewritten to the client's
 * request ids, and recorded `clientUserMessageId`s to the client's.
 *
 * @since 0.1.0
 */
import {
  Array as Arr,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  pipe,
  Predicate,
  Record,
  Schema,
  String as Str
} from "effect"
import { AgentError } from "../AgentError.ts"
import * as P from "../internal/codex/protocol.ts"
import {
  CodexAppServer,
  type Connection,
  decodeMessageValue,
  makeRpcCore,
  parseUserAgentVersion,
  type ProcessExit
} from "./CodexAppServer.ts"

/**
 * One line of a recording.
 *
 * @since 0.13.0
 * @category models
 */
export type RecordLine =
  | { readonly dir: "out" | "in"; readonly msg: P.Message }
  | { readonly dir: "exit"; readonly exitCode: number | null; readonly signal: string | null }

const RecordingLine = Schema.Union([
  Schema.Struct({ dir: Schema.Literals(["out", "in"]), msg: Schema.Unknown }),
  Schema.Struct({
    dir: Schema.Literal("exit"),
    exitCode: Schema.NullOr(Schema.Finite),
    signal: Schema.NullOr(Schema.String)
  })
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
    return [{ dir: decoded.dir, msg: Option.getOrElse(decodeMessageValue(decoded.msg), fail) }]
  })

const agentError = (message: string) => AgentError.make({ message, provider: "codex" })

const isOutRequest = (f: RecordLine): f is { dir: "out"; msg: P.Message } =>
  f.dir === "out" && f.msg.method !== undefined && f.msg.id !== undefined

/** Replace every string found in `map` anywhere in a JSON value. */
const rewrite = (value: unknown, map: ReadonlyMap<string, string>): unknown => {
  if (map.size === 0) return value
  if (typeof value === "string") return map.get(value) ?? value
  if (Arr.isArray(value)) return Arr.map(value, (v) => rewrite(v, map))
  if (Predicate.isObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Record.toEntries(value)) out[k] = rewrite(v, map)
    return out
  }
  return value
}

/**
 * Whether a rewritten frame is still one. `rewrite` keeps a frame's shape
 * (strings stay strings), so this holds; it checks the fields the RPC core reads.
 */
const isMessage = (value: unknown): value is P.Message =>
  Predicate.isObject(value) &&
  (!("id" in value) || value.id === undefined || typeof value.id === "string" || typeof value.id === "number") &&
  (!("method" in value) || value.method === undefined || typeof value.method === "string") &&
  (!("error" in value) || value.error === undefined || Predicate.isObject(value.error))

const clientUserMessageIdOf = (params: unknown): unknown =>
  Predicate.hasProperty(params, "clientUserMessageId") ? params.clientUserMessageId : undefined

const ignore = (): Effect.Effect<void> => Effect.void

const connect = (frames: ReadonlyArray<RecordLine>) =>
  Effect.gen(function*() {
    let cursor = 0
    /** recorded request id -> client request id */
    const ids = new Map<P.RequestId, P.RequestId>()
    /** recorded clientUserMessageId -> client's */
    const strings = new Map<string, string>()
    let exited = false

    // Assigned below; `write` needs `core` to deliver responses.
    let deliver: (msg: P.Message) => Effect.Effect<void> = ignore
    let onExit: (exit: ProcessExit) => Effect.Effect<void> = ignore

    const write = (msg: P.Message): Effect.Effect<void> =>
      Effect.gen(function*() {
        if (msg.method === undefined || msg.id === undefined) return // notifications and responses to server requests
        if (exited) return
        let i = cursor
        let recorded: P.Message | undefined
        while (i < frames.length && recorded === undefined) {
          const frame = frames[i]
          if (isOutRequest(frame) && frame.msg.method === msg.method) recorded = frame.msg
          else i++
        }
        if (recorded === undefined) {
          yield* deliver({
            id: msg.id,
            error: { code: -32000, message: `replay: no recorded ${msg.method} request left` }
          })
          return
        }
        ids.set(recorded.id!, msg.id)
        const recordedClientId = clientUserMessageIdOf(recorded.params)
        const clientId = clientUserMessageIdOf(msg.params)
        if (typeof recordedClientId === "string" && typeof clientId === "string") {
          strings.set(recordedClientId, clientId)
        }
        cursor = i + 1
        while (cursor < frames.length && !isOutRequest(frames[cursor])) {
          const frame = frames[cursor++]
          if (frame.dir === "exit") {
            exited = true
            yield* onExit({ exitCode: frame.exitCode, signal: frame.signal })
            return
          }
          if (frame.dir !== "in") continue
          const m = rewrite(frame.msg, strings)
          if (!isMessage(m)) continue
          if (P.isResponse(m)) {
            const id = ids.get(m.id!)
            if (id !== undefined) yield* deliver({ ...m, id })
          } else {
            yield* deliver(m)
          }
        }
      })

    const core = yield* makeRpcCore(write)
    deliver = (msg) => Effect.asVoid(core.dispatch(msg))
    const finish = (exit: ProcessExit) =>
      Effect.gen(function*() {
        if (yield* Deferred.isDone(core.exitSignal)) return
        yield* core.failPending(`codex app-server exited (${exit.signal ?? `code ${exit.exitCode}`})`)
        yield* core.endIncoming
        yield* Deferred.succeed(core.exitSignal, exit)
      })
    onExit = finish

    const initialize = yield* core
      .request("initialize", {
        clientInfo: { name: "effect_agent", title: null, version: "0.0.0" },
        capabilities: { experimentalApi: true, requestAttestation: false }
      })
      .pipe(Effect.mapError((e) => agentError(`replay initialize failed: ${e.message}`)))

    const stop = (signal: string) =>
      Effect.suspend(() => {
        exited = true
        return finish({ exitCode: null, signal })
      })
    const close = stop("SIGTERM")
    yield* Effect.addFinalizer(() => close)

    return {
      pid: null,
      initialize,
      request: core.request,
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
 * @since 0.1.0
 * @category testing
 */
export const layer = (recording: string | ReadonlyArray<RecordLine>): Layer.Layer<CodexAppServer> => {
  const frames = typeof recording === "string" ? parse(recording) : recording
  const init = pipe(
    frames,
    Arr.findFirst((f, i) =>
      f.dir === "in" && P.isResponse(f.msg) && i > 0 &&
      Arr.some(Arr.take(frames, i), (g) => g.dir === "out" && g.msg.method === "initialize")
    ),
    Option.flatMap((f) => (f.dir === "exit" ? Option.none() : Option.some(f.msg.result))),
    Option.getOrUndefined
  )
  const userAgent = Predicate.hasProperty(init, "userAgent") && typeof init.userAgent === "string"
    ? init.userAgent
    : undefined
  return Layer.succeed(
    CodexAppServer,
    CodexAppServer.of({
      connect: () => connect(frames),
      version: Effect.succeed(userAgent !== undefined ? parseUserAgentVersion(userAgent) : null)
    })
  )
}

/**
 * `layer` for a recording file, read when the layer is built.
 *
 * @since 0.13.0
 * @category testing
 */
export const layerFile = (path: string): Layer.Layer<CodexAppServer, never, FileSystem.FileSystem> =>
  // A recording that can't be read is a bug in the caller's setup.
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
    Effect.orDie,
    Effect.map(layer),
    Layer.unwrap
  )
