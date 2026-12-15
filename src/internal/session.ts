/**
 * The provider-neutral part of a live session: the event fan-out, where
 * messages landed and how turns ended, and the watchdog. A provider folds its
 * transport's frames into events and `emit`s them; `end` settles everyone
 * still waiting.
 *
 * @internal
 */
import { Duration, Effect, Option, Schema, type Scope, type Stream, String as Str } from "effect"
import { SecureRandom } from "effect/crypto"
import type { SessionOptions } from "../Agent.ts"
import { AgentError } from "../AgentError.ts"
import type { AgentEvent } from "../AgentEvent.ts"
import { SessionClosed } from "../AgentSession.ts"
import { MessageId } from "../Message.ts"
import * as Watchdog from "../Watchdog.ts"
import * as EventHub from "./eventHub.ts"
import * as Json from "./json.ts"
import * as TurnTracker from "./turnTracker.ts"

/**
 * An `AgentError` from `provider`.
 *
 * @internal
 */
export const agentError = (provider: string) => (message: string, cause?: unknown): AgentError =>
  AgentError.make({ message, provider, ...(cause !== undefined && { cause }) })

const durationMillis = (input: Duration.Input): number | null => {
  const parsed = Duration.fromInput(input)
  if (Option.isNone(parsed)) return null
  const ms = Duration.toMillis(parsed.value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Why `open` refuses these options whatever the provider, or null.
 *
 * @internal
 */
export const optionsProblem = (
  run: {
    readonly resume?: unknown
    readonly fork?: boolean
    readonly disable?: SessionOptions["disable"]
    readonly watchdog?: SessionOptions["watchdog"]
  }
): string | null => {
  if (run.fork === true && run.resume === undefined) {
    return "fork: there is no session to fork; set resume to the session to copy"
  }
  if (run.disable?.tools !== undefined) {
    for (const name of run.disable.tools) {
      if (Str.trim(name) === "") return "disable.tools: tool name must be non-empty"
    }
  }
  if (run.watchdog !== undefined) {
    const idleMs = durationMillis(run.watchdog.idle)
    if (idleMs === null || idleMs <= 0) {
      return "watchdog.idle must be a positive finite duration"
    }
    if (run.watchdog.toolIdle !== undefined) {
      const toolIdleMs = durationMillis(run.watchdog.toolIdle)
      if (toolIdleMs === null || toolIdleMs <= 0) {
        return "watchdog.toolIdle must be a positive finite duration"
      }
    }
    if (run.watchdog.grace !== undefined) {
      const graceMs = durationMillis(run.watchdog.grace)
      if (graceMs === null || graceMs < 0) {
        return "watchdog.grace must be a non-negative finite duration"
      }
    }
  }
  return null
}

const exactToolName = /^[A-Za-z0-9_.:/-]+$/

/**
 * Why `tools` (e.g. `disable.tools`) is invalid on a provider that only matches
 * exact tool names (rejects empty/padded names, globs, and Claude-style
 * `Tool(pattern)` syntax that would otherwise silently match nothing), or null.
 *
 * @internal
 */
export const exactToolNamesProblem = (
  tools: ReadonlyArray<string> | undefined,
  field: string,
  provider: string,
  hint: string
): string | null => {
  if (tools === undefined) return null
  for (const name of tools) {
    if (Str.trim(name) === "") return `${field}: tool name must be non-empty`
    if (name !== Str.trim(name)) {
      return `${field}: ${
        Json.stringify(name)
      } has leading or trailing whitespace; ${provider} matches exact tool names`
    }
    if (!exactToolName.test(name)) {
      return `${field}: ${
        Json.stringify(name)
      } looks like a pattern rather than an exact tool name; ${provider} only matches exact tool names (${hint})`
    }
  }
  return null
}

/**
 * The `cause` of the `AgentError` from an `open` that failed, before starting
 * anything, because the provider won't run the session's hooks.
 *
 * @internal
 */
export class HooksNotRun extends Schema.TaggedError<HooksNotRun, { readonly brand: unique symbol }>()("HooksNotRun", {
  message: Schema.String
}) {}

/** @internal */
export const isHooksNotRun = Schema.is(HooksNotRun)

/**
 * A `SessionClosed` from `provider`.
 *
 * @internal
 */
export const sessionClosed = (provider: string) => (message: string): SessionClosed =>
  SessionClosed.make({ message, provider })

/**
 * A fresh client-side `MessageId`.
 *
 * @internal
 */
export const newMessageId = (): MessageId => MessageId.make(SecureRandom.uuidV4Unsafe())

/**
 * How long a request to an agent process (an RPC, a status read) may take.
 *
 * @internal
 */
export const requestTimeout = Duration.seconds(60)

/**
 * `self`, failing with an `AgentError` after `requestTimeout`.
 *
 * @internal
 */
export const timed =
  (provider: string) => <A, E, R>(what: string, self: Effect.Effect<A, E, R>): Effect.Effect<A, E | AgentError, R> =>
    self.pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(agentError(provider)(`${what}: no answer within ${Duration.format(requestTimeout)}`))
      })
    )

