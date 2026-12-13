/**
 * The host's side of hooks on detached sessions: the provider session's hook functions call
 * `call`, which forwards the call to an attached client that registered to
 * answer that hook (`HookRequests`) and waits for its `HookResponse`.
 *
 * - Who answers: of the registered clients that have that hook, the one that
 *   attached most recently (ranked by its first registration, so a client
 *   that only reconnects keeps its place).
 * - What it answers: text, nothing, or (for `beforeTool`) a refusal.
 * - No such client: the hook adds nothing, and refuses nothing, at once.
 * - Timeout: the chosen client's `timeoutMs`, from when the call was made. On
 *   timeout the hook adds nothing (and it is logged); the agent never waits
 *   longer.
 * - A client whose connection drops before answering: its calls wait, and are
 *   delivered again when it (or another answerer) registers, until their
 *   timeout.
 */
import { type Cause, Deferred, Duration, Effect, Exit, Option, Queue, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { type BeforeToolResult, refuseTool } from "../../Agent.ts"
import type { HookCall, HookName, HookRequest, HookStreamItem } from "../../host/protocol.ts"

export interface Answerer {
  readonly clientId: string
  readonly hooks: ReadonlyArray<HookName>
  readonly timeoutMs: number
}

interface Registration {
  readonly clientId: string
  readonly rank: number
  readonly hooks: ReadonlySet<HookName>
  readonly timeoutMs: number
  readonly queue: Queue.Queue<HookRequest, Cause.Done>
}

interface Pending {
  readonly hook: HookName
  readonly call: HookCall | null
  readonly result: Deferred.Deferred<BeforeToolResult>
  activeHookId: string
  lastClientId: string | null
  assigned: Registration | null
  deliveryId: string | null
}

export const make = (options: {
  /** Internal, tests only: called before each delivery; true drops it (as a lost connection would). */
  readonly dropDelivery?: () => boolean
} = {}) =>
  Effect.gen(function*() {
    const services = yield* Effect.context()
    const registrations = new Set<Registration>()
    const ranks = new Map<string, number>()
    const pending = new Map<string, Pending>()
    let closed = false

    const best = (hook: HookName): Registration | null => {
      let pick: Registration | null = null
      for (const r of registrations) if (r.hooks.has(hook) && (pick === null || r.rank > pick.rank)) pick = r
      return pick
    }

    const deliver = (p: Pending) => {
      p.assigned = null
      p.deliveryId = null
      const r = best(p.hook)
      if (r === null || options.dropDelivery?.() === true) return
      // Reassigning to a different client rotates `activeHookId` so even legacy clients
      // that don't echo `deliveryId` cannot settle a reassigned hook with a stale answer.
      // Redelivering to the same client keeps `activeHookId` so reconnect dedup still works.
      if (p.lastClientId !== null && p.lastClientId !== r.clientId) {
        pending.delete(p.activeHookId)
        p.activeHookId = SecureRandom.uuidV4Unsafe()
        pending.set(p.activeHookId, p)
      }
      const deliveryId = SecureRandom.uuidV4Unsafe()
      p.lastClientId = r.clientId
      p.assigned = r
      p.deliveryId = deliveryId
      Queue.offerUnsafe(r.queue, {
        _tag: "HookRequest",
        hookId: p.activeHookId,
        hook: p.hook,
        call: p.call,
        deliveryId
      })
    }

    /** Register `answerer`; the stream carries the calls it should run, until the session ends. */
    const register = (answerer: Answerer): Stream.Stream<HookStreamItem> =>
      Stream.unwrap(
        Effect.gen(function*() {
          if (closed) return Stream.empty
          const queue = yield* Queue.unbounded<HookRequest, Cause.Done>()
          let rank = ranks.get(answerer.clientId)
          if (rank === undefined) {
            rank = ranks.size + 1
            ranks.set(answerer.clientId, rank)
          }
          const registration: Registration = {
            clientId: answerer.clientId,
            rank,
            hooks: new Set(answerer.hooks),
            timeoutMs: answerer.timeoutMs,
            queue
          }
          registrations.add(registration)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              registrations.delete(registration)
              // Unanswered calls go to whoever answers now, or wait for a registration.
              for (const p of pending.values()) if (p.assigned === registration || p.assigned === null) deliver(p)
            })
          )
          // Calls waiting since a connection dropped.
          for (const p of pending.values()) if (p.assigned === null) deliver(p)
          return Stream.concat(Stream.succeed<HookStreamItem>({ _tag: "Registered" }), Stream.fromQueue(queue))
        })
      )

    const call = (hook: HookName, input: HookCall | null): Effect.Effect<BeforeToolResult> =>
      Effect.suspend(() => {
        const answerer = best(hook)
        if (closed || answerer === null) return Effect.succeedNone
        const hookId = SecureRandom.uuidV4Unsafe()
        const p: Pending = {
          hook,
          call: input,
          result: Deferred.makeUnsafe(),
          activeHookId: hookId,
          lastClientId: null,
          assigned: null,
          deliveryId: null
        }
        pending.set(hookId, p)
        deliver(p)
        return Deferred.await(p.result).pipe(
          Effect.timeoutOption(Duration.millis(answerer.timeoutMs)),
          Effect.flatMap((answer) =>
            Option.isSome(answer)
              ? Effect.succeed(answer.value)
              : Effect.as(
                Effect.logWarning(`hook ${hook} (${hookId}) timed out after ${answerer.timeoutMs} ms; it adds nothing`),
                Option.none<string>() as BeforeToolResult
              )
          ),
          Effect.ensuring(Effect.sync(() => pending.delete(p.activeHookId))),
          // The host's logger, even when the provider's SDK runs the hook outside the host's fibers.
          Effect.provideContext(services)
        )
      })

    /** A client's answer; unknown (late, repeated, or superseded) ids are ignored. `refuse` counts only for `beforeTool`. */
    const respond = (hookId: string, result: string | null, refuse = false, deliveryId?: string) =>
      Effect.sync(() => {
        const p = pending.get(hookId)
        if (p === undefined) return
        if (deliveryId !== undefined && p.deliveryId !== deliveryId) return
        const answer: BeforeToolResult = refuse && p.hook === "beforeTool"
          ? refuseTool(result ?? "")
          : result === null || result === ""
          ? Option.none()
          : Option.some(result)
        Deferred.doneUnsafe(p.result, Exit.succeed(answer))
      })

    /** The session ended: end every registration's stream; waiting calls add nothing. */
    const close = Effect.sync(() => {
      closed = true
      for (const r of registrations) Queue.endUnsafe(r.queue)
      for (const p of pending.values()) Deferred.doneUnsafe(p.result, Exit.succeed(Option.none<string>()))
    })

    return { register, call, respond, close, answerers: () => registrations.size }
  })

export type HookBridge = Effect.Success<ReturnType<typeof make>>
