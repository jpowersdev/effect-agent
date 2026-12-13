/**
 * Where messages went and how turns ended, read off a session's events:
 * `MessageLanded` / `MessageDropped` settle a message, `TurnEnded` a turn.
 * Shared by the providers (for `send` / `turn` / `steer`) and the host (for
 * `AwaitTurn` / `AwaitMessage` after a reattach).
 *
 * Settled messages and turns are remembered (the last `limit` of each), so
 * asking after the fact answers at once. Asking about one that has been
 * forgotten fails rather than waiting for something that already happened:
 * a forgotten id is kept for the life of the tracker (just the id; the
 * outcome, with its final text, is what `limit` bounds).
 *
 * @internal
 */
import { Deferred, Effect, Exit } from "effect"
import { AgentError } from "../AgentError.ts"
import type { AgentEvent } from "../AgentEvent.ts"
import { SessionClosed } from "../AgentSession.ts"
import { Interrupted, type TurnId, type TurnOutcome } from "../Turn.ts"

/** @internal */
export interface TurnTracker {
  /** A message was sent: `landing` waits for it. */
  readonly expect: (messageId: string) => void
  /** A message that was never sent after all (sending it failed). Unlike a forgotten one, it was never settled. */
  readonly withdraw: (messageId: string) => void
  readonly observe: (event: AgentEvent) => void
  /** The turn a sent message landed in; fails if it was dropped or the session ended first. */
  readonly landing: (messageId: string) => Effect.Effect<TurnId, AgentError | SessionClosed>
  /** How a turn ended; fails if the session ended first. */
  readonly outcome: (turnId: string) => Effect.Effect<TurnOutcome, AgentError | SessionClosed>
  /**
   * The session ended: whoever is still waiting fails, with `error` if given
   * (else `SessionClosed`). Only the first call counts.
   */
  readonly end: (error: AgentError | SessionClosed | null) => void
  /** Whether a turn or message settled and was then dropped to stay within the limit. */
  readonly isForgotten: (id: string) => boolean
  readonly running: () => TurnId | null
  /** Nothing is running (after replaying an earlier host's events: that host is gone). */
  readonly clearRunning: () => void
  /** A turn is running, or a sent message hasn't landed yet. */
  readonly busy: () => boolean
  /** The oldest sent message that hasn't landed. */
  readonly oldestUnlanded: () => string | null
}

/** Set `key` in `map`, dropping the oldest entries past `limit` (each passed to `dropped`). */
const remember = <K, V>(map: Map<K, V>, key: K, value: V, limit: number, dropped: (key: K) => void) => {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value!
    map.delete(oldest)
    dropped(oldest)
  }
}

