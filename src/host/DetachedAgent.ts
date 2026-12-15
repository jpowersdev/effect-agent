/**
 * Sessions that outlive the process that started them. Each session runs in
 * its own host process, started detached; clients talk to it over a unix
 * socket, and any process can `attach` to it again by session id, catch up on
 * the events it missed, and keep controlling it.
 *
 * The host process runs your own entry point, which runs `SessionHost.run`
 * (see `SessionHost.ts`); `host` says how to start it:
 *
 * ```ts skip-type-checking
 * const layer = DetachedAgent.layer({
 *   provider: "claude",
 *   host: { command: process.execPath, args: [fileURLToPath(new URL("./host.ts", import.meta.url))] },
 *   onScopeClose: "detach",
 * }).pipe(Layer.provide(NodeServices.layer))
 *
 * // process A
 * const session = yield* (yield* Agent).open({ cwd })
 * yield* session.send("long task")       // A may now exit; the session keeps running
 *
 * // process B
 * const session = yield* (yield* DetachedAgent.SessionHosts).attach(sessionId)
 * yield* session.eventsFrom(0).pipe(Stream.runForEach(persist))
 * ```
 *
 * `DetachedAgent.layer` provides `Agent` (so existing programs work unchanged)
 * and `SessionHosts` (`open` typed as `DetachedSession`, `attach`, `list`,
 * `eventLog`). Hooks stay in the client: the host forwards each hook call to
 * an attached client that has hooks (see `AttachOptions`).
 *
 * Platform: the layer needs a `ChildProcessSpawner` (for `status` and
 * `history`, which run locally), so provide `NodeServices.layer` or
 * `BunServices.layer`. It talks to hosts over unix sockets through
 * `@effect/platform-node-shared`, as both of those platforms do.
 *
 * Hosts are started with `detached: true` and survive their caller, but a
 * service manager may still kill them. A runner under systemd with the
 * default `KillMode=control-group` has every process in its cgroup killed
 * when it restarts, hosts included.
 *
 * To prevent that, provide a `Launcher` that wraps the host in its own scope
 * (`systemd-run --user --scope ...`, see `Launcher.ts`). It applies to the
 * host command, so the host and the agent CLI it runs share that scope.
 *
 * @since 0.1.0
 */
