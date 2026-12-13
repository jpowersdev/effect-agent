/**
 * Real host processes (src/host/main.ts) over recorded sessions: no CLIs run,
 * but every session lives in its own detached process and every call crosses
 * a unix socket, so detaching, reattaching and process death are exercised
 * for real.
 */
import { NodeServices } from "@effect/platform-node"
import { afterAll, describe, expect, it } from "@effect/vitest"
import {
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Scope,
  Stream,
  String as Str
} from "effect"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join, relative } from "node:path"
import { DetachedAgent, HostProtocol, HostSpec } from "../src/host/index.ts"
import {
  Agent,
  type AgentSession,
  ConnectionLost,
  MessageId,
  SessionClosed,
  SessionId,
  SessionNotFound,
  TurnId,
  UsageLimited
} from "../src/index.ts"
import * as Host from "../src/internal/host/host.ts"
import { host } from "./support/hostCommand.ts"
import { liveHosts, tmpRoot } from "./support/node.ts"

const dir = mkdtempSync(join(tmpRoot, "ea-host-"))
const started = new Set<number>()

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterAll(async () => {
  // Never leave a host behind, whatever a test did.
  for (const manifest of await liveHosts(dir)) started.add(manifest.pid)
  for (const pid of started) if (isAlive(pid)) process.kill(pid, "SIGKILL")
  rmSync(dir, { recursive: true, force: true })
})

const fixture = (provider: string, name: string) => join(import.meta.dirname, "fixtures", provider, `${name}.jsonl`)

const providers = [
  {
    name: "claude",
    cwd: "/tmp/effect-agent-replay",
    simple: "simple-turn",
    usageLimit: "usage-limit",
    interrupt: "interrupt-then-turn"
  },
  {
    name: "codex",
    cwd: "/tmp/effect-agent-live/codex/work",
    simple: "simple",
    usageLimit: "usage-limit",
    interrupt: "interrupt"
  }
] as const

/** Whether a session is one a detached host runs: `Agent.open` doesn't say so in its type. */
const isDetached = (session: AgentSession): session is DetachedAgent.DetachedSession => "hostPid" in session

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined) : undefined

const waitUntil = (cond: () => boolean, what: string, timeout = Duration.seconds(10)) =>
  Effect.gen(function*() {
    const deadline = Date.now() + Duration.toMillis(timeout)
    while (Date.now() < deadline) {
      if (cond()) return undefined
      yield* Effect.sleep(Duration.millis(20))
    }
    return yield* Effect.die(new Error(`timed out waiting for ${what}`))
  })

const hostFilesGone = (sessionId: string) =>
  !existsSync(HostSpec.socketPath(dir, sessionId)) && !existsSync(HostSpec.manifestPath(dir, sessionId))

const timeout = 30_000

