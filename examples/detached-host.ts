/**
 * Detached session example: one file serves as both the host entry point
 * (`--host`) and the client that opens a session, detaches, reattaches by
 * `SessionId`, catches up from seq 0 with `eventsFrom`, and stops the host.
 *
 * Run with Node 24+ (from the repo root):
 *
 *   node examples/detached-host.ts
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer, Stream } from "effect"
import { fileURLToPath } from "node:url"
import { DetachedAgent, SessionHost } from "../src/host/index.ts" // in your app: "@jpowersdev/effect-agent/host"

const isHost = process.argv.includes("--host")

if (isHost) {
  SessionHost.run.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
} else {
  const self = fileURLToPath(import.meta.url)
  const detachedLayer = DetachedAgent.layer({
    provider: "claude",
    host: { command: process.execPath, args: [self, "--host"] },
    onScopeClose: "detach"
  }).pipe(Layer.provide(NodeServices.layer))

  const program = Effect.gen(function*() {
    const hosts = yield* DetachedAgent.SessionHosts

    // Scope 1: open a detached session, start a turn, then detach (closing the scope leaves the host running).
    const { messageId, sessionId } = yield* Effect.scoped(
      Effect.gen(function*() {
        const session = yield* hosts.open({ cwd: process.cwd(), effort: "low" })
        const sent = yield* session.send("Reply with the single word: ready.")
        yield* Console.log(`[open] session ${session.sessionId} running in host pid ${session.hostPid}`)
        return { sessionId: session.sessionId, messageId: sent }
      })
    )

    // Scope 2: reattach by session id, await the in-flight message, replay the log from seq 0, and stop the host.
    yield* Effect.scoped(
      Effect.gen(function*() {
        const session = yield* hosts.attach(sessionId)
        const outcome = yield* session.awaitMessage(messageId)
        yield* Console.log(`[reattach] reply: ${outcome.finalText}`)
        yield* session.stop
      })
    )

    // Read the persisted event log after the host has exited.
    const entries = yield* hosts.eventLog(sessionId, 0).pipe(Stream.runCollect)
    yield* Console.log(`[log] replayed ${entries.length} persisted events`)
  })

  program.pipe(Effect.provide(detachedLayer), NodeRuntime.runMain)
}
