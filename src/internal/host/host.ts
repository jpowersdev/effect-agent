/**
 * The host: runs ONE session with the real provider layers and serves it
 * over effect/rpc on a unix socket, numbering its events and appending them
 * to the session's events file (`EventFile.ts`), with the latest in a ring
 * buffer, so a client that reattaches (or reconnects) can catch up from any
 * seq. `Send` / `Steer` / `Turn` are answered once per client request id, so
 * a client may retry them after a reconnect. `SessionHost.run` wraps this
 * for a process (stdin spec, readiness line, log file, signals).
 *
 * Lifecycle: the host exits after its session ends (`End`, `Stop`, the agent
 * dying, the orphan timeout, SIGTERM), lingering briefly on `End`/`Stop`/agent
 * death so connected clients get the last events. It removes its socket and
 * manifest on the way out; the events file stays for `retainEvents`.
 *
 * @since 0.1.0
 */
// The unix-socket server Effect's Node and Bun platforms both use.
import * as NodeSocket from "@effect/platform-node-shared/NodeSocket"
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer"
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Number as Num,
  Option,
  PubSub,
  Schedule,
  Schema,
  Scope,
  Stream
} from "effect"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { SocketServer } from "effect/socket"
import { Agent, type BeforeToolResult, type Hooks, isToolRefusal, type SessionOptions } from "../../Agent.ts"
import { AgentError } from "../../AgentError.ts"
import type { AgentEvent } from "../../AgentEvent.ts"
import { type AgentSession, type SessionClosed, SessionNotFound } from "../../AgentSession.ts"
import {
  eventsPath,
  type HostSpec,
  type Manifest,
  manifestPath,
  type ReadyLine,
  sessionIdProblem,
  socketPath,
  toDuration
} from "../../host/HostSpec.ts"
import { EventsTrimmed, HostRpcs, type SeqEvent } from "../../host/protocol.ts"
import { Interrupted, type TurnFailure, type TurnOutcome, type TurnSucceeded } from "../../Turn.ts"
import { AntigravityPricing } from "../antigravity/pricingRef.ts"
import { CodexPricing } from "../codex/pricingRef.ts"
import { maxSocketPathBytes, rmSync } from "../node.ts"
import * as Session from "../session.ts"
import * as TurnTracker from "../turnTracker.ts"
import * as EventFile from "./eventFile.ts"
import {
  acquireSessionLock,
  defaults,
  isLive,
  ManifestJson,
  pruneEvents,
  readManifest,
  readManifestSync
} from "./files.ts"
import * as HookBridge from "./hookBridge.ts"
import { providerLayer } from "./providers.ts"

export { acquireSessionLock, defaults, isLive, pruneEvents, readManifest }

/** Until connections are tracked, no hook delivery is dropped. */
const keepHookDelivery = () => false

/**
 * Run `effect` once per `requestId` of an RPC: a repeated id (a client
 * retrying after a reconnect) waits for, and gets, the first run's result.
 * Ids are scoped to the RPC, so the same id sent to two RPCs runs both. The
 * effect runs in `scope`, not in the request, so a client that disconnects
 * doesn't cut it short. The last `limit` ids are remembered.
 *
 * @since 0.1.0
 * @category constructors
 */
export const makeOnce = (scope: Scope.Scope, limit: number) => {
  /** In-flight calls (never evicted until they settle). */
  const inFlight = new Map<string, Effect.Effect<unknown, unknown>>()
  /** Settled results, bounded to the last `limit` completed calls. */
  const completed = new Map<string, Effect.Effect<unknown, unknown>>()
  return <A, E>(rpc: string, requestId: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const key = `${rpc}:${requestId}`
      // Only `rpc` stores results under `key`, and it always stores an `Effect<A, E>`; the map can't say so.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const existing = (inFlight.get(key) ?? completed.get(key)) as Effect.Effect<A, E> | undefined
      if (existing !== undefined) return existing
      const result = Deferred.makeUnsafe<A, E>()
      const awaited = Deferred.await(result)
      inFlight.set(key, awaited)
      return effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            inFlight.delete(key)
            if (limit > 0) {
              completed.delete(key)
              completed.set(key, awaited)
              while (completed.size > limit) completed.delete(completed.keys().next().value!)
            }
          }).pipe(Effect.andThen(Deferred.done(result, exit)))
        ),
        Effect.forkIn(scope),
        Effect.andThen(awaited)
      )
    })
}

