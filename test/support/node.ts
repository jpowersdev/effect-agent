/**
 * Node's platform services for tests, and the temporary directory they share.
 */
import { NodeServices } from "@effect/platform-node"
import { it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import { tmpdir } from "node:os"
import { DetachedAgent } from "../../src/host/index.ts"
import type { Manifest } from "../../src/host/HostSpec.ts"

/**
 * Where tests make their directories. On macOS the system's temporary
 * directory is under /var/folders/..., too deep for a unix socket path
 * (104 bytes), so tests use /tmp there.
 */
export const tmpRoot = process.platform === "darwin" ? "/tmp" : tmpdir()

/** Run an effect that needs the platform's services, outside a test body (e.g. in `afterAll`). */
export const runNode = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>): Promise<A> =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.runPromise)

/** The live hosts in `dir`, for cleaning up after a test file. */
export const liveHosts = (dir: string): Promise<ReadonlyArray<Manifest>> => runNode(DetachedAgent.listHosts(dir))

/** `it.live` for a body that needs the platform's services. */
export const liveNode = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>,
  timeout?: number,
): void => it.live(name, () => Effect.provide(body(), NodeServices.layer), timeout)