// The unix-socket client Effect's Node and Bun platforms both use.
import * as NodeSocket from "@effect/platform-node-shared/NodeSocket"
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
  Result,
  Schedule,
  Schema,
  Scope,
  Stream,
  String as Str
} from "effect"
import { SecureRandom } from "effect/crypto"
import type { ChildProcessSpawner } from "effect/process"
import { RpcClient, RpcClientError, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import {
  Agent,
  type BeforeToolResult,
  type Hooks,
  isToolRefusal,
  type SessionOptions,
  toSessionSettings
} from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import type { AgentEvent } from "../AgentEvent.ts"
import {
  type AgentSession,
  ConnectionLost,
  SessionClosed,
  type SessionError,
  SessionId,
  SessionNotFound
} from "../AgentSession.ts"
import { AntigravityPricing } from "../internal/antigravity/pricingRef.ts"
import { CodexPricing } from "../internal/codex/pricingRef.ts"
import * as EventFile from "../internal/host/eventFile.ts"
import {
  acquireSessionLock,
  defaults as hostDefaults,
  isLive,
  pruneEvents,
  readManifest
} from "../internal/host/files.ts"
import { providerLayer } from "../internal/host/providers.ts"
import { closeSync, openSync, spawn } from "../internal/node.ts"
import { exactToolNamesProblem, HooksNotRun, isHooksNotRun, optionsProblem } from "../internal/session.ts"
import * as Launcher from "../Launcher.ts"
import type { MessageId } from "../Message.ts"
import * as ProcessTree from "../ProcessTree.ts"
import type { TurnFailure, TurnId, TurnSucceeded } from "../Turn.ts"
import {
  defaultDir,
  ensureDir,
  eventsPath,
  HostSpec,
  type Manifest,
  manifestPath,
  type ProviderSpec,
  ReadyLine,
  sessionIdProblem,
  socketPath
} from "./HostSpec.ts"
import {
  type EventsTrimmed,
  type HookName,
  type HookRequest,
  type HookStreamItem,
  type HostInfo,
  HostRpcs,
  type SeqEvent
} from "./protocol.ts"

const isAgentError = Schema.is(AgentError)
const isClientError = Schema.is(RpcClientError.RpcClientError)

/**
 * `cause` as one without the client's own error, for a cause `droppedUnder`
 * found none in. The type can't follow that check, so it is asserted here.
 */
const notDropped = <E>(cause: Cause.Cause<E>): Cause.Cause<Exclude<E, RpcClientError.RpcClientError>> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  cause as Cause.Cause<Exclude<E, RpcClientError.RpcClientError>>

/**
 * Options for `layer`.
 *
 * @since 0.1.0
 * @category models
 */
export interface Options extends ProviderSpec {
  /** Where hosts keep their sockets, manifests and logs. Default `HostSpec.defaultDir()`. */
  readonly dir?: string
  /**
   * Events each host keeps in memory for `eventsFrom`. With `persistEvents`
   * this is a cache in front of the events file. Default 50 000.
   */
  readonly maxEvents?: number
  /**
   * Hosts append every event to `<dir>/<sessionId>.events.jsonl` (mode 0600),
   * so `eventsFrom` can serve any seq, `awaitTurn` and `awaitMessage` any
   * turn, and `SessionHosts.eventLog` can read a session's log after its host has
   * exited. Default true.
   */
  readonly persistEvents?: boolean
  /**
   * How long an events file is kept after its host exits (from its mtime).
   * Expired files are removed by `list`, `attach`, `eventLog` and host startup.
   * Default 24 hours.
   */
  readonly retainEvents?: Duration.Input
  /**
   * When the connection to a host drops (other than by `detach`/`stop` or the
   * session ending), re-dial it on this schedule: subscriptions resume from
   * the last seq they delivered, and calls in flight are retried (`send`,
   * `steer` and `turn` carry a request id, so the host acts on them once).
   * Calls fail with `ConnectionLost` when the schedule gives up, or at once if the
   * host is gone (manifest removed or pid dead). `false`: fail on the first
   * drop. Default `defaultReconnect`.
   */
  readonly reconnect?: Schedule.Schedule<unknown, AgentError> | false
  /**
   * How long a host waits for a client to answer a hook call before the hook
   * adds nothing. Default 5 seconds. `open`/`attach` can override it per session.
   */
  readonly hookTimeout?: Duration.Input
  /**
   * Internal, tests only (see `HostSpec.testDropBeforeReply`).
   *
   * @internal
   */
  readonly testDropBeforeReply?: ReadonlyArray<string>
  /**
   * Internal, tests only (see `HostSpec.testInvokeHook`).
   *
   * @internal
   */
  readonly testInvokeHook?: boolean
  /** A host ends its session after this long idle with no client attached. Default 30 minutes. */
  readonly orphanTimeout?: Duration.Input
  /** How long a host keeps serving after its session ends. Default 5 seconds. */
  readonly linger?: Duration.Input
  /**
   * How to start a host process: a command that runs your entry point, which
   * runs `SessionHost.run`. The `Launcher`, if any, wraps it.
   */
  readonly host: Launcher.Command
  /** How long `open` waits for the host to report it is ready. Default 60 seconds. */
  readonly readyTimeout?: Duration.Input
  /**
   * What closing the Scope a session was opened (or attached) in does:
   * `"stop"` (default) stops the session, as with a local session; `"detach"`
   * only drops the connection, leaving the session running in its host.
   */
  readonly onScopeClose?: "stop" | "detach"
}

/**
 * Backoff from 100 ms, doubling, capped at 2 s between attempts; gives up after 30 s.
 *
 * @since 0.1.0
 * @category constants
 */
export const defaultReconnect: Schedule.Schedule<Duration.Duration> = Schedule.max([
  Schedule.min([Schedule.exponential("100 millis", 2), Schedule.spaced("2 seconds")]),
  Schedule.during("30 seconds")
])

/** Why a call can't reach the host: it's gone (or unreachable), or this handle was detached. */
type Unreachable = ConnectionLost | SessionClosed

/**
 * `AgentSession`, plus what reattaching needs.
 *
 * @since 0.1.0
 * @category models
 */
export interface DetachedSession extends AgentSession {
  /** The host process's pid. */
  readonly hostPid: number
  readonly socket: string
  /**
   * Every event with `seq >= fromSeq`, then live ones, until the session
   * ends. Survives reconnects with no gap or duplicate. Fails with
   * `EventsTrimmed` rather than skipping events silently if `fromSeq` is older
   * than the host's cache and the events file isn't there to read it from
   * (`persistEvents: false`, or the file is missing or unreadable).
   */
  readonly eventsFrom: (fromSeq: number) => Stream.Stream<SeqEvent, EventsTrimmed | SessionError>
  /** The last event's sequence number (-1 before any). */
  readonly lastSeq: Effect.Effect<number, SessionError>
  readonly info: Effect.Effect<HostInfo, SessionError>
  /**
   * That turn's ending: at once if it already ended (even before a reattach),
   * otherwise when it does. The host keeps the last 10 000 endings in memory
   * and finds older ones in the events file; with `persistEvents: false`, an
   * older one fails with `AgentError`.
   */
  readonly awaitTurn: (turnId: TurnId) => Effect.Effect<TurnSucceeded, TurnFailure | SessionError>
  /**
   * The ending of the turn a message landed in, by the `MessageId` that `send`
   * returned: persist that, and a runner restarted mid-turn can pick the result
   * up without knowing the turn id. Fails with `AgentError` if the message was
   * dropped, never reached a turn, or wasn't sent through this host.
   */
  readonly awaitMessage: (messageId: MessageId) => Effect.Effect<TurnSucceeded, TurnFailure | SessionError>
  /** Drop the connection and leave the session running. Calls made after it fail with `SessionClosed`. */
  readonly detach: Effect.Effect<void>
  /** Close the session now (killing its processes) and wait for the host to exit. */
  readonly stop: Effect.Effect<void, SessionError>
}

/**
 * Options for `SessionHosts.attach`.
 *
 * @since 0.1.0
 * @category models
 */
export interface AttachOptions {
  /**
   * Answer the session's hook calls with these, whatever it was opened with
   * (a session registers every hook its provider supports). Of the attached
   * clients with a hook, the one that attached most recently answers it; a
   * client attached without hooks never does. Fails if the session can't run
   * one of them: the provider doesn't support it (Antigravity takes only
   * `beforeTool`), or a policy stopped hooks when the session opened. See
   * `info.capabilities.hooks` and `info.capabilities.refuseTool`.
   */
  readonly hooks?: Hooks
  /** Override `Options.hookTimeout` for the calls this client answers. */
  readonly hookTimeout?: Duration.Input
}

const hookNames = (hooks: Hooks | undefined): Array<HookName> =>
  hooks === undefined
    ? []
    : Arr.filter(["beforeTool", "afterTool", "beforeStop"] as const, (k) => hooks[k] !== undefined)

const hooksSupported = (
  caps: { readonly hooks: boolean; readonly refuseTool: boolean },
  names: ReadonlyArray<HookName>
): boolean => caps.hooks || (caps.refuseTool && Arr.every(names, (n) => n === "beforeTool"))

/**
 * Types for the `SessionHosts` service.
 *
 * @since 0.15.0
 * @category services
 */
export declare namespace SessionHosts {
  /**
   * The `SessionHosts` service interface (`yield* SessionHosts`).
   *
   * @since 0.15.0
   * @category models
   */
  export interface Service {
    /**
     * Opens a `DetachedSession` with the same options as `Agent.open`.
     * `options.hooks` stay in this process: the host forwards each hook call to
     * an attached client that has that hook (see `attach`). Fails if the
     * provider doesn't support a hook that was passed.
     */
    readonly open: (
      options: SessionOptions,
      session?: { readonly hookTimeout?: Duration.Input }
    ) => Effect.Effect<DetachedSession, SessionNotFound | AgentError, Scope.Scope>
    /** Connect to a running host. `SessionNotFound` when no live host has that session. */
    readonly attach: (
      sessionId: SessionId,
      options?: AttachOptions
    ) => Effect.Effect<DetachedSession, SessionNotFound | AgentError, Scope.Scope>
    /** Live hosts in the directory; manifests of dead ones (and expired events files) are removed. */
    readonly list: Effect.Effect<ReadonlyArray<Manifest>>
    /**
     * A session's log, `{ seq, event }` from `fromSeq` (default 0), whether
     * or not its host is still running: from a live host it follows live
     * events until the session ends (as `eventsFrom`); otherwise it reads
     * the events file to its end and completes. `SessionNotFound` if there is
     * neither a live host nor an events file.
     */
    readonly eventLog: (
      sessionId: SessionId,
      fromSeq?: number
    ) => Stream.Stream<SeqEvent, SessionNotFound | EventsTrimmed | SessionError>
  }
}

/**
 * What detached sessions add to `Agent`: `open` typed as `DetachedSession`, `attach` by session id, `list` of live hosts, and `eventLog` for a session's log.
 *
 * @since 0.13.0
 * @category services
 */
export class SessionHosts extends Context.Service<SessionHosts, SessionHosts.Service>()(
  "@jpowersdev/effect-agent/host/DetachedAgent/SessionHosts"
) {}

const removeHostFiles = (
  dir: string,
  sessionId: string
): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    // Only remove stale host files when we hold the session lock, so a client can never
    // unlink a replacement host's socket while it is starting up.
    const lock = yield* acquireSessionLock(dir, sessionId).pipe(Effect.exit)
    if (Exit.isFailure(lock) || !("acquired" in lock.value)) return
    yield* Effect.gen(function*() {
      const current = yield* readManifest(manifestPath(dir, sessionId))
      if (current !== undefined && isLive(current)) return
      yield* Effect.ignore(fs.remove(manifestPath(dir, sessionId), { force: true }))
      yield* Effect.ignore(fs.remove(socketPath(dir, sessionId), { force: true }))
    }).pipe(Effect.ensuring(lock.value.release))
  })

