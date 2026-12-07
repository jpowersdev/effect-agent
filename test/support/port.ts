/**
 * The port of a test's local server.
 */
import type { Server } from "node:net"

/** The TCP port `server` is listening on; throws if it isn't listening on one. */
export const portOf = (server: Server): number => {
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the server isn't listening on a TCP port")
  return address.port
}
