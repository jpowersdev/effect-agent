/**
 * End-to-end check of the Antigravity provider against the real `agy acp`.
 *
 *   node scripts/live-antigravity.ts          # run every scenario, assert, report
 *   node scripts/live-antigravity.ts --record # also write test/fixtures/antigravity/*.jsonl
 *   node scripts/live-antigravity.ts simple   # run only named scenarios
 *
 * Runs in /tmp/effect-agent-live/antigravity/ with tiny prompts at effort `low`.
 */
import { NodeServices } from "@effect/platform-node"
import { Cause, Deferred, Duration, Effect, Exit, Layer, Option, Stream } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { AntigravityAcp, AntigravityAgent } from "../src/antigravity/index.ts"
import {
  Agent,
  type AgentError,
  type AgentEvent,
  type AgentSession,
  type RunOptions,
  type SessionError,
  SessionId,
  type SessionNotFound,
  type TurnFailure
} from "../src/index.ts"

const ROOT = "/tmp/effect-agent-live/antigravity"
const FIXTURES = new URL("../test/fixtures/antigravity/", import.meta.url).pathname
const args = process.argv.slice(2)
const recording = args.includes("--record")
const only = args.filter((a) => !a.startsWith("--"))
const cwd = `${ROOT}/work`
mkdirSync(cwd, { recursive: true })
mkdirSync(`${ROOT}/rec`, { recursive: true })

const base: RunOptions = { cwd, effort: "low", appendSystemPrompt: "Keep every reply under ten words." }

const check: (cond: boolean, message: string) => asserts cond = (cond, message) => {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`)
}

const recPath = (name: string) => `${ROOT}/rec/${name}.jsonl`

const agentLayer = (name: string, options: AntigravityAgent.AntigravityAgentOptions = {}) =>
  AntigravityAgent.layer(options).pipe(
    Layer.provide(AntigravityAcp.layer({ record: recPath(name) })),
    Layer.provide(NodeServices.layer)
  )

const sanitize = (text: string) =>
  text
    .replaceAll(process.env.HOME ?? "/home/nobody", "/home/user")
    .replace(/"email":"[^"]*"/g, "\"email\":\"user@example.com\"")

const saveFixture = (name: string, text = readFileSync(recPath(name), "utf8")) => {
  if (!recording) return
  mkdirSync(FIXTURES, { recursive: true })
  writeFileSync(`${FIXTURES}${name}.jsonl`, sanitize(text))
}

const collect = (session: AgentSession) =>
  Effect.gen(function*() {
    const events: Array<AgentEvent> = []
    const ready = yield* Deferred.make<void>()
    yield* session.events.pipe(
      Stream.runForEach((e) =>
        Effect.sync(() => events.push(e)).pipe(Effect.andThen(Deferred.succeed(ready, undefined)))
      ),
      Effect.ignore,
      Effect.forkScoped
    )
    yield* Deferred.await(ready)
    return events
  })

const waitFor = <A extends AgentEvent>(events: Array<AgentEvent>, pred: (e: AgentEvent) => e is A, timeout = 120) =>
  Effect.gen(function*() {
    for (let i = 0; i < timeout * 20; i++) {
      const hit = events.find(pred)
      if (hit !== undefined) return hit
      yield* Effect.sleep(Duration.millis(50))
    }
    return yield* Effect.die(new Error("timed out waiting for event"))
  })

const is = <T extends AgentEvent["_tag"]>(tag: T) => (e: AgentEvent): e is Extract<AgentEvent, { _tag: T }> =>
  e._tag === tag

const scenarios: ReadonlyArray<
  readonly [string, Effect.Effect<void, AgentError | SessionError | SessionNotFound | TurnFailure>]
> = [
  [
    "simple",
    Effect.scoped(
      Effect.gen(function*() {
        const agent = yield* Agent
        const session = yield* agent.open(base)
        const events = yield* collect(session)
        const res = yield* session.turn("Reply with just the word: pong")
        check(res.finalText.toLowerCase().includes("pong"), `expected pong, got ${res.finalText}`)
        yield* waitFor(events, is("TurnEnded"))
        yield* session.end
      })
    ).pipe(
      Effect.provide(agentLayer("simple")),
      Effect.tap(() => Effect.sync(() => saveFixture("simple")))
    )
  ],
  [
    "tool",
    Effect.scoped(
      Effect.gen(function*() {
        const agent = yield* Agent
        const session = yield* agent.open(base)
        const events = yield* collect(session)
        yield* session.turn("Run the shell command `echo hello` and reply with its output.")
        yield* waitFor(events, is("TurnEnded"))
        check(events.some(is("ToolCall")), "expected ToolCall")
        check(events.some(is("ToolResult")), "expected ToolResult")
        yield* session.end
      })
    ).pipe(
      Effect.provide(agentLayer("tool")),
      Effect.tap(() => Effect.sync(() => saveFixture("tool")))
    )
  ],
  [
    "status",
    Effect.gen(function*() {
      const status = yield* (yield* Agent).status()
      check(status.provider === "antigravity", `unexpected provider ${status.provider}`)
    }).pipe(
      Effect.provide(agentLayer("status")),
      Effect.tap(() => Effect.sync(() => saveFixture("status")))
    )
  ],
  [
    "resume-missing",
    Effect.scoped(
      Effect.gen(function*() {
        const missingId = SessionId.make("00000000-0000-4000-8000-000000000000")
        const exit = yield* (yield* Agent).open({ ...base, resume: missingId }).pipe(Effect.exit)
        const failure = Exit.isFailure(exit) ? exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined) : undefined
        check(
          failure?._tag === "SessionNotFound" && failure.sessionId === missingId,
          `expected SessionNotFound(${missingId}), got ${failure?._tag ?? exit._tag}`
        )
      })
    ).pipe(
      Effect.provide(agentLayer("resume-missing")),
      Effect.tap(() => Effect.sync(() => saveFixture("resume-missing")))
    )
  ]
]

const run = Effect.forEach(
  scenarios.filter(([name]) => only.length === 0 || only.includes(name)),
  ([name, eff]) =>
    Effect.gen(function*() {
      console.log(`→ ${name}`)
      yield* eff
      console.log(`✓ ${name}`)
    }),
  { concurrency: 1, discard: true }
)

await Effect.runPromise(run)
