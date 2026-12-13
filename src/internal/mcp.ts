/**
 * `SessionSettings.mcp`: which MCP tool calls a session may make, decided inside
 * the session's own process.
 *
 * Globs are matched with `effect/Glob` against `server/tool`, so a `*` stays
 * within the server or the tool. Both providers name an MCP tool
 * `mcp__<server>__<tool>` with the names rewritten: Claude replaces every
 * character outside `[A-Za-z0-9_-]` by `_`, Codex every character outside
 * `[A-Za-z0-9_]` (and adds a hash to servers whose rewritten names collide).
 * A claude.ai connector's server is `claude_ai_<Name>`, as `claude_ai_Slack`
 * or `claude_ai_Google_Calendar`. The server ends at the
 * first `__`, as both providers read it. But a server may itself contain `__`,
 * so a name with another `__` after that one could belong to another server:
 * every reading counts. A call is refused if any reading matches a deny glob,
 * or if any reading matches no allow glob.
 *
 * @internal
 */
import { Array as Arr, Glob, Option, Record, String as Str } from "effect"
import type { SessionSettings } from "../Agent.ts"
import * as Json from "./json.ts"

/**
 * The compiled `SessionSettings.mcp`.
 *
 * @internal
 */
export interface Policy {
  readonly allow: ReadonlyArray<Pattern>
  readonly deny: ReadonlyArray<Pattern>
}

// The three uses of `effect/Glob`, which Effect marks experimental. Effect has
// no stable glob matcher, and writing one here would be worse than tracking
// its changes, so the rule is off for these lines only.
// oxlint-disable-next-line effecttsgo/experimental-api-usage
type Pattern = Glob.Glob
// oxlint-disable-next-line effecttsgo/experimental-api-usage
const compile = (pattern: string): Pattern => Glob.make(pattern, { dot: true })
// oxlint-disable-next-line effecttsgo/experimental-api-usage
const matches = (reading: string) => (glob: Pattern): boolean => Glob.match(glob, reading)

/**
 * Compiles `SessionSettings.mcp`. Wildcards match names that start with `.`, so a
 * deny glob can't be dodged by one.
 *
 * @internal
 */
export const policy = (mcp: NonNullable<SessionSettings["mcp"]>): Policy => ({
  allow: Arr.map(mcp.allow, compile),
  deny: Arr.map(mcp.deny ?? [], compile)
})

/**
 * Why `open` refuses `mcpServers`, or null.
 *
 * @internal
 */
export const serverNameProblem = (
  mcpServers: SessionSettings["mcpServers"],
  provider: "claude" | "codex" | "antigravity"
): string | null => {
  // The characters each provider keeps in a server name; any other becomes `_`.
  const [keeps, kept] = provider === "codex"
    ? [/^[A-Za-z0-9_]+$/, "[A-Za-z0-9_]"]
    : [/^[A-Za-z0-9_-]+$/, "[A-Za-z0-9_-]"]
  const name = Arr.findFirst(Record.keys(mcpServers ?? {}), (n) => !keeps.test(n))
  if (Option.isNone(name)) return null
  const label = provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : "Antigravity"
  return `mcpServers: ${label} would rename the server ${
    Json.stringify(name.value)
  }, so mcp globs couldn't match it; use only ${kept}`
}

/**
 * Whether a provider-native tool name is an MCP tool's.
 *
 * @internal
 */
export const isMcpTool = (name: string): boolean => Str.startsWith("mcp__")(name)

/**
 * Every `server/tool` a provider-native name can be read as, the provider's own
 * reading (the server ends at the first `__`) first; empty if it is no MCP
 * tool's, or a server or tool would have a `/` or be `.` or `..` (which a glob
 * can't match as one segment).
 *
 * @example
 * ```ts skip-type-checking
 * readings("mcp__claude_ai_Slack__slack_send_message") // ["claude_ai_Slack/slack_send_message"]
 * readings("mcp__a__b__c") // ["a/b__c", "a__b/c"]
 * ```
 *
 * @internal
 */
export const readings = (name: string): ReadonlyArray<string> => {
  if (!isMcpTool(name)) return []
  const rest = Str.slice("mcp__".length)(name)
  if (Str.includes("/")(rest)) return []
  const out: Array<string> = []
  for (let at = 0; at < rest.length; at++) {
    if (!Str.startsWith("__", at)(rest)) continue
    const server = Str.slice(0, at)(rest)
    const tool = Str.slice(at + 2)(rest)
    if (server !== "" && tool !== "" && !isDots(server) && !isDots(tool)) out.push(`${server}/${tool}`)
  }
  return out
}

const isDots = (segment: string) => segment === "." || segment === ".."

/**
 * Why `policy` refuses a call to the MCP tool `name`, or null if it allows it.
 *
 * @internal
 */
export const refusal = (rules: Policy, name: string): string | null => {
  const names = readings(name)
  if (names.length === 0) return `${name} can't be read as server/tool, so no mcp.allow pattern matches it`
  for (const reading of names) {
    const denied = Arr.findFirst(rules.deny, matches(reading))
    if (Option.isSome(denied)) return `${reading} matches mcp.deny pattern ${denied.value.pattern}`
  }
  const missing = Arr.findFirst(names, (reading) => !Arr.some(rules.allow, matches(reading)))
  return Option.isNone(missing) ? null : `${missing.value} is not in mcp.allow`
}

/**
 * What the model gets for a refused call.
 *
 * @internal
 */
export const refusalMessage = (reason: string): string => `This MCP tool call was refused: ${reason}`
