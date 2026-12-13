/**
 * The provider-neutral core: the `Agent` service, its sessions, messages and
 * turns, the event stream, and usage. Providers live in
 * `@jpowersdev/effect-agent/claude`, `@jpowersdev/effect-agent/codex` and
 * `@jpowersdev/effect-agent/antigravity`; sessions that outlive their process
 * in `@jpowersdev/effect-agent/host`.
 *
 * @stability unstable
 * @since 0.1.0
 */

/**
 * The `Agent` service: one provider, and the options for opening a session.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.1.0
 */
export * from "./Agent.ts"

/**
 * A session: one agent process working in one directory.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.3.0
 */
export * from "./AgentSession.ts"

/**
 * A message: input you give a session, and where it went.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.3.0
 */
export * from "./Message.ts"

/**
 * A turn: the agent's work on a message, and how it ended.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.3.0
 */
export * from "./Turn.ts"

/**
 * The normalized event stream.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.1.0
 */
export * from "./AgentEvent.ts"

/**
 * An infrastructure or protocol failure, for anything without a more specific error.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.1.0
 */
export * from "./AgentError.ts"

/**
 * What a turn used: tokens, and what they cost.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.3.0
 */
export * from "./Usage.ts"

/**
 * Usage-limit windows.
 *
 * @stability unstable
 * @category re-exports
 * @since 0.3.0
 */
export * from "./UsageLimit.ts"

/**
 * Control over how agent processes start.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as Launcher from "./Launcher.ts"

/**
 * Token prices, for providers that report tokens but not cost (Codex).
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as Pricing from "./Pricing.ts"

/**
 * Stopping everything an agent started.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as ProcessTree from "./ProcessTree.ts"

/**
 * Idle detection shared by the providers.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as Watchdog from "./Watchdog.ts"

/**
 * Git worktrees for sessions: make, list with what would be lost, remove.
 *
 * @stability unstable
 * @category modules
 * @since 0.10.0
 */
export * as Worktree from "./Worktree.ts"
