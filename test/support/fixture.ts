/**
 * Reading values a test knows only as `unknown`, and writing fixtures for
 * types wider than a test needs.
 */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null

/** The property at `path` in an untyped value, or undefined where a step is missing. */
export const at = (value: unknown, ...path: ReadonlyArray<string>): unknown => {
  let current = value
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

/** An untyped value as a record of unknowns; throws if it isn't an object. */
export const record = (value: unknown): Readonly<Record<string, unknown>> => {
  if (!isRecord(value)) throw new Error(`not an object: ${JSON.stringify(value)}`)
  return value
}

/** An untyped value as a string; throws if it isn't one. */
export const string = (value: unknown): string => {
  if (typeof value !== "string") throw new Error(`not a string: ${JSON.stringify(value)}`)
  return value
}

/**
 * Makes fixtures for a wide type `A` (an SDK frame, a protocol message) from
 * only the fields the code under test reads. The one check is that the value
 * is an object with every key in `keys` (keys of `A`): that is as much as such
 * a fixture can promise, so name the keys that tell an `A` apart.
 */
export const standIn = <A>(...keys: ReadonlyArray<keyof A & string>): ((value: unknown) => A) => {
  const is = (value: unknown): value is A => isRecord(value) && keys.every((key) => key in value)
  return (value) => {
    if (!is(value)) throw new Error(`a stand-in needs ${keys.join(", ")}: ${JSON.stringify(value)}`)
    return value
  }
}