/** What `answerHooks` needs from a connection to a host. */
interface HookChannel {
  /** `HookRequests`, followed across reconnects. */
  readonly requests: (registration: {
    readonly clientId: string
    readonly hooks: ReadonlyArray<HookName>
    readonly timeoutMs: number
  }) => Stream.Stream<HookStreamItem, unknown>
  readonly respond: (hookId: string, answer: HookAnswer, deliveryId?: string) => Effect.Effect<void>
  /** Hooks run here, so they outlive the request that delivered them. */
  readonly scope: Scope.Scope
  readonly agentError: (message: string) => AgentError
}

/** What a client sends back for one hook call: `HookResponse`'s payload, less its id. */
interface HookAnswer {
  readonly result: string | null
  readonly refuse?: boolean
}

const nothing: HookAnswer = { result: null }

const answerOf = (result: BeforeToolResult): HookAnswer =>
  isToolRefusal(result)
    ? { result: result.reason, refuse: true }
    : Option.isSome(result) && result.value !== ""
    ? { result: result.value }
    : nothing

/** A hook request run with this client's hooks. */
const runHook = (hooks: Hooks, request: HookRequest): Effect.Effect<BeforeToolResult> => {
  const c = request.call
  switch (request.hook) {
    case "beforeTool":
      return hooks.beforeTool !== undefined && c !== null
        ? hooks.beforeTool({ callId: c.callId, name: c.name, input: c.input })
        : Effect.succeedNone
    case "afterTool":
      return hooks.afterTool !== undefined && c !== null
        ? hooks.afterTool({
          callId: c.callId,
          name: c.name,
          input: c.input,
          output: c.output ?? "",
          isError: c.isError ?? false
        })
        : Effect.succeedNone
    case "beforeStop":
      return hooks.beforeStop !== undefined ? hooks.beforeStop() : Effect.succeedNone
  }
  return request.hook satisfies never
}

/**
 * Register to answer hook calls (again after each reconnect, keeping
 * `clientId`), and answer each by running the hook here. Returns once the
 * host has the registration.
 */
const answerHooks = (channel: HookChannel, hooks: Hooks, timeout: Duration.Duration) =>
  Effect.gen(function*() {
    const names = hookNames(hooks)
    if (names.length === 0) return
    const clientId = SecureRandom.uuidV4Unsafe()
    const timeoutMs = Duration.toMillis(timeout)
    /** Results by hook id: a request delivered again after a reconnect doesn't run twice. */
    const runs = new Map<string, Deferred.Deferred<HookAnswer>>()
    const answer = (request: HookRequest) =>
      Effect.gen(function*() {
        let result = runs.get(request.hookId)
        if (result === undefined) {
          result = Deferred.makeUnsafe<HookAnswer>()
          runs.set(request.hookId, result)
          if (runs.size > 1_000) runs.delete(runs.keys().next().value!)
          // As locally: a failure, defect or timeout adds nothing, and refuses nothing. The host's timer
          // decides (and logs) a timeout; this one, a second later, only stops a hook
          // that is still running. With the same deadline, a busy host could take
          // this "nothing" as the answer and never log the timeout.
          yield* Effect.suspend(() => runHook(hooks, request)).pipe(
            Effect.timeoutOption(Duration.sum(timeout, Duration.seconds(1))),
            Effect.map((ran) => (Option.isSome(ran) ? answerOf(ran.value) : nothing)),
            Effect.catchCause(() => Effect.succeed(nothing)),
            Effect.flatMap((hookAnswer) => Deferred.succeed(result!, hookAnswer)),
            Effect.forkIn(channel.scope)
          )
        }
        const hookAnswer = yield* Deferred.await(result)
        yield* channel.respond(request.hookId, hookAnswer, request.deliveryId)
      })
    const registered = Deferred.makeUnsafe<void, AgentError>()
    yield* channel.requests({ clientId, hooks: names, timeoutMs }).pipe(
      Stream.runForEach((item) =>
        item._tag === "Registered"
          ? Deferred.succeed(registered, undefined).pipe(Effect.asVoid)
          : answer(item).pipe(Effect.forkIn(channel.scope), Effect.asVoid)
      ),
      Effect.onExit((exit) =>
        Deferred.done(
          registered,
          Exit.isSuccess(exit) ? Exit.void : Exit.fail(channel.agentError("could not register to answer hooks"))
        )
      ),
      Effect.ignore,
      Effect.forkIn(channel.scope)
    )
    yield* Deferred.await(registered).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(10),
        orElse: () => Effect.fail(channel.agentError("the host did not take the hook registration"))
      })
    )
  })

/**
 * Live manifests in `dir`; stale ones (dead pid) are removed with their sockets.
 *
 * @internal
 */
export const listHosts = (dir: string): Effect.Effect<Array<Manifest>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): Array<string> => []))
    const live: Array<Manifest> = []
    for (const name of names) {
      if (!Str.endsWith(".json")(name)) continue
      const manifest = yield* readManifest(paths.join(dir, name))
      if (manifest === undefined) continue
      if (isLive(manifest)) live.push(manifest)
      else if (sessionIdProblem(manifest.sessionId) === null) yield* removeHostFiles(dir, manifest.sessionId)
    }
    return live
  })

/** Whether `pid` exits within `timeout`. */
const waitForExit = (pid: number, timeout: Duration.Input): Effect.Effect<boolean> =>
  Effect.sync(() => !isAlive(pid)).pipe(
    Effect.repeat({ schedule: Schedule.spaced("25 millis"), until: (gone) => gone }),
    Effect.timeoutOption(timeout),
    Effect.map((exited) => exited._tag === "Some" || !isAlive(pid))
  )