/**
 * How the host reports to whatever runs it (`SessionHost.run`).
 *
 * @since 0.1.0
 * @category models
 */
export interface HostIO {
  /** Report readiness (or the open failure) to whoever started the host. Called once. */
  readonly ready: (line: ReadyLine) => Effect.Effect<void>
  /** The session id is known (e.g. to name the log file). */
  readonly opened: (sessionId: string) => void
}

type Reason = "ended" | "stop" | "sigterm" | "orphan"

// ---------------------------------------------------------------------------
// Event log
// ---------------------------------------------------------------------------

const End = null

/**
 * The session's numbered events: the last `max` in memory (a ring buffer),
 * and, with `persist`, every one in the events file, written before it is
 * published. A subscription older than the ring reads the missing range from
 * the file, then continues from the ring and live events.
 *
 * @since 0.1.0
 * @category constructors
 */
export const makeLog = (
  max: number,
  provider: string,
  /** `resumed`: continue the file an earlier host of this session left, rather than starting it afresh. */
  persist: { readonly path: string; readonly resumed: boolean } | null = null
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const buffer: Array<SeqEvent | undefined> = []
    let next = 0
    let sessionStarted: SeqEvent | null = null
    let ended: { readonly error: AgentError | null } | null = null
    let lastActivity = yield* Clock.currentTimeMillis
    const pubsub = yield* PubSub.unbounded<SeqEvent | typeof End>()
    /** Where messages sent through this host landed, and how turns ended: for `AwaitTurn` / `AwaitMessage`. */
    const turns = TurnTracker.make({ provider, owner: "host" })

    // A resumed session's earlier hosts may have left events: number on from them.
    let file: EventFile.Writer | null = null
    let firstOwn = 0
    if (persist !== null) {
      file = EventFile.openWriter(persist.path, persist.resumed ? (entry) => turns.observe(entry.event) : null)
      next = file.next
      firstOwn = next
      // If a previous host crashed mid-turn, persist its interruption so this host,
      // event readers, and any subsequent resumes all see how that turn ended.
      const unfinished = turns.running()
      if (unfinished !== null) {
        const recovered: AgentEvent = {
          _tag: "TurnEnded",
          turnId: unfinished,
          outcome: Interrupted.make({ message: "the previous host ended before this turn finished" }),
          usage: null,
          cost: null,
          raw: null
        }
        const entry: SeqEvent = { seq: next++, event: recovered }
        file.append(entry)
        buffer[entry.seq % max] = entry
        turns.observe(recovered)
      }
      turns.clearRunning()
    }

    const cacheOldest = () => Math.max(firstOwn, next - max)
    const oldest = () => (file !== null ? 0 : cacheOldest())

    const fileFailed = (error: unknown) =>
      Effect.suspend(() => {
        if (file === null) return Effect.void
        const path = file.path
        try {
          file.close()
        } catch {
          // Already broken.
        }
        file = null
        // A file with a hole in it would pass for the whole log after the host exits.
        return fs.remove(path, { force: true }).pipe(
          Effect.ignore,
          Effect.andThen(Effect.logError(`cannot write ${path}; events are no longer persisted`, error))
        )
      })

    const append = (event: AgentEvent) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const entry: SeqEvent = { seq: next++, event }
        let failure: { readonly error: unknown } | null = null
        if (file !== null) {
          try {
            file.append(entry)
          } catch (error) {
            failure = { error }
          }
        }
        buffer[entry.seq % max] = entry
        lastActivity = now
        if (event._tag === "SessionStarted" && sessionStarted === null) sessionStarted = entry
        turns.observe(event)
        const publish = PubSub.publish(pubsub, entry)
        return failure !== null ? Effect.andThen(fileFailed(failure.error), publish) : publish
      })

    const end = (error: AgentError | null) =>
      Effect.suspend(() => {
        if (ended !== null) return Effect.void
        ended = { error }
        // How it ended, for readers of the file once the host is gone.
        let written: Effect.Effect<void> = Effect.void
        if (file !== null) {
          try {
            file.end(error)
          } catch (e) {
            written = fileFailed(e)
          }
        }
        turns.end(error)
        return Effect.andThen(written, PubSub.end(pubsub, End))
      })

    const tail = Stream.suspend(
      () => (ended !== null && ended.error !== null ? Stream.fail(ended.error) : Stream.empty)
    )

    const subscribe = (fromSeq: number, live: boolean): Stream.Stream<SeqEvent, EventsTrimmed | AgentError> =>
      Stream.unwrap(
        Effect.gen(
          function*(): Effect.fn.Return<Stream.Stream<SeqEvent, EventsTrimmed | AgentError>, never, Scope.Scope> {
            const from = Math.max(0, Math.floor(fromSeq))
            // Everything from here is decided synchronously, so no event can slip between the parts.
            const boundary = cacheOldest()
            const trimmed = (why: string) =>
              EventsTrimmed.make({
                message: `events before ${boundary} ${why} (asked for ${from})`,
                requested: from,
                oldest: boundary
              })
            if (from < boundary && file === null) return Stream.fail(trimmed("are no longer kept"))
            const subscription = ended === null ? yield* PubSub.subscribe(pubsub) : null
            const last = next - 1
            const snapshot: Array<SeqEvent> = []
            for (let seq = Math.max(from, boundary); seq <= last; seq++) snapshot.push(buffer[seq % max]!)
            // [from, boundary) from the file; it has every seq up to `last` already.
            const fromFile = from < boundary && file !== null
              ? EventFile.read(file.path, from, { until: boundary, startOffset: file.offsetFor(from) }).pipe(
                Stream.mapError((e) => trimmed(`could not be read from the events file: ${e.message}`))
              )
              : Stream.empty
            const prefix = live && sessionStarted !== null && sessionStarted.seq < from ? [sessionStarted] : []
            const kept = Stream.concat(Stream.fromIterable(prefix), fromFile).pipe(
              Stream.concat(Stream.fromIterable(snapshot))
            )
            if (subscription === null) return Stream.concat(kept, tail)
            const rest = Stream.fromSubscription(subscription).pipe(
              Stream.takeWhile((item): item is SeqEvent => item !== End),
              // Appended between subscribing and taking the snapshot: already in it.
              Stream.filter((entry) => entry.seq > last && entry.seq >= from)
            )
            return Stream.concat(kept, rest).pipe(Stream.concat(tail))
          }
        )
      )

    /**
     * The first event in the events file that `pick` takes: for a turn or
     * message the tracker has forgotten (it keeps the last 10 000). None
     * without a file, or if the file can't be read.
     */
    const fromFile = <A>(pick: (event: AgentEvent) => A | undefined): Effect.Effect<Option.Option<A>> =>
      Effect.suspend(() =>
        file === null
          ? Effect.succeedNone
          : EventFile.read(file.path, 0).pipe(
            Stream.map((entry) => pick(entry.event)),
            Stream.filter((found): found is A => found !== undefined),
            Stream.runHead,
            Effect.orElseSucceed(Option.none)
          )
      )

    /** A turn's ending: from memory, else (if it was forgotten) from the events file. */
    const awaitTurn = (turnId: string): Effect.Effect<TurnOutcome, AgentError | SessionClosed> =>
      Effect.suspend(() =>
        turns.isForgotten(turnId)
          ? fromFile((e) => (e._tag === "TurnEnded" && e.turnId === turnId ? e.outcome : undefined)).pipe(
            Effect.flatMap(Option.match({ onNone: () => turns.outcome(turnId), onSome: Effect.succeed }))
          )
          : turns.outcome(turnId)
      )

    /** The ending of the turn a message landed in, found by the `MessageId` that `send` returned. */
    const awaitMessage = (messageId: string): Effect.Effect<TurnOutcome, AgentError | SessionClosed> =>
      Effect.suspend(() => {
        const landing = turns.isForgotten(messageId)
          ? fromFile((e) =>
            (e._tag === "MessageLanded" || e._tag === "MessageDropped") && e.messageId === messageId ? e : undefined
          ).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => turns.landing(messageId),
                onSome: (e) =>
                  e._tag === "MessageLanded"
                    ? Effect.succeed(e.turnId)
                    : Effect.fail(
                      AgentError.make({
                        message: `message ${messageId} was ${e.reason} before it reached a turn`,
                        provider
                      })
                    )
              })
            )
          )
          : turns.landing(messageId)
        return Effect.flatMap(landing, awaitTurn)
      })

    return {
      append,
      end,
      subscribe,
      /** Stamp and close the events file (it stays, for `retainEvents`). */
      closeFile: () => {
        try {
          file?.close()
        } catch {
          // Best effort.
        }
      },
      awaitTurn,
      awaitMessage,
      lastSeq: () => next - 1,
      oldest,
      ended: () => ended,
      /** Something is running or waiting to run. */
      busy: turns.busy,
      lastActivity: () => lastActivity,
      touch: Effect.map(Clock.currentTimeMillis, (now) => {
        lastActivity = now
      }),
      sent: turns.expect
    }
  })

