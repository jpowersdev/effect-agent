/**
 * Sessions that outlive the process that started them: each runs in its own
 * host process, and any process can reattach to it by session id.
 *
 * @stability unstable
 * @since 0.1.0
 */

/**
 * What a host process is started with, and where hosts live on disk.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as HostSpec from "./HostSpec.ts"

/**
 * The RPC group a host serves over its unix socket.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as HostProtocol from "./protocol.ts"

/**
 * Sessions that outlive the process that started them.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as DetachedAgent from "./DetachedAgent.ts"

/**
 * The program a session host process runs.
 *
 * @stability unstable
 * @category modules
 * @since 0.1.0
 */
export * as SessionHost from "./SessionHost.ts"
