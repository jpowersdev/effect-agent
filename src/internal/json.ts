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

const isJson = Schema.is(Schema.Json)

/**
 * A value that is JSON as it stands (no `undefined`, functions, BigInts or class instances); none otherwise.
 *
 * @internal
 */
export const asJson = (
  value: unknown
): Option.Option<Schema.Json> => (isJson(value) ? Option.some(value) : Option.none())

/**
 * JSON text, parsed as a JSON value; none if it isn't JSON.
 *
 * @internal
 */
export const parseJson = (text: string): Option.Option<Schema.Json> => Option.flatMap(parse(text), asJson)

/**
 * A value as JSON text. One JSON has no text for (a cycle, a BigInt, `undefined`) becomes `String(value)`.
 *
 * @internal
 */
export const stringify = (value: unknown): string => Option.getOrElse(encode(value), () => String(value))
