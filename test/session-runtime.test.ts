/**
 * The provider-neutral session runtime: event fan-out and turn tracking.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Stream } from "effect"
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentError, type AgentEvent, MessageId, SessionId, TurnId } from "../src/index.ts"
import * as EventHub from "../src/internal/eventHub.ts"
import * as Recorder from "../src/internal/recorder.ts"
import * as Session from "../src/internal/session.ts"
import * as TurnTracker from "../src/internal/turnTracker.ts"
import { liveNode } from "./support/node.ts"

const turnId = TurnId.make("t-1")
const sessionStarted: AgentEvent = {
  _tag: "SessionStarted",
  sessionId: SessionId.make("s"),
  provider: "test",
  version: null,
  model: null,
  resumed: false,
  raw: null
}
const started: AgentEvent = { _tag: "TurnStarted", turnId, raw: null }
const landed = (id: string): AgentEvent => ({ _tag: "MessageLanded", messageId: MessageId.make(id), turnId, raw: null })
const ended: AgentEvent = {
  _tag: "TurnEnded",
  turnId,
  outcome: { _tag: "Succeeded", turnId, finalText: "ok" },
  usage: null,
  cost: null,
  raw: null
}

describe("EventHub", () => {
  it.effect("every subscription starts with SessionStarted, then sees what follows, then the end", () =>
    Effect.gen(function*() {
      const hub = yield* EventHub.make
      yield* hub.publish(sessionStarted)
      yield* hub.publish(started)
      // Subscribed after both: gets SessionStarted, not the TurnStarted it missed.
      const events = yield* hub.subscribe
      const fiber = yield* events.pipe(Stream.runCollect, Effect.forkScoped)
      yield* hub.publish(ended)
      yield* hub.end(null)
      expect((yield* Fiber.join(fiber)).map((e) => e._tag)).toEqual(["SessionStarted", "TurnEnded"])
    }).pipe(Effect.scoped))

  it.effect("a subscription after a failed end gets only the failure", () =>
    Effect.gen(function*() {
      const hub = yield* EventHub.make
      yield* hub.publish(sessionStarted)
      const error = AgentError.make({ message: "died", provider: "test" })
      yield* hub.end(error)
      yield* hub.end(null)
      const exit = yield* hub.subscribe.pipe(Effect.flatMap(Stream.runCollect), Effect.exit)
      expect(exit).toEqual(Exit.fail(error))
    }).pipe(Effect.scoped))
})

describe("TurnTracker", () => {
  it.effect("a sent message lands in a turn, which then ends", () =>
    Effect.gen(function*() {
      const turns = TurnTracker.make({ provider: "test" })
      turns.expect("m-1")
      expect(turns.busy()).toBe(true)
      expect(turns.oldestUnlanded()).toBe("m-1")
      const landing = yield* turns.landing("m-1").pipe(Effect.forkChild)
      turns.observe(started)
      turns.observe(landed("m-1"))
      const landedOn = yield* Fiber.join(landing)
      expect(landedOn).toBe(turnId)
      const outcome = yield* turns.outcome(turnId).pipe(Effect.forkChild)
      turns.observe(ended)
      const result = yield* Fiber.join(outcome)
      expect(result).toMatchObject({ _tag: "Succeeded", finalText: "ok" })
      // Asked again later: answered from memory.
      const remembered = yield* turns.outcome(turnId)
      expect(remembered).toMatchObject({ _tag: "Succeeded" })
      const rememberedLanding = yield* turns.landing("m-1")
      expect(rememberedLanding).toBe(turnId)
      expect(turns.busy()).toBe(false)
    }))

  it.effect("dropped, unknown and never-landed messages fail", () =>
    Effect.gen(function*() {
      const turns = TurnTracker.make({ provider: "test", owner: "host" })
      turns.expect("m-1")
      turns.observe({ _tag: "MessageDropped", messageId: MessageId.make("m-1"), reason: "cancelled", raw: null })
      expect((yield* Effect.flip(turns.landing("m-1"))).message).toMatch(/cancelled before it reached a turn/)
      expect((yield* Effect.flip(turns.landing("nope"))).message).toMatch(/not sent through this host/)
      turns.expect("m-2")
      const waiting = yield* turns.landing("m-2").pipe(Effect.flip, Effect.forkChild)
      const turnWaiting = yield* turns.outcome(TurnId.make("t-9")).pipe(Effect.flip, Effect.forkChild)
      turns.end(null)
      expect((yield* Fiber.join(waiting)).message).toMatch(/ended before message m-2/)
      expect((yield* Fiber.join(turnWaiting)).message).toMatch(/ended before turn t-9/)
    }))

  it.effect("remembers at most `limit` settled turns; asking about a forgotten one fails at once", () =>
    Effect.gen(function*() {
      const turns = TurnTracker.make({ provider: "test", limit: 2 })
      for (const id of ["a", "b", "c"]) {
        turns.observe({
          _tag: "MessageLanded",
          messageId: MessageId.make(`m-${id}`),
          turnId: TurnId.make(id),
          raw: null
        })
        turns.observe({ ...ended, turnId: TurnId.make(id) })
      }
      expect((yield* turns.outcome("c"))._tag).toBe("Succeeded")
      const landing = yield* turns.landing("m-b")
      expect(landing).toBe("b")
      // Still running, so waiting would be forever: it fails instead.
      expect((yield* Effect.flip(turns.outcome("a"))).message).toMatch(/turn a was settled too long ago/)
      expect((yield* Effect.flip(turns.landing("m-a"))).message).toMatch(/message m-a was settled too long ago/)
    }))

  it.effect("a forgotten turn still fails at once however many turns come after it", () =>
    Effect.gen(function*() {
      const turns = TurnTracker.make({ provider: "test", limit: 2 })
      for (let i = 0; i < 100; i++) turns.observe({ ...ended, turnId: TurnId.make(`t${i}`) })
      const old = yield* turns.outcome("t0").pipe(Effect.flip, Effect.timeoutOption("1 second"))
      expect(old._tag === "Some" && old.value.message).toMatch(/settled too long ago/)
    }))

  it.effect("interrupting one concurrent waiter preserves the other, and interrupting the last cleans up", () =>
    Effect.gen(function*() {
      const turns = TurnTracker.make({ provider: "test" })
      const first = yield* turns.outcome("t-1").pipe(Effect.forkChild)
      const second = yield* turns.outcome("t-1").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(first)
      turns.observe(ended)
      expect((yield* Fiber.join(second))._tag).toBe("Succeeded")

      // Interrupting the sole waiter on an unknown turn does not interfere with later settlement.
      const sole = yield* turns.outcome("t-ghost").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(sole)
      const later = yield* turns.outcome("t-ghost").pipe(Effect.forkChild)
      yield* Effect.yieldNow
      turns.observe({ ...ended, turnId: TurnId.make("t-ghost") })
      expect((yield* Fiber.join(later))._tag).toBe("Succeeded")
    }))
})

describe("Session.optionsProblem", () => {
  it("rejects non-positive watchdog idle/toolIdle and negative grace", () => {
    expect(Session.optionsProblem({ watchdog: { idle: 0 } })).toMatch(/watchdog\.idle/)
    expect(Session.optionsProblem({ watchdog: { idle: "-1 seconds" } })).toMatch(/watchdog\.idle/)
    expect(Session.optionsProblem({ watchdog: { idle: "5 seconds", toolIdle: 0 } })).toMatch(/watchdog\.toolIdle/)
    expect(Session.optionsProblem({ watchdog: { idle: "5 seconds", grace: "-1 millis" } })).toMatch(/watchdog\.grace/)
    expect(Session.optionsProblem({ watchdog: { idle: "5 seconds", toolIdle: "10 seconds", grace: 0 } })).toBeNull()
  })
})

describe("Recorder", () => {
  liveNode("a write in flight when the scope closes finishes before the last one", () =>
    Effect.gen(function*() {
      const path = join(mkdtempSync(join(tmpdir(), "ea-rec-")), "rec.jsonl")
      const writes: Array<string> = []
      let first = true
      // The first write is slow; a later one must still land after it.
      const append = (_path: string, data: string) =>
        Effect.gen(function*() {
          if (first) {
            first = false
            yield* Effect.sleep("300 millis")
          }
          writes.push(data)
        })
      yield* Effect.scoped(
        Effect.gen(function*() {
          const recorder = yield* Recorder.make(path, { truncate: true, append })
          recorder.record({ i: 0 })
          // The periodic flush picks up the first line and starts its slow write...
          yield* Effect.sleep("250 millis")
          // ...and this one is written when the scope closes, interrupting that flush.
          recorder.record({ i: 1 })
        })
      )
      expect(writes).toEqual(["{\"i\":0}\n", "{\"i\":1}\n"])
    }))

  liveNode("writes lines in order, truncating first, and flushes when its scope closes", () =>
    Effect.gen(function*() {
      const path = join(mkdtempSync(join(tmpdir(), "ea-rec-")), "nested", "rec.jsonl")
      yield* Effect.scoped(
        Effect.gen(function*() {
          const recorder = yield* Recorder.make(path, { truncate: true })
          for (let i = 0; i < 100; i++) recorder.record({ i })
          yield* recorder.flush
          recorder.record({ i: 100 })
        })
      )
      const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l).i)
      expect(lines).toEqual(Array.from({ length: 101 }, (_, i) => i))
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600)
      // Truncated by the next recorder; appended to without `truncate`.
      writeFileSync(path, "{\"i\":-1}\n")
      yield* Recorder.make(path, { truncate: false }).pipe(Effect.map((r) => r.record({ i: 0 })), Effect.scoped)
      expect(readFileSync(path, "utf8")).toBe("{\"i\":-1}\n{\"i\":0}\n")
    }))
})
