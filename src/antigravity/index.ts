/**
 * The Antigravity provider: an `Agent` backed by `agy acp`, its transport,
 * and a transport that replays recordings.
 *
 * @since 0.12.0
 */

/**
 * `Agent` backed by `agy acp`, one process per session.
 *
 * @since 0.12.0
 * @category modules
 */
export * as AntigravityAgent from "./AntigravityAgent.ts"

/**
 * Transport for `agy acp`: newline-delimited JSON-RPC 2.0 (ACP v1) on stdio.
 *
 * @since 0.12.0
 * @category modules
 */
export * as AntigravityAcp from "./AntigravityAcp.ts"

/**
 * An `AntigravityAcp` that replays a recorded session with no process.
 *
 * @since 0.12.0
 * @category modules
 */
export * as AntigravityReplay from "./AntigravityReplay.ts"
