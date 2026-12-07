/**
 * JSON text without `JSON.parse` and `JSON.stringify`, which throw.
 *
 * @internal
 */
import { Option, Schema } from "effect"

const UnknownJson = Schema.fromJsonString(Schema.Unknown)
const encode = Schema.encodeUnknownOption(UnknownJson)

/**
 * JSON text, parsed; none if it isn't JSON.
 *
 * @internal
 */
export const parse: (text: string) => Option.Option<unknown> = Schema.decodeUnknownOption(UnknownJson)

/**
 * A value as JSON text. One JSON has no text for (a cycle, a BigInt, `undefined`) becomes `String(value)`.
 *
 * @internal
 */
export const stringify = (value: unknown): string => Option.getOrElse(encode(value), () => String(value))
