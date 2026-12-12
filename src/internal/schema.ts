/**
 * Schemas that let options cross a process boundary.
 *
 * @internal
 */
import { Array as Arr, Duration, Option, pipe, Record, Schema, SchemaGetter } from "effect"

/**
 * `u` as a duration, if it is a `Duration.Input`. `Duration.fromInput` is the
 * only check there is for one, and it is typed to take what it checks for.
 */
const toDuration = (u: unknown): Option.Option<Duration.Duration> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  Duration.fromInput(u as Duration.Input)

const isDurationInput = (u: unknown): u is Duration.Input => Option.isSome(toDuration(u))

/** Millis; an infinite duration as `"Infinity"` or `"-Infinity"`, which JSON (having no infinities) would otherwise turn into `null`. */
const encodeMillis = (input: Duration.Input): string | number => {
  const millis = Duration.toMillis(Duration.fromInputUnsafe(input))
  return Number.isFinite(millis) ? millis : String(millis)
}

/**
 * A `Duration.Input` (`"30 seconds"`, millis, a `Duration`, ...), encoded as
 * millis so it can cross a process boundary (an infinite one as
 * `"Infinity"` or `"-Infinity"`). Decodes millis or `Duration` text.
 *
 * @since 0.2.0
 * @category models
 */
export const DurationInput = Schema.Union([Schema.String, Schema.Finite]).pipe(
  Schema.check(Schema.makeFilter(isDurationInput)),
  Schema.decodeTo(Schema.declare(isDurationInput), {
    // Checked by the filter above, so there is always one.
    decode: SchemaGetter.transform((spec) => Option.getOrThrow(toDuration(spec))),
    encode: SchemaGetter.transform(encodeMillis)
  })
)

/**
 * Environment overrides: `undefined` removes a variable. Encoded with `null` for `undefined`.
 *
 * @since 0.2.0
 * @category models
 */
export const EnvOverrides = Schema.Record(Schema.String, Schema.NullOr(Schema.String)).pipe(
  Schema.decodeTo(Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String)), {
    decode: SchemaGetter.transform((env) =>
      pipe(
        env,
        Record.toEntries,
        Arr.map(([k, v]): [string, string | undefined] => [k, v ?? undefined]),
        Record.fromEntries
      )
    ),
    encode: SchemaGetter.transform((env) =>
      pipe(env, Record.toEntries, Arr.map(([k, v]): [string, string | null] => [k, v ?? null]), Record.fromEntries)
    )
  })
)
