/**
 * Usage-limit windows (five-hour, weekly), as `Agent.status`, the
 * `LimitsUpdated` event and the `UsageLimited` failure report them.
 *
 * @since 0.3.0
 */
import { Array as Arr, Option, pipe, Schema, String as Str } from "effect"

/**
 * Normalized limit window kind. `other` keeps the provider's name in `label`.
 *
 * @since 0.13.0
 * @category models
 */
export const LimitWindowKind = Schema.Literals(["five_hour", "weekly", "other"])

/**
 * @since 0.13.0
 * @category models
 */
export type LimitWindowKind = typeof LimitWindowKind.Type

/**
 * Usage of one limit window.
 *
 * @since 0.1.0
 * @category models
 */
export const LimitWindowStatus = Schema.Struct({
  window: LimitWindowKind,
  /** Provider's own name for the window, e.g. `seven_day` or `primary`. */
  label: Schema.String,
  /** 0 to 100. */
  usedPercent: Schema.NullOr(Schema.Finite),
  resetsAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  /**
   * The model family this window caps, lowercase (e.g. `opus`, `fable`);
   * none for a window that applies to every model. Encoded as `null`.
   */
  model: Schema.OptionFromNullOr(Schema.String)
})

/**
 * @since 0.1.0
 * @category models
 */
export type LimitWindowStatus = typeof LimitWindowStatus.Type

/**
 * Whether a limit window applies to `model`: windows without a model apply
 * to all; a per-model window applies when the model id contains its family
 * name (e.g. `claude-fable-5-1` and `fable`).
 *
 * @example
 * ```ts
 * import { limitAppliesTo } from "@jpowersdev/effect-agent"
 * import { Option } from "effect"
 * import assert from "node:assert"
 *
 * const weeklyFable = {
 *   window: "weekly",
 *   label: "seven_day_fable",
 *   usedPercent: 100,
 *   resetsAt: null,
 *   model: Option.some("fable")
 * } as const
 *
 * assert.strictEqual(limitAppliesTo(weeklyFable, "claude-fable-5-1"), true)
 * assert.strictEqual(limitAppliesTo(weeklyFable, "claude-sonnet-5-5"), false)
 * ```
 *
 * @since 0.13.0
 * @category predicates
 */
export const limitAppliesTo = (window: LimitWindowStatus, model: string): boolean =>
  Option.match(window.model, {
    onNone: () => true,
    onSome: (family) => pipe(model, Str.toLowerCase, Str.includes(Str.toLowerCase(family)))
  })

/**
 * `status.usable`, and no exhausted per-model window caps `model`. A full
 * per-model window doesn't make the whole account unusable (other models
 * still run), but it does stop a run on that model.
 *
 * @since 0.13.0
 * @category predicates
 */
export const isUsableFor = (
  status: { readonly usable: boolean; readonly windows: ReadonlyArray<LimitWindowStatus> },
  model: string
): boolean =>
  status.usable &&
  !Arr.some(status.windows, (w) => Option.isSome(w.model) && limitAppliesTo(w, model) && (w.usedPercent ?? 0) >= 100)