const { isAlive, signal } = ProcessTree

const notFound = (sessionId: SessionId, why: string) =>
  SessionNotFound.make({ message: `no live host for session ${sessionId}: ${why}`, sessionId })

/** One request id per call, repeated by its retries, so the host acts on it once. */
const once = <A, E>(make: (requestId: string) => Effect.Effect<A, E>) =>
  Effect.suspend(() => make(SecureRandom.uuidV4Unsafe()))

/**
 * `Agent` and `SessionHosts`, running each session in its own host process.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (
  options: Options
): Layer.Layer<
  Agent | SessionHosts,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
  Layer.effectContext(
    Effect.gen(function*() {
      const provider = options.provider
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      /** Run with the layer's file services, so sessions and streams need none of their own. */
      const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>): Effect.Effect<A, E> =>
        effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, paths))
      const dir = paths.resolve(options.dir ?? (yield* defaultDir))
      const onScopeClose = options.onScopeClose ?? "stop"
      const retainEvents = Duration.fromInputUnsafe(options.retainEvents ?? hostDefaults.retainEvents)
      const prune = withFiles(pruneEvents(dir, retainEvents))
      const manifestOf = (sessionId: string) => withFiles(readManifest(manifestPath(dir, sessionId)))
      const removeFiles = (sessionId: string) => withFiles(removeHostFiles(dir, sessionId))
      const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
      const stderrLog = paths.join(dir, "hosts.stderr.log")
      const readyTimeout = options.readyTimeout ?? Duration.seconds(60)
      const hostCommand = options.host
      const built = yield* Layer.build(providerLayer(options))
      const local = Context.get(built, Agent)
      const launcher = yield* Effect.serviceOption(Launcher.Launcher)
      const prepareWithLayer = Launcher.prepareWithFallback(launcher)

      const agentError = (message: string, cause?: unknown) =>
        AgentError.make({ message, provider, ...(cause !== undefined && { cause }) })
      const fromClient = (e: RpcClientError.RpcClientError) => agentError(`host connection: ${e.message}`, e)
      /** Calls on a session that has ended. */
      const endedError = (end: { readonly error: AgentError | null }) =>
        SessionClosed.make({
          message: end.error !== null ? `session is gone: ${end.error.message}` : "session has ended",
          provider
        })
      const detachedError = () => SessionClosed.make({ message: "detached from the session", provider })
      const lostError = (message: string) => ConnectionLost.make({ message, provider })
      const toEvents = (
        stream: Stream.Stream<SeqEvent, EventsTrimmed | SessionError>
      ): Stream.Stream<AgentEvent, SessionError> =>
        stream.pipe(
          Stream.map((entry) => entry.event),
          Stream.mapError((e) => (e._tag === "EventsTrimmed" ? agentError(e.message, e) : e))
        )

      const prepareWrap = (cwd: string) => prepareWithLayer({ provider, cwd })

      // ---- starting a host ----

      const spawnHost = (command: Launcher.Command, spec: string) =>
        Effect.callback<
          { readonly sessionId: SessionId; readonly socket: string; readonly pid: number },
          SessionNotFound | AgentError
        >(
          (resume) => {
            // Output from before the host opens its own log (e.g. a crash at startup).
            let stderr: number
            try {
              stderr = openSync(stderrLog, "a", 0o600)
            } catch (e) {
              return resume(Effect.fail(agentError(`cannot use host directory ${dir}: ${String(e)}`, e)))
            }
            const child = spawn(command.command, [...command.args], {
              detached: true,
              stdio: ["pipe", "pipe", stderr],
              cwd: dir,
              env: process.env
            })
            closeSync(stderr)
            let done = false
            let buffer = ""
            const finish = (
              exit: Exit.Exit<{ sessionId: SessionId; socket: string; pid: number }, SessionNotFound | AgentError>
            ) => {
              if (done) return
              done = true
              child.removeAllListeners("exit")
              child.stdout?.removeAllListeners("data")
              // Let go of the pipes so the host fully outlives us.
              child.stdout?.destroy()
              child.stdin?.destroy()
              child.unref()
              resume(exit)
            }
            const kill = () => {
              if (child.pid !== undefined) signal(-child.pid, "SIGTERM")
            }
            child.on(
              "error",
              (e) => agentError(`cannot start host ${command.command}: ${e.message}`, e).pipe(Exit.fail, finish)
            )
            child.on("exit", (code, sig) =>
              agentError(`host exited (${sig ?? `code ${code}`}) before it was ready; see ${stderrLog}`).pipe(
                Exit.fail,
                finish
              ))
            child.stdin?.on("error", () => {})
            child.stdout?.on("error", () => {})
            child.stdout?.on("data", (chunk: Buffer) => {
              buffer += chunk.toString("utf8")
              const newline = Str.indexOf("\n")(buffer)
              if (Option.isNone(newline)) {
                return
              }
              const decoded = Schema.decodeExit(Schema.fromJsonString(ReadyLine))(Str.slice(0, newline.value)(buffer))
              if (Exit.isFailure(decoded)) {
                kill()
                return agentError(`host sent a bad readiness line: ${Str.slice(0, newline.value)(buffer)}`).pipe(
                  Exit.fail,
                  finish
                )
              }
              const line = decoded.value
              if (line._tag === "Failed") {
                const error = line.error._tag === "AgentError" && line.error.provider === "host"
                  ? agentError(line.error.message)
                  : line.error
                return error.pipe(Exit.fail, finish)
              }
              finish(Exit.succeed({ sessionId: line.sessionId, socket: line.socket, pid: line.pid }))
            })
            child.stdin?.end(spec)
            // Interrupted, or out of time (below): stop the host and let go of it.
            return Effect.sync(() => {
              if (done) {
                return
              }
              kill()
              agentError("interrupted while starting the host").pipe(Exit.fail, finish)
            })
          }
        )

      const startHost = (command: Launcher.Command, spec: string) =>
        withFiles(ensureDir(dir)).pipe(
          Effect.mapError((e) => agentError(`cannot use host directory ${dir}: ${e.message}`, e)),
          Effect.andThen(spawnHost(command, spec)),
          Effect.timeoutOrElse({
            duration: readyTimeout,
            orElse: () =>
              Effect.fail(
                agentError(
                  `host did not become ready within ${Duration.format(Duration.fromInputUnsafe(readyTimeout))}`
                )
              )
          })
        )

      // ---- connecting ----

      /** One socket connection and its RPC client, checked with an `Info` round trip. */
      const dial = (socket: string, onDisconnect: Effect.Effect<void>) =>
        Effect.gen(function*() {
          const scope = yield* Scope.make()
          const protocol = RpcClient.layerProtocolSocket({ retryPolicy: Schedule.recurs(0) }).pipe(
            Layer.provide(Layer.effect(Socket.Socket, NodeSocket.makeNet({ path: socket }))),
            Layer.provide(RpcSerialization.layerNdjson),
            Layer.provide(Layer.succeed(RpcClient.ConnectionHooks, { onConnect: Effect.void, onDisconnect }))
          )
          return yield* Effect.gen(function*() {
            const context = yield* Layer.buildWithScope(protocol, scope)
            const client = yield* RpcClient.make(HostRpcs, { disableTracing: true }).pipe(
              Effect.provideContext(context),
              Scope.provide(scope)
            )
            const info = yield* client.Info().pipe(
              Effect.mapError((e) => (isClientError(e) ? fromClient(e) : e)),
              Effect.timeoutOrElse({
                duration: Duration.seconds(10),
                orElse: () => Effect.fail(agentError("host did not answer"))
              })
            )
            return { client, scope, info }
          }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))
        })

      const connect = (
        target: { readonly sessionId: SessionId; readonly socket: string; readonly pid: number },
        onClose: "stop" | "detach",
        /** Answer the session's hook calls with these. */
        answering?: { readonly hooks: Hooks; readonly timeout: Duration.Input },
        /** Called once the initial socket + `Info` round trip succeeds. */
        onConnected?: () => void
      ) =>
        Effect.gen(function*() {
          const sessionScope = yield* Effect.scope
          type Conn = Effect.Success<ReturnType<typeof dial>>
          type Client = Conn["client"]

          type State =
            | { readonly _tag: "Connected"; readonly conn: Conn }
            | { readonly _tag: "Reconnecting"; readonly next: Deferred.Deferred<Conn, Unreachable> }
            | { readonly _tag: "Failed"; readonly error: Unreachable }

          let detached = false
          let reconnectFiber: Fiber.Fiber<void> | null = null
          /**
           * How the session ended, as far as this client has seen (a subscription
           * ran to its end or failed with the session's error, `Info` said so, or
           * `end`/`stop` returned). A drop after that is the host exiting, not a
           * lost connection. `error` null: cleanly, or not known to have failed.
           */
          let ended: { readonly error: AgentError | null } | null = null
          const noteEnded = (error: AgentError | null) => {
            if (ended === null || (ended.error === null && error !== null)) ended = { error }
          }
          const markEnded = (error: AgentError | null = null) => Effect.sync(() => noteEnded(error))
          /** Connections given up on, closed once the next one is up (or when the session's scope closes). */
          const retired = new Set<Conn>()
          /** Completed by `detach`: calls and streams still running fail with `SessionClosed` rather than being interrupted. */
          const detachedSignal = Deferred.makeUnsafe<void>()
          const whenDetached = detachedSignal.pipe(Deferred.await, Effect.andThen(Effect.fail(detachedError())))

          const hostGone: Effect.Effect<string | null> = Effect.map(manifestOf(target.sessionId), (manifest) => {
            if (manifest === undefined) return `host ${target.pid} is gone (its manifest was removed)`
            if (manifest.pid !== target.pid || !isAlive(target.pid)) return `host ${target.pid} is gone`
            return null
          })

          /** Dial the host; when this connection drops later, `lost` hears of it at once. */
          const dialTracked = Effect.suspend(() => {
            const holder: { conn?: Conn } = {}
            const onDisconnect = Effect.suspend(
              () => (holder.conn !== undefined ? lost(holder.conn, "disconnected") : Effect.void)
            )
            return dial(target.socket, onDisconnect).pipe(
              Effect.tap((conn) =>
                Effect.sync(() => {
                  holder.conn = conn
                })
              )
            )
          })

          const first = yield* dialTracked
          onConnected?.()
          let state: State = { _tag: "Connected", conn: first }
          if (first.info.ended) noteEnded(null)

          const closeRetired = Effect.suspend(() => {
            const conns = [...retired]
            retired.clear()
            return Effect.forEach(conns, (c) => Scope.close(c.scope, Exit.void), { concurrency: 1, discard: true })
          })

          /** Re-dial on the schedule; fail at once if the host is clearly gone. */
          const reconnect = (
            next: Deferred.Deferred<Conn, Unreachable>,
            schedule: Schedule.Schedule<unknown, AgentError>
          ) =>
            Effect.gen(function*() {
              const attempt = Effect.flatMap(
                hostGone,
                (gone) => (gone !== null ? Effect.fail(agentError(gone)) : dialTracked)
              )
              const exit = yield* attempt.pipe(
                Effect.retry({
                  schedule,
                  while: () => (detached ? Effect.succeed(false) : Effect.map(hostGone, (gone) => gone === null))
                }),
                Effect.exit
              )
              if (Exit.isSuccess(exit)) {
                const conn = exit.value
                if (detached) {
                  yield* Scope.close(conn.scope, Exit.void)
                  return yield* Deferred.fail(next, detachedError())
                }
                state = { _tag: "Connected", conn }
                if (conn.info.ended) noteEnded(null)
                yield* closeRetired
                return yield* Deferred.succeed(next, conn)
              }
              const last = Cause.findErrorOption(exit.cause)
              const gone = yield* hostGone
              const error = detached
                ? detachedError()
                : gone !== null
                ? lostError(`lost the connection to the host: ${gone}`)
                : lostError(
                  `lost the connection to host ${target.pid} and could not reconnect${
                    Option.isSome(last) ? `: ${last.value.message}` : ""
                  }`
                )
              state = { _tag: "Failed", error }
              yield* Deferred.fail(next, error)
              return undefined
            })

          /** `conn` dropped (or was found dead): start reconnecting, unless that's already happening. */
          const lost = (conn: Conn, why: string): Effect.Effect<void> =>
            Effect.suspend(() => {
              if (detached || state._tag !== "Connected" || state.conn !== conn) return Effect.void
              retired.add(conn)
              if (ended !== null) {
                state = { _tag: "Failed", error: endedError(ended) }
                return Effect.void
              }
              if (options.reconnect === false) {
                state = { _tag: "Failed", error: lostError(`host connection: ${why}`) }
                return Effect.void
              }
              const next = Deferred.makeUnsafe<Conn, Unreachable>()
              state = { _tag: "Reconnecting", next }
              return reconnect(next, options.reconnect ?? defaultReconnect).pipe(
                Effect.asVoid,
                Effect.ensuring(Effect.sync(() => {
                  reconnectFiber = null
                })),
                Effect.forkIn(sessionScope),
                Effect.tap((fiber) =>
                  Effect.sync(() => {
                    reconnectFiber = fiber
                  })
                ),
                Effect.asVoid
              )
            })

          const current: Effect.Effect<Conn, Unreachable> = Effect.suspend(() => {
            if (detached) return Effect.fail(detachedError())
            switch (state._tag) {
              case "Connected":
                return Effect.succeed(state.conn)
              case "Reconnecting":
                return Deferred.await(state.next)
              case "Failed":
                return Effect.fail(state.error)
            }
            return state satisfies never
          })

          /**
           * The connection failed under this call: an RPC client error, a socket write that died (the client
           * writes a request or ack with `orDie`, so a write to a connection that just closed is a defect), or
           * interrupted because `conn` was retired.
           */
          const droppedUnder = (conn: Conn, cause: Cause.Cause<unknown>): string | null => {
            const error = Cause.findErrorOption(cause)
            if (Option.isSome(error) && isClientError(error.value)) return error.value.message
            const defect = Cause.findDefect(cause)
            if (Result.isSuccess(defect) && Socket.isSocketError(defect.success)) return defect.success.message
            if (
              Cause.hasInterruptsOnly(cause) && (retired.has(conn) || state._tag !== "Connected" || state.conn !== conn)
            ) {
              return "connection closed"
            }
            return null
          }

          /** Run a call on the current connection; after a drop, again on the next one. */
          const call = <A, E>(
            make: (client: Client) => Effect.Effect<A, E>
          ): Effect.Effect<A, Exclude<E, RpcClientError.RpcClientError> | Unreachable> =>
            Effect.gen(function*() {
              while (true) {
                const conn = yield* current
                const exit = yield* Effect.exit(make(conn.client))
                if (Exit.isSuccess(exit)) return exit.value
                const why = droppedUnder(conn, exit.cause)
                if (why === null) return yield* exit.cause.pipe(notDropped, Effect.failCause)
                yield* lost(conn, why)
              }
            }).pipe(Effect.raceFirst(whenDetached))

          const info = call((c) => c.Info()).pipe(Effect.tap((i) => (i.ended ? markEnded() : Effect.void)))

          const detach = Effect.suspend(() => {
            if (detached) return Effect.void
            detached = true
            const reconnecting = reconnectFiber
            reconnectFiber = null
            const conns = [...retired, ...(state._tag === "Connected" ? [state.conn] : [])]
            retired.clear()
            return Deferred.succeed(detachedSignal, undefined).pipe(
              Effect.andThen(
                reconnecting !== null ? Fiber.interrupt(reconnecting).pipe(Effect.forkDetach) : Effect.void
              ),
              // Let racing calls and streams settle before their connection goes.
              Effect.andThen(Effect.yieldNow),
              Effect.andThen(
                Effect.forEach(conns, (c) => Scope.close(c.scope, Exit.void), { concurrency: 1, discard: true })
              )
            )
          })

          const stop = Effect.gen(function*() {
            const stopped = yield* call((c) => c.Stop()).pipe(
              Effect.tap(markEnded()),
              Effect.timeoutOption(Duration.seconds(30)),
              Effect.exit
            )
            yield* detach
            if (yield* waitForExit(target.pid, Duration.seconds(10))) return undefined
            // The host didn't stop on request (unreachable, or stuck): ask its signal handler.
            signal(target.pid, "SIGTERM")
            if (yield* waitForExit(target.pid, Duration.seconds(15))) return undefined
            return yield* Exit.isFailure(stopped)
              ? Effect.failCause(stopped.cause)
              : Effect.fail(agentError(`host ${target.pid} did not exit after Stop`))
          })

          /** A streaming call that survives drops: after one, `make` runs again on the next connection. */
          const follow = <A, E>(
            make: (client: Client) => Stream.Stream<A, E>
          ): Stream.Stream<A, Exclude<E, RpcClientError.RpcClientError> | Unreachable> =>
            Stream.suspend(() => {
              if (detached) return Stream.fail(detachedError())
              const attempt = (): Stream.Stream<A, Exclude<E, RpcClientError.RpcClientError> | Unreachable> =>
                current.pipe(
                  Effect.map((conn) =>
                    make(conn.client).pipe(
                      Stream.catchCause((cause) => {
                        const why = droppedUnder(conn, cause)
                        if (why === null) return cause.pipe(notDropped, Stream.failCause)
                        return lost(conn, why).pipe(Effect.as(Stream.suspend(attempt)), Stream.unwrap)
                      })
                    )
                  ),
                  Stream.unwrap
                )
              return attempt()
            }).pipe(Stream.interruptWhen(whenDetached))

          /** `Subscribe`, resumed after a drop from the seq after the last one delivered. */
          const subscribeFrom = (
            fromSeq: number,
            live = false
          ): Stream.Stream<SeqEvent, EventsTrimmed | SessionError> =>
            Stream.suspend(() => {
              let next = Math.max(0, Math.floor(fromSeq))
              let delivered = false
              return follow((client) =>
                client.Subscribe({ fromSeq: next, live: live && !delivered }).pipe(
                  Stream.tap((entry) =>
                    Effect.sync(() => {
                      delivered = true
                      if (entry.seq >= next) next = entry.seq + 1
                    })
                  ),
                  // The host ends the stream when the session ends (not when a consumer stops early).
                  Stream.concat(markEnded().pipe(Effect.as(Stream.empty), Stream.unwrap))
                )
              ).pipe(
                // The session's own ending error.
                Stream.tapError((e) =>
                  e._tag === "AgentError" ? markEnded(e) : e._tag === "SessionClosed" ? markEnded() : Effect.void
                )
              )
            })

          // Pin "now" to the host's last sequence number, so events after this returns are kept.
          const subscribe = info.pipe(
            Effect.match({
              onFailure: (e) => Stream.fail(e),
              // Like a local session: subscribing after the end gets only the ending.
              onSuccess: (i) => toEvents(subscribeFrom(i.lastSeq + 1, !i.ended))
            })
          )

          const session: DetachedSession = {
            sessionId: first.info.sessionId,
            provider: first.info.provider,
            transcriptPath: Option.fromNullishOr(first.info.location),
            pid: info.pipe(Effect.map((i) => Option.fromNullishOr(i.pid)), Effect.orElseSucceed(Option.none)),
            hostPid: target.pid,
            socket: target.socket,
            subscribe,
            events: Stream.unwrap(subscribe),
            send: (input) => once((requestId) => call((c) => c.Send({ input, requestId }))),
            turn: (input) => once((requestId) => call((c) => c.Turn({ input, requestId }))),
            steer: (input) => once((requestId) => call((c) => c.Steer({ input, requestId }))),
            interrupt: once((requestId) => call((c) => c.Interrupt({ requestId }))),
            // Once the host is gone, ending reports how the session ended, as it would have.
            end: Effect.suspend(() =>
              state._tag === "Failed" && ended !== null
                ? ended.error !== null
                  ? Effect.fail(ended.error)
                  : Effect.void
                : call((c) => c.End()).pipe(
                  Effect.tap(markEnded()),
                  Effect.tapError((e) => (e._tag === "AgentError" ? markEnded(e) : Effect.void))
                )
            ),
            eventsFrom: (fromSeq) => subscribeFrom(fromSeq),
            lastSeq: Effect.map(info, (i) => i.lastSeq),
            info,
            awaitTurn: (turnId) => call((c) => c.AwaitTurn({ turnId })),
            awaitMessage: (messageId) => call((c) => c.AwaitMessage({ messageId })),
            detach,
            stop
          }

          if (answering !== undefined) {
            yield* answerHooks(
              {
                requests: (registration) => follow((client) => client.HookRequests(registration)),
                respond: (hookId, answer, deliveryId) =>
                  call((c) => c.HookResponse({ hookId, ...answer, ...(deliveryId !== undefined && { deliveryId }) }))
                    .pipe(Effect.ignore),
                scope: sessionScope,
                agentError
              },
              answering.hooks,
              Duration.fromInputUnsafe(answering.timeout)
            ).pipe(Effect.tapError(() => detach))
          }
          // Registered after `answerHooks` succeeds so a failed hook registration detaches cleanly
          // instead of stopping a live host when `onClose === "stop"`.
          yield* Effect.addFinalizer(() => (onClose === "stop" && !detached ? Effect.ignore(stop) : detach))
          return session
        })

      // ---- services ----

      const hookTimeout = options.hookTimeout ?? Duration.seconds(5)
      /** Hooks are only forwarded where the provider runs them (`capabilities.hooks`, or `beforeTool` when `capabilities.refuseTool`). */
      const refuseHooks = (hooks: Hooks | undefined) =>
        Effect.gen(function*() {
          const names = hookNames(hooks)
          if (names.length === 0) return undefined
          const caps = yield* local.capabilities
          if (hooksSupported(caps, names)) return undefined
          if (caps.refuseTool) {
            const unsupported = Arr.filter(names, (n) => n !== "beforeTool")
            return yield* agentError(
              `${provider} only supports hooks.beforeTool for tool refusal (${
                Arr.join(unsupported, ", ")
              } not supported; capabilities.hooks is false)`
            )
          }
          return yield* agentError(
            `${provider} does not support SessionOptions.hooks (${Arr.join(names, ", ")}): capabilities.hooks is false`
          )
        })

      /** Reject hooks the running host did not register. */
      const refuseIfNoHooks = (socket: string, names: ReadonlyArray<HookName>) =>
        dial(socket, Effect.void).pipe(
          Effect.flatMap((conn) => Effect.as(Scope.close(conn.scope, Exit.void), conn.info.capabilities)),
          Effect.flatMap((caps) => {
            if (hooksSupported(caps, names)) return Effect.void
            const reason = caps.refuseTool
              ? `this session only supports hooks.beforeTool for tool refusal (${
                Arr.join(Arr.filter(names, (n) => n !== "beforeTool"), ", ")
              } not supported)`
              : "this session runs no hooks: a policy stopped them when it opened (see the host's log), or its host is from an older release"
            return Effect.fail(agentError(reason, HooksNotRun.make({ message: reason })))
          })
        )

      const open = (
        run: SessionOptions,
        session: { readonly hookTimeout?: Duration.Input } = {}
      ): Effect.Effect<DetachedSession, SessionNotFound | AgentError, Scope.Scope> =>
        // What a failed open acquired (Launcher scope, socket connection) goes with it immediately.
        Effect.scope.pipe(
          Effect.flatMap(Scope.fork),
          Effect.flatMap((scope) =>
            Effect.gen(function*() {
              yield* Effect.annotateCurrentSpan({ provider, resume: run.resume !== undefined })
              if (run.resume !== undefined) {
                const problem = sessionIdProblem(run.resume)
                if (problem !== null) return yield* agentError(`invalid sessionId: ${problem}`)
              }
              const invalid = optionsProblem(run) ??
                (provider !== "claude"
                  ? exactToolNamesProblem(
                    run.disable?.tools,
                    "disable.tools",
                    provider,
                    "use hooks.beforeTool with refuseTool() for argument-level rules"
                  )
                  : null)
              if (invalid !== null) return yield* agentError(invalid)
              yield* refuseHooks(run.hooks)
              // A fork leaves the session it copies alone, so that one may be running.
              if (run.resume !== undefined && run.fork !== true) {
                const existing = yield* manifestOf(run.resume)
                if (existing !== undefined && isLive(existing)) {
                  return yield* agentError(
                    `session ${run.resume} is already running in host ${existing.pid}; attach to it instead`
                  )
                }
              }
              const spec: HostSpec = {
                provider,
                ...(hookNames(run.hooks).length > 0 && { hooks: true }),
                ...(options.claude !== undefined && { claude: options.claude }),
                ...(options.codex !== undefined && { codex: options.codex }),
                ...(options.antigravity !== undefined && { antigravity: options.antigravity }),
                ...(options.replay !== undefined && { replay: options.replay }),
                ...(options.replayKnownSessions !== undefined && { replayKnownSessions: options.replayKnownSessions }),
                ...(options.replayHookLog !== undefined && { replayHookLog: options.replayHookLog }),
                run: toSessionSettings(run),
                // Read here, where the caller can provide it; the host only does the math.
                ...(provider === "codex" && { codexPricing: yield* CodexPricing }),
                ...(provider === "antigravity" && { antigravityPricing: yield* AntigravityPricing }),
                dir,
                ...(options.maxEvents !== undefined && { maxEvents: options.maxEvents }),
                ...(options.orphanTimeout !== undefined &&
                  { orphanTimeout: Duration.toMillis(Duration.fromInputUnsafe(options.orphanTimeout)) }),
                ...(options.linger !== undefined &&
                  { linger: Duration.toMillis(Duration.fromInputUnsafe(options.linger)) }),
                ...(options.persistEvents !== undefined && { persistEvents: options.persistEvents }),
                retainEvents: Duration.toMillis(retainEvents),
                ...(options.testDropBeforeReply !== undefined && {
                  testDropBeforeReply: [...options.testDropBeforeReply]
                }),
                ...(options.testInvokeHook === true && { testInvokeHook: true })
              }
              const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(HostSpec))(spec).pipe(
                Effect.mapError((e) => agentError(`invalid options: ${e.message}`, e))
              )
              const wrap = yield* prepareWrap(run.cwd)
              const ready = yield* startHost(wrap(hostCommand), encoded)
              return yield* Effect.gen(function*() {
                // A host from a release before 0.10.0 doesn't know `fork` and resumed the session itself.
                // It has run no turn, so the session is as it was: stop it before one does.
                if (run.fork === true && ready.sessionId === run.resume) {
                  return yield* agentError(
                    `fork: the session host resumed ${run.resume} instead of forking it; it is from a release before 0.10.0`
                  )
                }
                const answering = run.hooks !== undefined
                  ? { hooks: run.hooks, timeout: session.hookTimeout ?? hookTimeout }
                  : undefined
                const opened = yield* connect(ready, onScopeClose, answering)
                const requestedHooks = hookNames(run.hooks)
                if (run.outputSchema === undefined && requestedHooks.length === 0) return opened
                const info = yield* opened.info.pipe(
                  Effect.mapError((e) => (isAgentError(e) ? e : agentError(e.message, e)))
                )
                if (requestedHooks.length > 0 && !hooksSupported(info.capabilities, requestedHooks)) {
                  yield* opened.detach
                  return yield* agentError(
                    `hooks: the session host does not support ${
                      Arr.join(requestedHooks, ", ")
                    }; it may be from an older release`
                  )
                }
                if (run.outputSchema !== undefined && !info.capabilities.structuredOutput) {
                  yield* opened.detach
                  return yield* agentError(
                    "outputSchema: the session host does not take one; it is from a release before 0.10.0"
                  )
                }
                return opened
              }).pipe(
                Effect.onError(() => Effect.sync(() => void signal(ready.pid, "SIGTERM")))
              )
            }).pipe(
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
            )
          ),
          Effect.withSpan("DetachedAgent.open")
        )

      const attach = (
        sessionId: SessionId,
        attachOptions: AttachOptions = {}
      ): Effect.Effect<DetachedSession, SessionNotFound | AgentError, Scope.Scope> =>
        Effect.scope.pipe(
          Effect.flatMap(Scope.fork),
          Effect.flatMap((scope) =>
            Effect.gen(function*() {
              yield* Effect.annotateCurrentSpan({ provider, sessionId })
              const problem = sessionIdProblem(sessionId)
              if (problem !== null) return yield* agentError(`invalid sessionId: ${problem}`)
              yield* refuseHooks(attachOptions.hooks)
              yield* prune
              const manifest = yield* manifestOf(sessionId)
              if (manifest === undefined) return yield* notFound(sessionId, "no manifest")
              if (!isLive(manifest)) {
                yield* removeFiles(sessionId)
                return yield* notFound(sessionId, `host ${manifest.pid} is gone`)
              }
              const answering = attachOptions.hooks !== undefined
                ? { hooks: attachOptions.hooks, timeout: attachOptions.hookTimeout ?? hookTimeout }
                : undefined
              const attachHookNames = hookNames(attachOptions.hooks)
              let connected = false
              return yield* Effect.when(
                refuseIfNoHooks(manifest.socket, attachHookNames),
                Effect.sync(() => attachHookNames.length > 0)
              ).pipe(
                Effect.andThen(connect(manifest, onScopeClose, answering, () => {
                  connected = true
                })),
                Effect.catch((e): Effect.Effect<never, SessionNotFound | AgentError> => {
                  if (connected || isHooksNotRun(e.cause)) return Effect.fail(e)
                  const missing = Effect.fail(notFound(sessionId, e.message))
                  return isAlive(manifest.pid) ? missing : Effect.andThen(removeFiles(sessionId), missing)
                })
              )
            }).pipe(
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
            )
          ),
          Effect.withSpan("DetachedAgent.attach")
        )

      const fromFile = (sessionId: SessionId, fromSeq: number): Stream.Stream<SeqEvent, AgentError> =>
        EventFile.read(eventsPath(dir, sessionId), fromSeq).pipe(
          // The session's own ending error as it was; a bad file as an AgentError.
          Stream.mapError((e) => (isAgentError(e) ? e : agentError(e.message, e)))
        )

      const eventLog = (
        sessionId: SessionId,
        fromSeq = 0
      ): Stream.Stream<SeqEvent, SessionNotFound | EventsTrimmed | SessionError> =>
        Stream.unwrap(
          Effect.gen(
            function*(): Effect.fn.Return<Stream.Stream<SeqEvent, SessionNotFound | EventsTrimmed | SessionError>> {
              const problem = sessionIdProblem(sessionId)
              if (problem !== null) return Stream.fail(agentError(`invalid sessionId: ${problem}`))
              yield* prune
              const file = eventsPath(dir, sessionId)
              const manifest = yield* manifestOf(sessionId)
              if (manifest === undefined || !isLive(manifest)) {
                if (manifest !== undefined) yield* removeFiles(sessionId)
                const there = yield* exists(file)
                if (!there) return Stream.fail(notFound(sessionId, "no host and no events file"))
                return fromFile(sessionId, fromSeq)
              }
              // Follow the live host; if it goes away mid-stream, finish from its file.
              let next = Math.max(0, Math.floor(fromSeq))
              const followed = Stream.unwrap(
                connect(manifest, "detach").pipe(
                  Effect.map((session) => session.eventsFrom(next)),
                  Effect.catchTag(
                    "AgentError",
                    (e) => Effect.fail(ConnectionLost.make({ message: e.message, provider }))
                  )
                )
              ).pipe(
                Stream.tap((entry) =>
                  Effect.sync(() => {
                    if (entry.seq >= next) next = entry.seq + 1
                  })
                ),
                Stream.catchTag("ConnectionLost", (lost) =>
                  exists(file).pipe(
                    Effect.map((there): Stream.Stream<SeqEvent, AgentError | ConnectionLost> =>
                      there ? fromFile(sessionId, next) : Stream.fail(lost)
                    ),
                    Stream.unwrap
                  ))
              )
              return followed
            }
          )
        )

      const agent = Agent.of({
        provider,
        // `hooks` as the provider has them: forwarded to the client.
        capabilities: local.capabilities.pipe(Effect.map((c) => ({ ...c, reattach: true }))),
        open: (run) => open(run),
        status: local.status,
        history: local.history
      })
      const list = withFiles(listHosts(dir)).pipe(Effect.tap(prune))
      const hosts = SessionHosts.of({ open, attach, list, eventLog })
      return Context.make(Agent, agent).pipe(Context.add(SessionHosts, hosts))
    })
  )

/**
 * Session id helper for ids read from elsewhere (e.g. a database).
 *
 * @since 0.1.0
 * @category constructors
 */
export const sessionId = (id: string): SessionId => SessionId.make(id)