/**
 * @since 0.1.0
 * @category models
 */
export type EventLog = Effect.Success<ReturnType<typeof makeLog>>

const settle = (outcome: TurnOutcome): Effect.Effect<TurnSucceeded, TurnFailure> =>
  outcome._tag === "Succeeded" ? Effect.succeed(outcome) : Effect.fail(outcome)

// ---------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------

/**
 * Every hook kind, each going through `bridge` to an attached client that
 * has it. With none attached, `bridge` answers "nothing" at once, in-process.
 *
 * @since 0.1.0
 * @category constructors
 */
export const clientHooks = (bridge: HookBridge.HookBridge): Hooks => ({
  beforeTool: (call) => bridge.call("beforeTool", { ...call, input: call.input ?? {} }),
  afterTool: (call) => Effect.map(bridge.call("afterTool", { ...call, input: call.input ?? {} }), textOf),
  beforeStop: () => Effect.map(bridge.call("beforeStop", null), textOf)
})

/** A hook's text; only `beforeTool` can refuse, so the bridge never refuses the others. */
const textOf = (result: BeforeToolResult): Option.Option<string> => (isToolRefusal(result) ? Option.none() : result)

const isAgentError = Schema.is(AgentError)
const isSessionNotFound = Schema.is(SessionNotFound)

