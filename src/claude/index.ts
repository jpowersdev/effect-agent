/**
 * The Claude Code provider: an `Agent` backed by
 * `@anthropic-ai/claude-agent-sdk`, its transport, and a transport that
 * replays recordings.
 *
 * @stability unstable
 * @since 0.1.0
 */

/**
 * `Agent` backed by Claude Code.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as ClaudeAgent from "./agent.ts"

/**
 * `ClaudeSdk` without a process: plays back a JSONL recording.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as ClaudeReplay from "./ClaudeReplay.ts"

/**
 * Transport for Claude Code: one SDK `query()` as an Effect service.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as ClaudeSdk from "./sdk.ts"
