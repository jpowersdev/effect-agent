/**
 * The Antigravity provider: an `Agent` backed by `agy acp`, its transport,
 * and a transport that replays recordings.
 *
 * @stability unstable
 * @since 0.12.0
 */

/**
 * `Agent` backed by `agy acp`, one process per session.
 *
 * @stability unstable
 * @category modules
 * @since 0.12.0
 */
export * as AntigravityAgent from "./agent.ts"

/**
 * Transport for `agy acp`: newline-delimited JSON-RPC 2.0 (ACP v1) on stdio.
 *
 * @stability unstable
 * @category modules
 * @since 0.12.0
 */
export * as AntigravityAcp from "./acp.ts"

/**
 * An `AntigravityAcp` that replays a recorded session with no process.
 *
 * @stability unstable
 * @category modules
 * @since 0.12.0
 */
export * as AntigravityReplay from "./AntigravityReplay.ts"