const describe = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

/**
 * Open the session, serve it, and return the process exit code once the
 * host is done. `shutdown` is completed by signal handlers.
 *
 * @since 0.1.0
 * @category running
 */
export const run = (spec: HostSpec, io: HostIO, shutdown: Deferred.Deferred<Reason>) =>
  Effect.scoped(
    Effect.gen(function*() {
      const provider = spec.provider
      const maxEvents = spec.maxEvents ?? defaults.maxEvents
      const orphanTimeout = Duration.toMillis(
        spec.orphanTimeout !== undefined ? toDuration(spec.orphanTimeout) : defaults.orphanTimeout
      )
      const linger = Duration.toMillis(spec.linger !== undefined ? toDuration(spec.linger) : defaults.linger)
      const persist = spec.persistEvents ?? true
      const fs = yield* FileSystem.FileSystem
      yield* pruneEvents(
        spec.dir,
        spec.retainEvents !== undefined ? toDuration(spec.retainEvents) : defaults.retainEvents
      )
      const agentError = Session.agentError(provider)

      const providerContext = yield* Layer.build(providerLayer(spec))
      const built = Context.get(providerContext, Agent)
      const codexPricing = spec.codexPricing
      const antigravityPricing = spec.antigravityPricing
      const providePricing = <A, E, R>(self: Effect.Effect<A, E, R>) => {
        const withCodex = codexPricing !== undefined ? Effect.provideService(self, CodexPricing, codexPricing) : self
        return antigravityPricing !== undefined
          ? Effect.provideService(withCodex, AntigravityPricing, antigravityPricing)
          : withCodex
      }
      const agent: typeof built = codexPricing === undefined && antigravityPricing === undefined
        ? built
        : { ...built, open: (runOptions) => providePricing(built.open(runOptions)) }

      // ---- hooks: forwarded to an attached client ----
      /** Bound once connections are tracked (below). */
      let dropHookDelivery = keepHookDelivery
      const hookBridge = yield* HookBridge.make({ dropDelivery: () => dropHookDelivery() })
      // Registered whether or not `open` passed hooks, so any client can supply any hook the provider supports later.
      // Providers that only support `beforeTool` refusals (`hooks: false, refuseTool: true`, e.g. Antigravity)
      // register just `beforeTool`.
      const caps = yield* agent.capabilities.pipe(
        Effect.orElseSucceed(() => ({ hooks: false, refuseTool: false }))
      )
      const hasHooks = caps.hooks
      const canRefuseTool = caps.refuseTool
      const bridgeHooks: Hooks | undefined = hasHooks
        ? clientHooks(hookBridge)
        : canRefuseTool
        ? { beforeTool: (call) => hookBridge.call("beforeTool", { ...call, input: call.input ?? {} }) }
        : undefined
      const runOptions: SessionOptions = { ...spec.run, ...(bridgeHooks !== undefined && { hooks: bridgeHooks }) }

      // ---- lock helper: exclusive per-session ownership ----
      const acquireOwnedLock = (targetId: string) =>
        Effect.gen(function*() {
          const idProblem = sessionIdProblem(targetId)
          if (idProblem !== null) return yield* agentError(`invalid sessionId: ${idProblem}`)
          const lock = yield* acquireSessionLock(spec.dir, targetId, { retries: 5 }).pipe(Effect.exit)
          if (Exit.isFailure(lock)) {
            return yield* agentError(`cannot lock session ${targetId}: ${describe(lock.cause)}`)
          }
          if (!("acquired" in lock.value)) {
            const owner = lock.value.owner
            return yield* agentError(
              owner !== null
                ? `session ${targetId} is already hosted by pid ${owner}; attach to it instead`
                : `session ${targetId} is already being hosted; attach to it instead`
            )
          }
          const { release: releaseLock, releaseSync: releaseLockSync } = lock.value
          process.once("exit", releaseLockSync)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              process.off("exit", releaseLockSync)
            }).pipe(Effect.andThen(releaseLock))
          )
          const manifestFile = manifestPath(spec.dir, targetId)
          const existing = yield* readManifest(manifestFile)
          if (existing !== undefined && existing.pid !== process.pid && isLive(existing)) {
            return yield* agentError(
              `session ${targetId} is already hosted by pid ${existing.pid}; attach to it instead`
            )
          }
          // Clear any stale dead manifest immediately under the lock before opening logs or binding the socket.
          if (existing !== undefined) yield* fs.remove(manifestFile, { force: true }).pipe(Effect.ignore)
          return { manifestFile, releaseLock, releaseLockSync }
        })

      // On resume (not fork), the sessionId is already known: claim the lock before
      // spawning the provider CLI so two concurrent resumes never race on the same transcript.
      const resumeTarget = spec.run.resume !== undefined && spec.run.fork !== true ? spec.run.resume : null
      let ownedLock: {
        readonly manifestFile: string
        readonly releaseLock: Effect.Effect<void>
        readonly releaseLockSync: () => void
      } | null = null
      if (resumeTarget !== null) {
        const preLock = yield* acquireOwnedLock(resumeTarget).pipe(Effect.exit)
        if (Exit.isFailure(preLock)) {
          const failure = Cause.findErrorOption(preLock.cause)
          const error = Option.isSome(failure) && isAgentError(failure.value)
            ? failure.value
            : agentError(`cannot lock session ${resumeTarget}: ${describe(preLock.cause)}`)
          yield* io.ready({ _tag: "Failed", error })
          return 1
        }
        ownedLock = preLock.value
      }

      // ---- open ----
      // A child of `run`'s scope: however `run` ends (even interrupted, as
      // `NodeRuntime.runMain` does on SIGTERM), the session is closed.
      const hostScope = yield* Effect.scope
      let sessionScope = yield* Scope.fork(hostScope)
      let opened = yield* agent.open(runOptions).pipe(Scope.provide(sessionScope), Effect.exit)
      // Hooks only `attach` might want aren't worth failing a session over (a managed policy can stop them on Codex). `Info` says they're missing.
      // A session whose `disable` needs them fails this second `open` too: it was promised those tools are stopped.
      let hooksRun = hasHooks
      let refuseToolRun = canRefuseTool
      if (spec.hooks !== true && Exit.isFailure(opened)) {
        const failure = Cause.findErrorOption(opened.cause)
        if (Option.isSome(failure) && isAgentError(failure.value) && Session.isHooksNotRun(failure.value.cause)) {
          yield* Effect.logWarning(`opening without hooks: ${failure.value.message}`)
          yield* Scope.close(sessionScope, Exit.void)
          sessionScope = yield* Scope.fork(hostScope)
          hooksRun = false
          refuseToolRun = false
          opened = yield* agent.open(spec.run).pipe(Scope.provide(sessionScope), Effect.exit)
        }
      }
      if (Exit.isFailure(opened)) {
        const failure = Cause.findErrorOption(opened.cause)
        const error = Option.isSome(failure) && (isSessionNotFound(failure.value) || isAgentError(failure.value))
          ? failure.value
          : agentError(`open failed: ${describe(opened.cause)}`)
        yield* Effect.logError("open failed", error)
        yield* io.ready({ _tag: "Failed", error })
        yield* Scope.close(sessionScope, Exit.void)
        return 1
      }
      const session: AgentSession = opened.value
      const sessionId = session.sessionId
      io.opened(sessionId)
      yield* Effect.logInfo(`session ${sessionId} opened (${provider}, cwd ${spec.run.cwd})`)

      // ---- files ----
      if (ownedLock === null || sessionId !== resumeTarget) {
        if (ownedLock !== null) {
          process.off("exit", ownedLock.releaseLockSync)
          yield* ownedLock.releaseLock
        }
        const postLock = yield* acquireOwnedLock(sessionId).pipe(Effect.exit)
        if (Exit.isFailure(postLock)) {
          const failure = Cause.findErrorOption(postLock.cause)
          const error = Option.isSome(failure) && isAgentError(failure.value)
            ? failure.value
            : agentError(`cannot lock session ${sessionId}: ${describe(postLock.cause)}`)
          yield* io.ready({ _tag: "Failed", error })
          yield* Scope.close(sessionScope, Exit.void)
          return 1
        }
        ownedLock = postLock.value
      }
      const socket = socketPath(spec.dir, sessionId)
      const { manifestFile, releaseLockSync } = ownedLock

      // ---- event log: subscribe before anything can be sent ----
      const madeLog = yield* makeLog(
        maxEvents,
        provider,
        persist
          ? { path: eventsPath(spec.dir, sessionId), resumed: spec.run.resume !== undefined && spec.run.fork !== true }
          : null
      ).pipe(Effect.exit)
      if (Exit.isFailure(madeLog)) {
        const error = agentError(`cannot open the events file: ${describe(madeLog.cause)}`)
        yield* io.ready({ _tag: "Failed", error })
        yield* Scope.close(sessionScope, Exit.void)
        return 1
      }
      const log = madeLog.value
      const events = yield* session.subscribe
      const consumer = yield* events.pipe(
        Stream.runForEach(log.append),
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.andThen(
            hookBridge.close,
            log.end(
              Exit.isSuccess(exit)
                ? null
                : exit.cause.pipe(
                  Cause.findErrorOption,
                  Option.match({
                    onNone: () => agentError(`event stream failed: ${describe(exit.cause)}`),
                    // A local session's stream fails only with how the session died.
                    onSome: (e) => (e._tag === "AgentError" ? e : agentError(e.message, e))
                  })
                )
            )
          )
        ),
        Effect.andThen(Effect.logInfo("session ended")),
        Effect.andThen(Deferred.succeed(shutdown, "ended")),
        Effect.forkScoped
      )

      if (Buffer.byteLength(socket) > maxSocketPathBytes) {
        const error = agentError(`socket path ${socket} is too long for a unix socket; use a shorter dir`)
        yield* io.ready({ _tag: "Failed", error })
        yield* Scope.close(sessionScope, Exit.void)
        return 1
      }
      yield* fs.remove(socket, { force: true }).pipe(Effect.ignore)
      const cleanupFiles = () => {
        // The events file stays, for `retainEvents`.
        log.closeFile()
        const current = readManifestSync(manifestFile)
        if (current === undefined || current.pid === process.pid) {
          rmSync(manifestFile, { force: true })
          rmSync(socket, { force: true })
        }
      }
      const cleanupOnExit = () => {
        cleanupFiles()
        releaseLockSync()
      }
      process.off("exit", releaseLockSync)
      process.once("exit", cleanupOnExit)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.off("exit", cleanupOnExit)
          cleanupFiles()
        })
      )

      // ---- connections ----
      const connections = new Set<(typeof NodeSocket.NetSocket)["Service"]>()
      const services = yield* Effect.context()
      const dropConnections = () => {
        Effect.runForkWith(services)(Effect.logInfo(`dropping ${connections.size} client connection(s)`))
        for (const connection of connections) connection.destroy()
      }
      // Internal, tests only: SIGUSR2 drops every client connection (the host keeps running).
      const onUsr2 = () => dropConnections()
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("SIGUSR2", onUsr2)),
        () => Effect.sync(() => process.off("SIGUSR2", onUsr2))
      )
      // Internal, tests only: drop them right before replying to the first call of each of these.
      const dropBeforeReply = new Set(spec.testDropBeforeReply ?? [])
      dropHookDelivery = () => {
        if (!dropBeforeReply.delete("HookRequest")) return false
        dropConnections()
        return true
      }
      const replyOrDrop = (rpc: string) =>
        Effect.ensuring(
          Effect.sync(() => {
            if (dropBeforeReply.delete(rpc)) dropConnections()
          })
        )

      // ---- server ----
      const sessionClosed = yield* Deferred.make<void>()
      const onceScope = yield* Effect.scope
      const once = makeOnce(onceScope, defaults.requestResults)
      /** A span per call (the RPC server's own tracing is off: clients don't send trace context). */
      const traced = (rpc: string) => Effect.withSpan(`Host.${rpc}`, { attributes: { provider, sessionId } })
      const handlers = yield* Layer.build(HostRpcs.toLayer({
        Info: () =>
          Effect.gen(function*() {
            const capabilities = yield* agent.capabilities
            const pid = yield* session.pid
            return {
              sessionId,
              provider,
              location: Option.getOrNull(session.transcriptPath),
              pid: Option.getOrNull(pid),
              hostPid: process.pid,
              capabilities: {
                ...capabilities,
                hooks: hooksRun,
                refuseTool: refuseToolRun && capabilities.refuseTool,
                reattach: true
              },
              lastSeq: log.lastSeq(),
              oldestSeq: log.oldest(),
              ended: log.ended() !== null
            }
          }).pipe(traced("Info")),
        Subscribe: ({ fromSeq, live }) => log.subscribe(fromSeq, live),
        // `once`: a client that disconnects mid-call doesn't cut a provider call in half,
        // and one that retries it after reconnecting gets the first call's result.
        Send: ({ input, requestId }) =>
          once("Send", requestId, session.send(input).pipe(Effect.tap((id) => Effect.sync(() => log.sent(id))))).pipe(
            replyOrDrop("Send"),
            traced("Send")
          ),
        Steer: ({ input, requestId }) =>
          once(
            "Steer",
            requestId,
            session.steer(input).pipe(Effect.tap((o) => Effect.sync(() => log.sent(o.messageId))))
          ).pipe(
            replyOrDrop("Steer"),
            traced("Steer")
          ),
        // Deduped like `Send`: a retry after a reconnect must not interrupt a newer turn.
        Interrupt: ({ requestId }) =>
          once("Interrupt", requestId, session.interrupt).pipe(replyOrDrop("Interrupt"), traced("Interrupt")),
        End: () => session.end.pipe(traced("End")),
        Stop: () =>
          Deferred.succeed(shutdown, "stop").pipe(Effect.andThen(Deferred.await(sessionClosed)), traced("Stop")),
        // A retried `Turn` waits on the original turn.
        Turn: ({ input, requestId }) =>
          once("Turn", requestId, session.turn(input)).pipe(replyOrDrop("Turn"), traced("Turn")),
        AwaitTurn: ({ turnId }) =>
          log.awaitTurn(turnId).pipe(Effect.flatMap(settle), replyOrDrop("AwaitTurn"), traced("AwaitTurn")),
        AwaitMessage: ({ messageId }) =>
          log.awaitMessage(messageId).pipe(Effect.flatMap(settle), replyOrDrop("AwaitMessage"), traced("AwaitMessage")),
        HookRequests: (answerer) => hookBridge.register(answerer),
        HookResponse: ({ hookId, result, refuse, deliveryId }) =>
          hookBridge.respond(hookId, result, refuse, deliveryId),
        TestInvokeHook: ({ requestId, hook, call }) =>
          spec.testInvokeHook === true
            ? once(
              "TestInvokeHook",
              requestId,
              hookBridge.call(hook, call).pipe(
                Effect.map((result) => (isToolRefusal(result)
                  ? { _tag: "ToolRefusal" as const, reason: result.reason }
                  : Option.getOrNull(result))
                )
              )
            )
            : Effect.fail(agentError("TestInvokeHook is for tests only"))
      }))

      const serverContext = yield* Layer.build(NodeSocketServer.layer({ path: socket })).pipe(Effect.exit)
      if (Exit.isFailure(serverContext)) {
        const error = agentError(`cannot listen on ${socket}: ${describe(serverContext.cause)}`)
        yield* io.ready({ _tag: "Failed", error })
        yield* Scope.close(sessionScope, Exit.void)
        return 1
      }
      // Track each connection's net.Socket, so they can be dropped.
      const server = Context.get(serverContext.value, SocketServer.SocketServer)
      const tracked = SocketServer.SocketServer.of({
        ...server,
        run: (handler) =>
          server.run((client) =>
            NodeSocket.NetSocket.pipe(
              Effect.serviceOption,
              Effect.flatMap((connection) => {
                if (Option.isNone(connection)) return handler(client)
                connections.add(connection.value)
                return handler(client).pipe(Effect.ensuring(Effect.sync(() => connections.delete(connection.value))))
              })
            )
          )
      })
      const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
        Effect.provideService(SocketServer.SocketServer, tracked),
        Effect.provideService(RpcSerialization.RpcSerialization, RpcSerialization.ndjson)
      )
      yield* RpcServer.make(HostRpcs, { concurrency: "unbounded", disableTracing: true }).pipe(
        Effect.provideService(RpcServer.Protocol, protocol),
        Effect.provideContext(handlers),
        Effect.forkScoped
      )
      const clients = Effect.map(protocol.clientIds, (ids) => ids.size)

      const manifest: Manifest = {
        sessionId,
        provider,
        socket,
        pid: process.pid,
        cwd: spec.run.cwd,
        startedAt: yield* DateTime.now
      }
      // A manifest that can't be written is a host nobody can find: fail, as the synchronous write did.
      const manifestText = yield* Schema.encodeEffect(ManifestJson)(manifest).pipe(Effect.orDie)
      yield* fs.writeFileString(`${manifestFile}.tmp`, manifestText, { mode: 0o600 }).pipe(Effect.orDie)
      yield* fs.rename(`${manifestFile}.tmp`, manifestFile).pipe(Effect.orDie)

      yield* io.ready({ _tag: "Ready", sessionId, socket, pid: process.pid })
      yield* Effect.logInfo(`serving on ${socket}`)

      // ---- orphan timeout ----
      const tick = Num.clamp(Math.floor(orphanTimeout / 4), { minimum: 10, maximum: 1000 })
      const orphaned = Effect.gen(function*() {
        if ((yield* clients) > 0 || log.busy()) {
          yield* log.touch
          return false
        }
        return (yield* Clock.currentTimeMillis) - log.lastActivity() >= orphanTimeout
      })
      yield* orphaned.pipe(
        Effect.repeat({ schedule: Schedule.spaced(Duration.millis(tick)), until: (orphan) => orphan }),
        Effect.andThen(Effect.logInfo(`orphaned: no client and idle for ${orphanTimeout} ms`)),
        Effect.andThen(Deferred.succeed(shutdown, "orphan")),
        Effect.forkScoped
      )

      // ---- shutdown ----
      let closing = false
      /** Close the session and let its last events reach the log. Runs once. */
      const closeSession = (reason: Reason) =>
        Effect.gen(function*() {
          if (closing) return
          closing = true
          yield* Effect.logInfo(`shutting down: ${reason}`)
          if (reason === "orphan") {
            yield* session.end.pipe(Effect.timeoutOption(Duration.seconds(30)), Effect.ignore)
          }
          yield* Scope.close(sessionScope, Exit.void)
          const drained = yield* Fiber.await(consumer).pipe(Effect.timeoutOption(Duration.seconds(5)))
          yield* hookBridge.close
          if (Option.isNone(drained)) yield* log.end(agentError("session closed"))
          else if (log.ended() === null) yield* log.end(null)
          yield* Deferred.succeed(sessionClosed, undefined)
        })
      // Interrupted (e.g. SIGTERM under `runMain`) rather than asked to stop: close the
      // session the same way. Added last, so it runs before the consumer is interrupted.
      yield* Effect.addFinalizer(() => closeSession("sigterm"))
      const reason = yield* Deferred.await(shutdown)
      yield* Effect.uninterruptible(closeSession(reason))

      // Linger so connected clients read the last events and replies; a
      // restarting client also gets a short window to reattach.
      if (reason === "ended" || reason === "stop") {
        // Until the clients that were connected have gone (or none came), at most `linger`.
        let hadClients = false
        yield* clients.pipe(
          Effect.repeat({
            schedule: Schedule.spaced(Duration.millis(25)),
            until: (n) => {
              if (n > 0) hadClients = true
              return n === 0 && hadClients
            }
          }),
          Effect.timeoutOption(Duration.millis(linger))
        )
      }
      cleanupFiles()
      yield* Effect.logInfo("exiting")
      return 0
    })
  )