for (const p of providers) {
  const layer = (name: string, options: Partial<DetachedAgent.Options> = {}) =>
    DetachedAgent.layer({ host, provider: p.name, replay: fixture(p.name, name), dir, ...options }).pipe(
      Layer.provide(NodeServices.layer)
    )

  /** Open a session, send one message and return as soon as it lands, leaving the session running. */
  const startTurn = (name: string, options: Partial<DetachedAgent.Options> = {}) =>
    Effect.scoped(
      Effect.gen(function*() {
        const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
        started.add(session.hostPid)
        const events = yield* session.subscribe
        const messageId = yield* session.send("Reply with just the word: pong")
        const landed = yield* events.pipe(
          Stream.filter((e) => e._tag === "MessageLanded" && e.messageId === messageId),
          Stream.runHead
        )
        const event = Option.getOrThrow(landed)
        if (event._tag !== "MessageLanded") throw new Error("unreachable")
        return { sessionId: session.sessionId, turnId: event.turnId, messageId, hostPid: session.hostPid }
      })
    ).pipe(Effect.provide(layer(name, { onScopeClose: "detach", ...options })))

  describe(`host: ${p.name}`, () => {
    it.live(
      "awaitMessage picks up a turn's result by the MessageId send returned, after a reattach",
      () =>
        Effect.gen(function*() {
          const { sessionId, turnId, messageId } = yield* startTurn(p.simple)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).attach(sessionId)
              const result = yield* session.awaitMessage(messageId)
              expect(result).toMatchObject({ _tag: "Succeeded", turnId })
              const awaitMessageExit = yield* session.awaitMessage(MessageId.make("not-sent-here")).pipe(Effect.exit)
              const unknown = failureOf(awaitMessageExit)
              expect(unknown).toMatchObject({
                _tag: "AgentError",
                message: expect.stringMatching(/not sent through this host/)
              })
              yield* session.end
            })
          ).pipe(Effect.provide(layer(p.simple)))
        }),
      30_000
    )

    it.live(
      "a session survives its client; a fresh client reattaches, catches up and ends it",
      () =>
        Effect.gen(function*() {
          const { sessionId, turnId, hostPid } = yield* startTurn(p.simple)
          expect(isAlive(hostPid)).toBe(true)

          // A fresh client: a new layer, a new connection.
          yield* Effect.scoped(
            Effect.gen(function*() {
              const hosts = yield* DetachedAgent.SessionHosts
              expect((yield* hosts.list).map((m) => m.sessionId)).toContain(sessionId)
              const session = yield* hosts.attach(sessionId)
              expect(session.hostPid).toBe(hostPid)

              const result = yield* session.awaitTurn(turnId)
              expect(result).toMatchObject({ _tag: "Succeeded", turnId })
              expect(result.finalText.toLowerCase()).toContain("pong")

              const lastSeq = yield* session.lastSeq
              const all = yield* session.eventsFrom(0).pipe(Stream.take(lastSeq + 1), Stream.runCollect)
              expect(all.map((e) => e.seq)).toEqual(Array.from({ length: lastSeq + 1 }, (_, i) => i))
              expect(all[0]?.event).toMatchObject({ _tag: "SessionStarted", sessionId })
              expect(all.some((e) => e.event._tag === "TurnEnded" && e.event.turnId === turnId)).toBe(true)

              // From the middle, too.
              const tail = yield* session.eventsFrom(lastSeq).pipe(Stream.take(1), Stream.runCollect)
              expect(tail.map((e) => e.seq)).toEqual([lastSeq])

              yield* session.end
            })
          ).pipe(Effect.provide(layer(p.simple, { onScopeClose: "detach" })))

          yield* waitUntil(() => !isAlive(hostPid), "the host to exit")
          expect(hostFilesGone(sessionId)).toBe(true)
        }),
      timeout
    )

    it.live(
      "awaitTurn after a reattach returns a typed failure",
      () =>
        Effect.gen(function*() {
          const { sessionId, turnId, hostPid } = yield* startTurn(p.usageLimit)
          yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).attach(sessionId)
              const awaitTurnExit = yield* session.awaitTurn(turnId).pipe(Effect.exit)
              const failure = failureOf(awaitTurnExit)
              expect(failure).toBeInstanceOf(UsageLimited)
              if (!(failure instanceof UsageLimited)) return
              expect(failure.resetsAt === null || DateTime.isDateTime(failure.resetsAt)).toBe(true)
            })
          ).pipe(Effect.provide(layer(p.usageLimit))) // onScopeClose "stop"
          expect(isAlive(hostPid)).toBe(false)
          expect(hostFilesGone(sessionId)).toBe(true)
        }),
      timeout
    )

    it.live(
      "detaching mid-turn fails the in-flight turn() SessionClosed; the turn keeps running and a fresh client awaits it",
      () =>
        Effect.gen(function*() {
          const opened = yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
              started.add(session.hostPid)
              const events = yield* session.subscribe
              const inFlight = yield* session.turn("sleep for a long time").pipe(Effect.exit, Effect.forkDetach)
              const firstCall = yield* events.pipe(Stream.filter((e) => e._tag === "ToolCall"), Stream.runHead)
              const call = Option.getOrThrow(firstCall)
              const turnId = call._tag === "ToolCall" ? call.turnId : null
              expect(turnId).not.toBeNull()
              if (turnId === null) throw new Error("the tool call has no turn")
              yield* session.detach
              const inFlightResult = yield* Fiber.join(inFlight)
              const failure = failureOf(inFlightResult)
              expect(failure).toBeInstanceOf(SessionClosed)
              const sendExit = yield* session.send("after detach").pipe(Effect.exit)
              expect(failureOf(sendExit)).toBeInstanceOf(SessionClosed)
              return { sessionId: session.sessionId, hostPid: session.hostPid, turnId }
            })
          ).pipe(Effect.provide(layer(p.interrupt)))
          expect(isAlive(opened.hostPid)).toBe(true)

          yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).attach(opened.sessionId)
              const waiting = yield* session.awaitTurn(opened.turnId).pipe(Effect.exit, Effect.forkChild)
              yield* Effect.sleep(Duration.millis(100))
              yield* session.interrupt
              const waitingResult = yield* Fiber.join(waiting)
              expect(failureOf(waitingResult)).toMatchObject({ _tag: "Interrupted" })
              const next = yield* session.turn("Reply with just the word: pong")
              expect(next.finalText.length).toBeGreaterThan(0)
            })
          ).pipe(Effect.provide(layer(p.interrupt)))
          expect(isAlive(opened.hostPid)).toBe(false)
        }),
      timeout
    )

    it.live(
      "persistEvents: false: subscribeFrom an event the host no longer keeps fails HostProtocol.EventsTrimmed",
      () =>
        Effect.gen(function*() {
          const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
          started.add(session.hostPid)
          yield* session.turn("Reply with just the word: pong")
          const info = yield* session.info
          expect(info.oldestSeq).toBe(info.lastSeq - 2)
          const subscribeFromExit = yield* session.eventsFrom(0).pipe(Stream.runCollect, Effect.exit)
          const failure = failureOf(subscribeFromExit)
          expect(failure).toBeInstanceOf(HostProtocol.EventsTrimmed)
          expect(failure).toMatchObject({ requested: 0, oldest: info.oldestSeq })
          const kept = yield* session.eventsFrom(info.oldestSeq).pipe(Stream.take(3), Stream.runCollect)
          expect(kept.map((e) => e.seq)).toEqual([info.lastSeq - 2, info.lastSeq - 1, info.lastSeq])
          expect(existsSync(HostSpec.eventsPath(join(dir, "unpersisted"), session.sessionId))).toBe(false)
        }).pipe(
          Effect.scoped,
          Effect.provide(layer(p.simple, { maxEvents: 3, persistEvents: false, dir: join(dir, "unpersisted") }))
        ),
      timeout
    )

    it.live(
      "onScopeClose: stop ends the host; detach leaves it running",
      () =>
        Effect.gen(function*() {
          const stopped = yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* Agent).open({ cwd: p.cwd })
              if (!isDetached(session)) throw new Error("not a detached session")
              started.add(session.hostPid)
              return { sessionId: session.sessionId, hostPid: session.hostPid }
            })
          ).pipe(Effect.provide(layer(p.simple)))
          expect(isAlive(stopped.hostPid)).toBe(false)
          expect(hostFilesGone(stopped.sessionId)).toBe(true)

          const detached = yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
              started.add(session.hostPid)
              return { sessionId: session.sessionId, hostPid: session.hostPid }
            })
          ).pipe(Effect.provide(layer(p.simple, { onScopeClose: "detach" })))
          yield* Effect.sleep(Duration.millis(300))
          expect(isAlive(detached.hostPid)).toBe(true)

          // Clean up through the API.
          yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).attach(detached.sessionId)
              yield* session.stop
            })
          ).pipe(Effect.provide(layer(p.simple)))
          expect(isAlive(detached.hostPid)).toBe(false)
          expect(hostFilesGone(detached.sessionId)).toBe(true)
        }),
      timeout
    )

    it.live(
      "an orphaned host ends its idle session after orphanTimeout, but not while a client is attached",
      () =>
        Effect.gen(function*() {
          const options = { onScopeClose: "detach", orphanTimeout: "700 millis" } as const
          const { sessionId, hostPid } = yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
              started.add(session.hostPid)
              return { sessionId: session.sessionId, hostPid: session.hostPid }
            })
          ).pipe(Effect.provide(layer(p.simple, options)))

          // Attached: kept alive past the timeout.
          yield* Effect.scoped(
            Effect.gen(function*() {
              yield* (yield* DetachedAgent.SessionHosts).attach(sessionId)
              yield* Effect.sleep(Duration.millis(1_500))
              expect(isAlive(hostPid)).toBe(true)
            })
          ).pipe(Effect.provide(layer(p.simple, options)))

          yield* waitUntil(() => !isAlive(hostPid), "the orphaned host to exit")
          expect(hostFilesGone(sessionId)).toBe(true)
        }),
      timeout
    )

    it.live(
      "when the host dies, calls fail ConnectionLost and attach fails SessionNotFound",
      () =>
        Effect.gen(function*() {
          const hosts = yield* DetachedAgent.SessionHosts
          const session = yield* hosts.open({ cwd: p.cwd })
          started.add(session.hostPid)
          const events = yield* session.eventsFrom(0).pipe(Stream.runCollect, Effect.exit, Effect.forkScoped)
          yield* Effect.sleep(Duration.millis(100))

          process.kill(session.hostPid, "SIGKILL")
          yield* waitUntil(() => !isAlive(session.hostPid), "the host to die")

          const sendExit = yield* session.send("hello?").pipe(Effect.exit)
          expect(failureOf(sendExit)).toBeInstanceOf(ConnectionLost)
          const turnExit = yield* session.turn("hello?").pipe(Effect.exit)
          expect(failureOf(turnExit)).toBeInstanceOf(ConnectionLost)
          const lastSeqExit = yield* session.lastSeq.pipe(Effect.exit)
          expect(failureOf(lastSeqExit)).toBeInstanceOf(ConnectionLost)
          const eventsExit = yield* Fiber.join(events).pipe(Effect.flatten, Effect.exit)
          expect(failureOf(eventsExit)).toBeInstanceOf(ConnectionLost)

          // Its files were left behind; attach notices the dead pid and removes them.
          const attachExit = yield* hosts.attach(session.sessionId).pipe(Effect.exit)
          const failure = failureOf(attachExit)
          expect(failure).toBeInstanceOf(SessionNotFound)
          expect(hostFilesGone(session.sessionId)).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(layer(p.simple))),
      timeout
    )

    it.live(
      "after a clean end and the host's exit, calls fail SessionClosed and end still succeeds",
      () =>
        Effect.gen(function*() {
          const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
          started.add(session.hostPid)
          yield* session.turn("Reply with just the word: pong")
          yield* session.end
          // The host lingers briefly, then exits: the connection drops for good.
          yield* waitUntil(() => !isAlive(session.hostPid), "the host to exit")
          const sendExit = yield* session.send("hello?").pipe(Effect.exit)
          expect(failureOf(sendExit)).toBeInstanceOf(SessionClosed)
          const interruptExit = yield* session.interrupt.pipe(Effect.exit)
          expect(failureOf(interruptExit)).toBeInstanceOf(SessionClosed)
          // It ended cleanly, so ending it again reports that.
          const endExit = yield* session.end.pipe(Effect.exit)
          expect(endExit).toEqual(Exit.void)
        }).pipe(Effect.scoped, Effect.provide(layer(p.simple, { onScopeClose: "detach", linger: "200 millis" }))),
      timeout
    )

    it.live(
      "SIGTERM closes the session and the host exits, removing its files",
      () =>
        Effect.gen(function*() {
          const { sessionId, hostPid } = yield* Effect.scoped(
            Effect.gen(function*() {
              const session = yield* (yield* DetachedAgent.SessionHosts).open({ cwd: p.cwd })
              started.add(session.hostPid)
              return { sessionId: session.sessionId, hostPid: session.hostPid }
            })
          ).pipe(Effect.provide(layer(p.simple, { onScopeClose: "detach" })))
          process.kill(hostPid, "SIGTERM")
          yield* waitUntil(() => !isAlive(hostPid), "the host to exit")
          expect(hostFilesGone(sessionId)).toBe(true)
          // The session was closed, not cut off: the events file says how it ended.
          const lines = readFileSync(HostSpec.eventsPath(dir, sessionId), "utf8").trim().split("\n")
          expect(lines.at(-1)).toMatch(/^\{"ended":/)
        }),
      timeout
    )

    it.live("capabilities: every provider has hooks, forwarded to the client", () =>
      Effect.gen(function*() {
        const caps = yield* (yield* Agent).capabilities
        expect(caps).toMatchObject({ provider: p.name, reattach: true, hooks: true })
      }).pipe(Effect.provide(layer(p.simple))))
  })
}