/** @internal */
export const make = (options: {
  readonly provider: string
  /** Named in the error for a message this tracker never saw sent, e.g. `host`. */
  readonly owner?: string
  readonly limit?: number
}): TurnTracker => {
  const { provider } = options
  const limit = options.limit ?? 10_000
  const error = (message: string) => AgentError.make({ message, provider })

  let running: TurnId | null = null
  let ended: { readonly error: AgentError | SessionClosed | null } | null = null
  /** Sent, not landed or dropped yet (in send order). */
  const unlanded = new Set<string>()
  const landedIn = new Map<string, TurnId>()
  const dropped = new Map<string, string>()
  const outcomes = new Map<string, TurnOutcome>()
  /** Settled, then dropped to stay within `limit`. Never dropped: waiting on one would never end. */
  const forgotten = new Set<string>()
  const forget = (id: string) => {
    forgotten.add(id)
  }
  interface WaiterEntry<A> {
    readonly deferred: Deferred.Deferred<A, AgentError | SessionClosed>
    waiters: number
  }
  const messageWaiters = new Map<string, WaiterEntry<TurnId>>()
  const turnWaiters = new Map<string, WaiterEntry<TurnOutcome>>()

  const awaitEntry = <A>(
    map: Map<string, WaiterEntry<A>>,
    id: string
  ): Effect.Effect<A, AgentError | SessionClosed> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        let entry = map.get(id)
        if (entry === undefined) {
          entry = { deferred: Deferred.makeUnsafe<A, AgentError | SessionClosed>(), waiters: 0 }
          map.set(id, entry)
        }
        entry.waiters++
        return restore(Deferred.await(entry.deferred)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              entry.waiters--
              if (entry.waiters === 0 && map.get(id) === entry) map.delete(id)
            })
          )
        )
      })
    )

  const droppedError = (messageId: string, reason: string) =>
    error(`message ${messageId} was ${reason} before it reached a turn`)
  const tooOld = (what: string, id: string) =>
    error(`${what} ${id} was settled too long ago to look up (the last ${limit} are kept)`)
  const closed = (message: string) => SessionClosed.make({ message, provider })
  const neverLanded = (messageId: string) => closed(`the session ended before message ${messageId} reached a turn`)
  const neverEnded = (turnId: string) => closed(`the session ended before turn ${turnId} did`)

  const settleMessage = (messageId: string, exit: Exit.Exit<TurnId, AgentError | SessionClosed>) => {
    unlanded.delete(messageId)
    const entry = messageWaiters.get(messageId)
    messageWaiters.delete(messageId)
    if (entry !== undefined) Deferred.doneUnsafe(entry.deferred, exit)
  }

  const observe = (event: AgentEvent) => {
    switch (event._tag) {
      case "TurnStarted":
        running = event.turnId
        // Claude names a turn after the message that started it.
        if (unlanded.has(event.turnId)) {
          remember(landedIn, event.turnId as string, event.turnId, limit, forget)
          settleMessage(event.turnId, Exit.succeed(event.turnId))
        }
        break
      case "MessageLanded":
        remember(landedIn, event.messageId as string, event.turnId, limit, forget)
        settleMessage(event.messageId, Exit.succeed(event.turnId))
        break
      case "MessageDropped":
        remember(dropped, event.messageId as string, event.reason, limit, forget)
        settleMessage(event.messageId, Exit.fail(droppedError(event.messageId, event.reason)))
        break
      case "TurnEnded": {
        if (running === event.turnId) running = null
        remember(outcomes, event.turnId as string, event.outcome, limit, forget)
        const entry = turnWaiters.get(event.turnId)
        turnWaiters.delete(event.turnId)
        if (entry !== undefined) Deferred.doneUnsafe(entry.deferred, Exit.succeed(event.outcome))
        break
      }
    }
  }

  const outcome = (turnId: string): Effect.Effect<TurnOutcome, AgentError | SessionClosed> =>
    Effect.suspend(() => {
      const known = outcomes.get(turnId)
      if (known !== undefined) return Effect.succeed(known)
      if (forgotten.has(turnId)) return Effect.fail(tooOld("turn", turnId))
      if (ended !== null) return Effect.fail(ended.error ?? neverEnded(turnId))
      return awaitEntry(turnWaiters, turnId)
    })

  const landing = (messageId: string): Effect.Effect<TurnId, AgentError | SessionClosed> =>
    Effect.suspend(() => {
      const turnId = landedIn.get(messageId)
      if (turnId !== undefined) return Effect.succeed(turnId)
      const reason = dropped.get(messageId)
      if (reason !== undefined) return Effect.fail(droppedError(messageId, reason))
      if (forgotten.has(messageId)) return Effect.fail(tooOld("message", messageId))
      if (ended !== null) return Effect.fail(ended.error ?? neverLanded(messageId))
      if (!unlanded.has(messageId)) {
        return Effect.fail(error(`message ${messageId} was not sent through this ${options.owner ?? "session"}`))
      }
      return awaitEntry(messageWaiters, messageId)
    })

  const end = (reason: AgentError | SessionClosed | null) => {
    if (ended !== null) return
    ended = { error: reason }
    running = null
    for (const [turnId, entry] of turnWaiters) {
      Deferred.doneUnsafe(entry.deferred, Exit.fail(reason ?? neverEnded(turnId)))
    }
    turnWaiters.clear()
    for (const [messageId, entry] of messageWaiters) {
      Deferred.doneUnsafe(entry.deferred, Exit.fail(reason ?? neverLanded(messageId)))
    }
    messageWaiters.clear()
  }

  return {
    expect: (messageId) => {
      if (landedIn.has(messageId) || dropped.has(messageId) || forgotten.has(messageId)) return
      unlanded.add(messageId)
    },
    withdraw: (messageId) => {
      unlanded.delete(messageId)
    },
    observe,
    landing,
    outcome,
    end,
    isForgotten: (id) => forgotten.has(id),
    running: () => running,
    clearRunning: () => {
      if (running !== null) {
        const unfinished = running
        running = null
        const interrupted = Interrupted.make({ message: "the previous host ended before this turn finished" })
        remember(outcomes, unfinished as string, interrupted, limit, forget)
        const entry = turnWaiters.get(unfinished)
        turnWaiters.delete(unfinished)
        if (entry !== undefined) Deferred.doneUnsafe(entry.deferred, Exit.succeed(interrupted))
      }
    },
    busy: () => running !== null || unlanded.size > 0,
    oldestUnlanded: () => unlanded.values().next().value ?? null
  }
}
