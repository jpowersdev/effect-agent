/**
 * A turn: the agent's work on a message, from `TurnStarted` to `TurnEnded`,
 * and how it ended. `AgentSession.turn` succeeds with `TurnSucceeded` or
 * fails with a `TurnFailure`, a Schema-described tagged error. The
 * `TurnEnded` event carries the same values in `outcome`, so a runner can
 * persist and replay them.
 *
 * @since 0.3.0
 */
import { Schema } from "effect"
import { LimitWindowKind } from "./UsageLimit.ts"

/**
 * @since 0.1.0
 * @category models
 */
export const TurnId = Schema.String.pipe(Schema.brand("effect-agent/TurnId"))

/**
 * @since 0.1.0
 * @category models
 */
export type TurnId = typeof TurnId.Type

/**
 * The agent's own failure: model/API error, a failed tool loop, max turns, and so on.
 *
 * @since 0.1.0
 * @category errors
 */
export class AgentFailed extends Schema.TaggedError<AgentFailed, { readonly brand: unique symbol }>()("AgentFailed", {
  message: Schema.String,
  /** Provider's own classification (e.g. Claude `terminal_reason`, Codex `codexErrorInfo`). */
  kind: Schema.NullOr(Schema.String)
}) {}

/**
 * A subscription usage limit stopped the turn.
 *
 * @since 0.1.0
 * @category errors
 */
export class UsageLimited
  extends Schema.TaggedError<UsageLimited, { readonly brand: unique symbol }>()("UsageLimited", {
    message: Schema.String,
    window: LimitWindowKind,
    resetsAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
    /** Whether paid overage or credits could have kept it going; null when the provider doesn't say. */
    overageAvailable: Schema.NullOr(Schema.Boolean)
  })
{}

/**
 * Throttled or overloaded, and the provider gave up retrying. Retries in progress are `Retrying` events.
 *
 * @since 0.1.0
 * @category errors
 */
export class Throttled extends Schema.TaggedError<Throttled, { readonly brand: unique symbol }>()("Throttled", {
  message: Schema.String,
  retriesLeft: Schema.NullOr(Schema.Finite)
}) {}

/**
 * @since 0.1.0
 * @category errors
 */
export class AuthFailed extends Schema.TaggedError<AuthFailed, { readonly brand: unique symbol }>()("AuthFailed", {
  message: Schema.String
}) {}

/**
 * The run's spend cap was reached. `estimated` when the cost is computed from tokens (Codex).
 *
 * @since 0.1.0
 * @category errors
 */
export class SpendCapReached
  extends Schema.TaggedError<SpendCapReached, { readonly brand: unique symbol }>()("SpendCapReached", {
    message: Schema.String,
    /** Null when the provider enforced its own budget without saying what it was. */
    capUsd: Schema.NullOr(Schema.Finite),
    spentUsd: Schema.NullOr(Schema.Finite),
    estimated: Schema.Boolean
  })
{}

/**
 * @since 0.1.0
 * @category errors
 */
export class ContextExhausted
  extends Schema.TaggedError<ContextExhausted, { readonly brand: unique symbol }>()("ContextExhausted", {
    message: Schema.String
  })
{}

/**
 * The agent process died (signal, OOM killer, crash) rather than ending the turn itself.
 *
 * @since 0.1.0
 * @category errors
 */
export class ProcessKilled
  extends Schema.TaggedError<ProcessKilled, { readonly brand: unique symbol }>()("ProcessKilled", {
    message: Schema.String,
    signal: Schema.NullOr(Schema.String),
    exitCode: Schema.NullOr(Schema.Finite)
  })
{}

/**
 * No events for longer than `SessionOptions.watchdog` allows, so the turn was stopped.
 *
 * @since 0.1.0
 * @category errors
 */
export class Stalled extends Schema.TaggedError<Stalled, { readonly brand: unique symbol }>()("Stalled", {
  message: Schema.String,
  idleMs: Schema.Finite,
  /** Whether a tool call was running (so `toolIdle` applied). */
  inTool: Schema.Boolean
}) {}

/**
 * The caller interrupted the turn.
 *
 * @since 0.1.0
 * @category errors
 */
export class Interrupted extends Schema.TaggedError<Interrupted, { readonly brand: unique symbol }>()("Interrupted", {
  message: Schema.String
}) {}

/**
 * The session has `SessionOptions.outputSchema`, and the turn ended without an
 * answer that fits it: the model gave none after the provider's retries
 * (Claude), or its last message was not JSON (Codex). What the turn did
 * before that stands.
 *
 * @since 0.10.0
 * @category errors
 */
export class StructuredOutputFailed
  extends Schema.TaggedError<StructuredOutputFailed, { readonly brand: unique symbol }>()(
    "StructuredOutputFailed",
    {
      message: Schema.String
    }
  )
{}

/**
 * Every way a turn can fail: the error of `AgentSession.turn`, and the failed `TurnEnded` outcomes.
 *
 * @since 0.1.0
 * @category errors
 */
export const TurnFailure = Schema.Union([
  AgentFailed,
  UsageLimited,
  Throttled,
  AuthFailed,
  SpendCapReached,
  ContextExhausted,
  ProcessKilled,
  Stalled,
  Interrupted,
  StructuredOutputFailed
])

/**
 * @since 0.1.0
 * @category errors
 */
export type TurnFailure = typeof TurnFailure.Type

/**
 * The successful `TurnOutcome`.
 *
 * @since 0.1.0
 * @category models
 */
export const TurnSucceeded = Schema.TaggedStruct("Succeeded", {
  turnId: TurnId,
  finalText: Schema.String,
  /**
   * The turn's answer as a JSON value fitting `SessionOptions.outputSchema`.
   * Present exactly when the session has one.
   *
   * @since 0.10.0
   */
  structured: Schema.optionalKey(Schema.Json)
})

/**
 * @since 0.1.0
 * @category models
 */
export type TurnSucceeded = typeof TurnSucceeded.Type

/**
 * How a turn ended: `TurnSucceeded` or a `TurnFailure`.
 *
 * @since 0.1.0
 * @category models
 */
export const TurnOutcome = Schema.Union([TurnSucceeded, TurnFailure])

/**
 * @since 0.1.0
 * @category models
 */
export type TurnOutcome = typeof TurnOutcome.Type