describe("host: attach", () => {
  it.live("an unknown session id is SessionNotFound", () =>
    Effect.gen(function*() {
      const id = SessionId.make("00000000-0000-4000-8000-000000000000")
      const attachExit = yield* (yield* DetachedAgent.SessionHosts).attach(id).pipe(Effect.scoped, Effect.exit)
      const failure = failureOf(attachExit)
      expect(failure).toBeInstanceOf(SessionNotFound)
      expect(failure).toMatchObject({ sessionId: id })
    }).pipe(
      Effect.provide(
        DetachedAgent.layer({ host, provider: "codex", replay: fixture("codex", "simple"), dir }).pipe(
          Layer.provideMerge(NodeServices.layer)
        )
      )
    ))

  it.live("makeOnce never evicts an in-flight request id while other requests complete", () =>
    Effect.gen(function*() {
      const scope = yield* Effect.scope
      const once = Host.makeOnce(scope, 1)
      const gate = Deferred.makeUnsafe<void>()
      let runs = 0
      const first = yield* once(
        "Turn",
        "req-1",
        Effect.sync(() => {
          runs++
        }).pipe(Effect.andThen(Deferred.await(gate)), Effect.as("first-result"))
      ).pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      const other1 = yield* once("Send", "req-2", Effect.succeed("other"))
      const other2 = yield* once("Send", "req-3", Effect.succeed("other-2"))
      expect(other1).toBe("other")
      expect(other2).toBe("other-2")
      const retry = yield* once(
        "Turn",
        "req-1",
        Effect.sync(() => {
          runs++
          return "duplicate"
        })
      ).pipe(Effect.forkScoped)
      yield* Deferred.succeed(gate, undefined)
      const [a, b] = yield* Effect.all([Fiber.join(first), Fiber.join(retry)], { concurrency: "unbounded" })
      expect(a).toBe("first-result")
      expect(b).toBe("first-result")
      expect(runs).toBe(1)
    }).pipe(Effect.scoped))

  it.live("makeLog settles unfinished crashed turns as Interrupted and keeps expect idempotent after MessageLanded", () =>
    Effect.gen(function*() {
      const logDir = mkdtempSync(join(tmpRoot, "ea-log-audit-"))
      try {
        const eventsFile = join(logDir, "session.events.jsonl")
        const t1 = TurnId.make("t-crash")
        const m1 = MessageId.make("m-crash")
        const first = yield* Host.makeLog(100, "codex", { path: eventsFile, resumed: false })
        yield* first.append({ _tag: "TurnStarted", turnId: t1, raw: null })
        yield* first.append({ _tag: "MessageLanded", messageId: m1, turnId: t1, raw: null })
        first.closeFile()

        const resumed = yield* Host.makeLog(100, "codex", { path: eventsFile, resumed: true })
        expect(resumed.busy()).toBe(false)
        const byTurn = yield* resumed.awaitTurn(t1)
        const byMsg = yield* resumed.awaitMessage(m1)
        expect(byTurn._tag).toBe("Interrupted")
        expect(byMsg._tag).toBe("Interrupted")

        // If MessageLanded arrives before log.sent(id), expect must not stick busy() to true.
        const m2 = MessageId.make("m-early")
        const t2 = TurnId.make("t-2")
        yield* resumed.append({ _tag: "TurnStarted", turnId: t2, raw: null })
        yield* resumed.append({ _tag: "MessageLanded", messageId: m2, turnId: t2, raw: null })
        resumed.sent(m2)
        yield* resumed.append({
          _tag: "TurnEnded",
          turnId: t2,
          outcome: { _tag: "Succeeded", turnId: t2, finalText: "ok" },
          usage: null,
          cost: null,
          raw: null
        })
        expect(resumed.busy()).toBe(false)
        resumed.closeFile()

        // Reopening a second time after turn 2 still preserves turn 1's Interrupted outcome.
        const resumedAgain = yield* Host.makeLog(100, "codex", { path: eventsFile, resumed: true })
        const againByTurn = yield* resumedAgain.awaitTurn(t1)
        const againByMsg = yield* resumedAgain.awaitMessage(m1)
        const againT2 = yield* resumedAgain.awaitTurn(t2)
        expect(againByTurn._tag).toBe("Interrupted")
        expect(againByMsg._tag).toBe("Interrupted")
        expect(againT2._tag).toBe("Succeeded")
        resumedAgain.closeFile()
      } finally {
        rmSync(logDir, { recursive: true, force: true })
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.live(
    "resolves a relative host dir once so host and client share the same directory",
    () =>
      Effect.gen(function*() {
        const absDir = mkdtempSync(join(tmpRoot, "ea-rel-"))
        const relDir = relative(process.cwd(), absDir)
        try {
          yield* Effect.gen(function*() {
            const hosts = yield* DetachedAgent.SessionHosts
            const session = yield* hosts.open({ cwd: "/tmp/effect-agent-replay" })
            started.add(session.hostPid)
            expect(existsSync(HostSpec.socketPath(absDir, session.sessionId))).toBe(true)
            yield* session.stop
          }).pipe(
            Effect.scoped,
            Effect.provide(
              DetachedAgent.layer({ host, provider: "codex", replay: fixture("codex", "simple"), dir: relDir }).pipe(
                Layer.provideMerge(NodeServices.layer)
              )
            )
          )
        } finally {
          rmSync(absDir, { recursive: true, force: true })
        }
      }),
    timeout
  )

  it.live(
    "prevents two simultaneous hosts from taking ownership of the same session",
    () =>
      Effect.gen(function*() {
        const raceDir = mkdtempSync(join(tmpRoot, "ea-race-"))
        try {
          // Plant a stale lock for the fixture's thread id to exercise stale-lock takeover serialization.
          const fixtureText = readFileSync(fixture("codex", "simple"), "utf8")
          const recordedId = /"thread":\{"id":"([^"]+)"/.exec(fixtureText)?.[1]
          if (recordedId !== undefined) {
            writeFileSync(`${HostSpec.manifestPath(raceDir, recordedId)}.lock`, "999999:stale-token\n")
          }
          // Launch two hosts concurrently for the same recorded session id via Host.run directly.
          const [r1, r2] = yield* Effect.gen(function*() {
            const scope1 = yield* Scope.make()
            const scope2 = yield* Scope.make()
            const ready1 = Deferred.makeUnsafe<HostSpec.ReadyLine>()
            const ready2 = Deferred.makeUnsafe<HostSpec.ReadyLine>()
            const shutdown1 = Deferred.makeUnsafe<"ended" | "stop" | "sigterm" | "orphan">()
            const shutdown2 = Deferred.makeUnsafe<"ended" | "stop" | "sigterm" | "orphan">()
            const spec: HostSpec.HostSpec = {
              provider: "codex",
              replay: fixture("codex", "simple"),
              run: { cwd: "/tmp/effect-agent-replay" },
              dir: raceDir
            }
            const f1 = yield* Host.run(
              spec,
              {
                ready: (line) => Deferred.succeed(ready1, line).pipe(Effect.asVoid),
                opened: () => {}
              },
              shutdown1
            ).pipe(Scope.provide(scope1), Effect.forkScoped)
            const f2 = yield* Host.run(
              spec,
              {
                ready: (line) => Deferred.succeed(ready2, line).pipe(Effect.asVoid),
                opened: () => {}
              },
              shutdown2
            ).pipe(Scope.provide(scope2), Effect.forkScoped)
            const [l1, l2] = yield* Effect.all([Deferred.await(ready1), Deferred.await(ready2)], {
              concurrency: "unbounded"
            })
            const winner = l1._tag === "Ready" ? l1 : l2._tag === "Ready" ? l2 : null
            expect(winner).not.toBeNull()
            expect(existsSync(winner!.socket)).toBe(true)
            yield* Deferred.succeed(shutdown1, "stop")
            yield* Deferred.succeed(shutdown2, "stop")
            yield* Scope.close(scope1, Exit.void)
            yield* Scope.close(scope2, Exit.void)
            yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], { concurrency: "unbounded" }).pipe(Effect.ignore)
            return [l1, l2] as const
          }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

          const tags = [r1._tag, r2._tag].toSorted()
          expect(tags).toEqual(["Failed", "Ready"])
        } finally {
          rmSync(raceDir, { recursive: true, force: true })
        }
      }),
    timeout
  )

  it.live(
    "listHosts does not unlink a socket while a replacement host holds the session lock, and cross-process concurrent opens pick one winner",
    () =>
      Effect.gen(function*() {
        const lockDir = mkdtempSync(join(tmpRoot, "ea-lock-xproc-"))
        try {
          const sid = SessionId.make("01a18950-46e3-7512-ad0c-0ecc10bd8fd5")
          const manifestFile = HostSpec.manifestPath(lockDir, sid)
          const sockFile = HostSpec.socketPath(lockDir, sid)
          const now = yield* DateTime.now
          const deadManifest = JSON.stringify({
            sessionId: sid,
            provider: "codex",
            socket: sockFile,
            pid: 999999,
            cwd: "/tmp/effect-agent-replay",
            startedAt: DateTime.toEpochMillis(now)
          })

          // While a replacement host holds the session lock, listHosts must not remove the socket.
          const lock = yield* Host.acquireSessionLock(lockDir, sid).pipe(Effect.provide(NodeServices.layer))
          expect("acquired" in lock).toBe(true)
          writeFileSync(manifestFile, deadManifest)
          writeFileSync(sockFile, "")
          const parsedManifest = yield* Host.readManifest(manifestFile).pipe(Effect.provide(NodeServices.layer))
          expect(parsedManifest).toBeDefined()
          yield* Effect.gen(function*() {
            const during = yield* DetachedAgent.listHosts(lockDir)
            expect(during).toEqual([])
            expect(existsSync(sockFile)).toBe(true)
          }).pipe(Effect.ensuring(lock.release), Effect.provide(NodeServices.layer))
          // Once the lock is released, stale dead files are cleaned up.
          yield* DetachedAgent.listHosts(lockDir).pipe(Effect.provide(NodeServices.layer))
          expect(existsSync(sockFile)).toBe(false)
          expect(existsSync(manifestFile)).toBe(false)

          // Plant stale dead manifest + lock + reap files, then launch two real host processes concurrently.
          writeFileSync(manifestFile, deadManifest)
          writeFileSync(`${manifestFile}.lock`, "999999:stale\n")
          writeFileSync(`${manifestFile}.lock.reap`, "999999:stale-reap\n")
          const layerX = DetachedAgent.layer({
            host,
            provider: "codex",
            replay: fixture("codex", "simple"),
            dir: lockDir,
            onScopeClose: "detach"
          }).pipe(Layer.provideMerge(NodeServices.layer))

          const [e1, e2] = yield* Effect.gen(function*() {
            const hosts = yield* DetachedAgent.SessionHosts
            const f1 = yield* hosts.open({ cwd: "/tmp/effect-agent-replay" }).pipe(Effect.exit, Effect.forkScoped)
            const f2 = yield* hosts.open({ cwd: "/tmp/effect-agent-replay" }).pipe(Effect.exit, Effect.forkScoped)
            return yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], { concurrency: "unbounded" })
          }).pipe(Effect.scoped, Effect.provide(layerX))

          const successes = [e1, e2].filter(Exit.isSuccess)
          const failures = [e1, e2].filter(Exit.isFailure)
          expect(successes).toHaveLength(1)
          expect(failures).toHaveLength(1)
          const winner = successes[0].value
          started.add(winner.hostPid)
          expect(existsSync(winner.socket)).toBe(true)
          yield* winner.stop
        } finally {
          rmSync(lockDir, { recursive: true, force: true })
        }
      }),
    timeout
  )

  it.live(
    "abstract lock release is not stalled by an open client socket, and file-lock fallback recovers an abandoned reaper cleanly",
    () =>
      Effect.gen(function*() {
        const lockDir = mkdtempSync(join(tmpRoot, "ea-lock-edge-"))
        try {
          const sid = SessionId.make("01a18950-46e3-7512-ad0c-0ecc10bd8fd5")
          const realLockDir = realpathSync(lockDir)
          const manifestFile = HostSpec.manifestPath(realLockDir, sid)

          if (process.platform === "linux") {
            const lock = yield* Host.acquireSessionLock(lockDir, sid).pipe(Effect.provide(NodeServices.layer))
            expect("acquired" in lock).toBe(true)
            const digest = Str.slice(0, 48)(createHash("sha256").update(`${realLockDir}\0${sid}`).digest("hex"))
            const client = connect(`\0effect-agent-host:${digest}`)
            yield* Effect.callback<void>((resume) => {
              client.once("close", () => resume(Effect.void))
              client.once("error", () => resume(Effect.void))
            }).pipe(Effect.timeoutOption("2 seconds"))
            const released = yield* lock.release.pipe(Effect.timeoutOption("2 seconds"))
            expect(Option.isSome(released)).toBe(true)
            client.destroy()
          }

          // File-lock fallback: seed a stale lock and an abandoned generation-0 reaper, then contend.
          const staleText = "999999:stale-victim\n"
          const victimId = Str.slice(0, 24)(createHash("sha256").update(staleText).digest("hex"))
          const lockFile = `${manifestFile}.lock`
          const abandonedReap0 = `${lockFile}.reap.${victimId}.0`
          writeFileSync(lockFile, staleText)
          writeFileSync(abandonedReap0, "999998:dead-reaper\n")

          const [a, b] = yield* Effect.all(
            [
              Host.acquireSessionLock(lockDir, sid, { backend: "file" }),
              Host.acquireSessionLock(lockDir, sid, { backend: "file" })
            ],
            { concurrency: "unbounded" }
          ).pipe(Effect.provide(NodeServices.layer))
          try {
            const winners = [a, b].filter((r) => "acquired" in r)
            const losers = [a, b].filter((r) => !("acquired" in r))
            expect(winners).toHaveLength(1)
            expect(losers).toHaveLength(1)
            expect(existsSync(abandonedReap0)).toBe(false)
            // A third contender sees the live holder and does not steal the lock.
            const third = yield* Host.acquireSessionLock(lockDir, sid, { backend: "file" }).pipe(
              Effect.provide(NodeServices.layer)
            )
            expect("acquired" in third).toBe(false)
            if (!("acquired" in third)) expect(third.owner).toBe(process.pid)
          } finally {
            yield* a.release
            yield* b.release
          }
          // After release, a new caller acquires cleanly.
          const after = yield* Host.acquireSessionLock(lockDir, sid, { backend: "file" }).pipe(
            Effect.provide(NodeServices.layer)
          )
          expect("acquired" in after).toBe(true)
          yield* after.release
        } finally {
          rmSync(lockDir, { recursive: true, force: true })
        }
      }),
    timeout
  )

  it.live(
    "rejects path-unsafe sessionIds before touching host files",
    () =>
      Effect.gen(function*() {
        const hostLayer = DetachedAgent.layer({
          host,
          provider: "claude",
          replay: fixture("claude", "simple-turn"),
          dir
        }).pipe(Layer.provide(NodeServices.layer))

        for (const bad of ["../escape", "nested/id", "back\\slash", ".", "..", ""]) {
          const sid = SessionId.make(bad)
          const attachErr = yield* DetachedAgent.SessionHosts.pipe(
            Effect.flatMap((hosts) => hosts.attach(sid)),
            Effect.scoped,
            Effect.provide(hostLayer),
            Effect.flip
          )
          expect(attachErr._tag).toBe("AgentError")
          expect(attachErr.message).toMatch(/invalid sessionId/i)

          const eventsErr = yield* DetachedAgent.SessionHosts.pipe(
            Effect.flatMap((hosts) => Stream.runCollect(hosts.eventLog(sid))),
            Effect.provide(hostLayer),
            Effect.flip
          )
          expect(eventsErr._tag).toBe("AgentError")
          expect(eventsErr.message).toMatch(/invalid sessionId/i)

          const openErr = yield* DetachedAgent.SessionHosts.pipe(
            Effect.flatMap((hosts) => hosts.open({ cwd: "/tmp", resume: sid })),
            Effect.scoped,
            Effect.provide(hostLayer),
            Effect.flip
          )
          expect(openErr._tag).toBe("AgentError")
          expect(openErr.message).toMatch(/invalid sessionId/i)
        }
      }),
    timeout
  )
})