/**
 * Default for `SessionOptions.watchdog.grace`.
 *
 * @internal
 */
export const defaultStallGrace = Duration.seconds(10)

/** @internal */
export interface SessionRuntime {
  readonly turns: TurnTracker.TurnTracker
  /** Publish an event (fed to the watchdog and the turn tracker first). */
  readonly emit: (event: AgentEvent) => Effect.Effect<void>
  readonly emitAll: (events: Iterable<AgentEvent>) => Effect.Effect<void>
  /**
   * The session ended (null: cleanly): subscriptions end, and waiters fail
   * (with `waiters`, if given, else `error`). Only the first call counts.
   */
  readonly end: (error: AgentError | null, waiters?: AgentError | SessionClosed) => Effect.Effect<void>
  readonly ended: () => { readonly error: AgentError | null } | null
  readonly subscribe: Effect.Effect<Stream.Stream<AgentEvent, AgentError>, never, Scope.Scope>
  /** Stop stalled turns (`Watchdog.supervise`), when `SessionOptions.watchdog` asks for it. */
  readonly supervise: (
    supervisor: Omit<Watchdog.Supervisor, "grace" | "turnEnded">
  ) => Effect.Effect<void, never, Scope.Scope>
}

/** @internal */
export const make = Effect.fnUntraced(function*(options: {
  readonly provider: string
  readonly watchdog: SessionOptions["watchdog"]
  /** The provider layer's default for `watchdog.grace`. */
  readonly watchdogGrace?: Duration.Input | undefined
}) {
  const hub = yield* EventHub.make
  const turns = TurnTracker.make({ provider: options.provider })
  const watchdog = options.watchdog !== undefined ? yield* Watchdog.make(options.watchdog) : null

  const emit = (event: AgentEvent) =>
    Effect.suspend(() => {
      const published = hub.publish(event).pipe(
        // Published first, so a subscriber has the event before a waiter on it resumes.
        Effect.andThen(Effect.sync(() => turns.observe(event)))
      )
      return watchdog === null ? published : Effect.andThen(watchdog.observe(event), published)
    })

  const end = (error: AgentError | null, waiters?: AgentError | SessionClosed) =>
    Effect.suspend(() => {
      turns.end(waiters ?? error)
      return hub.end(error)
    })

  const supervise = (supervisor: Omit<Watchdog.Supervisor, "grace" | "turnEnded">) =>
    watchdog === null
      ? Effect.void
      : Watchdog.supervise(watchdog, {
        ...supervisor,
        grace: options.watchdog?.grace ?? options.watchdogGrace ?? defaultStallGrace,
        turnEnded: turns.outcome
      })

  const runtime: SessionRuntime = {
    turns,
    emit,
    emitAll: (events) => Effect.forEach(events, emit, { concurrency: 1, discard: true }),
    end,
    ended: hub.ended,
    subscribe: hub.subscribe,
    supervise
  }
  return runtime
})
