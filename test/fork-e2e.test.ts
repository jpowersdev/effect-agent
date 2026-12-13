/**
 * `SessionOptions.fork` on the real `claude` and `codex`, against local stand-ins
 * for the model: free and offline, with throwaway config. A fork goes on with
 * a copy of the session under a new id, and the session it copied is not
 * written to. Skipped for Codex where there is no `codex`; Claude's CLI comes
 * with the SDK.
 */
import { NodeServices } from "@effect/platform-node"
import { afterAll, describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Option, type Scope, Stream } from "effect"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Agent, type SessionOptions } from "../src/Agent.ts"
import { ClaudeAgent, ClaudeSdk } from "../src/claude/index.ts"
import { CodexAgent, CodexAppServer } from "../src/codex/index.ts"
import { DetachedAgent } from "../src/host/index.ts"
import { SessionId } from "../src/index.ts"
import { at } from "./support/fixture.ts"
import { host } from "./support/hostCommand.ts"
import * as MockMessages from "./support/mockMessages.ts"
import * as MockResponses from "./support/mockResponses.ts"
import { tmpRoot } from "./support/node.ts"

const hasCodex = spawnSync("codex", ["--version"]).status === 0
const timeout = 60_000

const roots: Array<string> = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

interface World {
  readonly run: (options?: Partial<SessionOptions>) => SessionOptions
  readonly layer: Layer.Layer<Agent>
  /** The same provider in a session host. */
  readonly detached: Layer.Layer<Agent>
  /** How many messages the model was sent in its last request: a fork's first has the copied session's too. */
  readonly lastRequestSize: () => number
  /** The id the provider itself reports in the frame behind `SessionStarted`. */
  readonly startedId: (raw: unknown) => unknown
  /** A session id of the provider's form that it has no record of. */
  readonly unknownId: string
}

const dirs = () => {
  const root = mkdtempSync(join(tmpRoot, "ea-fork-"))
  roots.push(root)
  const cwd = join(root, "work")
  const home = join(root, "home")
  mkdirSync(cwd)
  mkdirSync(home)
  return { root, cwd, home }
}

const claude: Effect.Effect<World, never, Scope.Scope> = Effect.gen(function*() {
  const mock = yield* MockMessages.make
  const { root, cwd, home } = dirs()
  const env = {
    HOME: root,
    CLAUDE_CONFIG_DIR: home,
    ANTHROPIC_API_KEY: "sk-mock",
    ANTHROPIC_BASE_URL: mock.baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_OAUTH_TOKEN: undefined
  }
  return {
    run: (options = {}) => ({ cwd, env, model: "claude-haiku-5-5", ...options }),
    layer: ClaudeAgent.layer().pipe(Layer.provide(ClaudeSdk.layer()), Layer.provide(NodeServices.layer)),
    detached: DetachedAgent.layer({ host, provider: "claude", dir: join(root, "hosts") }).pipe(
      Layer.provide(NodeServices.layer)
    ),
    lastRequestSize: () => mock.requests.at(-1)?.messages.length ?? 0,
    startedId: (raw) => at(raw, "session_id"),
    unknownId: "00000000-0000-4000-8000-000000000000"
  }
})

const codex: Effect.Effect<World, never, Scope.Scope> = Effect.gen(function*() {
  const mock = yield* MockResponses.make
  const { root, cwd, home } = dirs()
  const env = { HOME: root, CODEX_HOME: home }
  return {
    run: (options = {}) => ({ cwd, env, model: "gpt-5.5", ...options }),
    layer: CodexAgent.layer().pipe(
      Layer.provide(CodexAppServer.layer({ args: mock.args })),
      Layer.provide(NodeServices.layer)
    ),
    detached: DetachedAgent.layer({ host, provider: "codex", codex: { args: mock.args }, dir: join(root, "hosts") })
      .pipe(Layer.provide(NodeServices.layer)),
    lastRequestSize: () => mock.requests.at(-1)?.input.length ?? 0,
    startedId: (raw) => at(raw, "result", "thread", "id"),
    unknownId: "00000000-0000-7000-8000-000000000000"
  }
})

const providers = [
  { name: "claude", world: claude, skip: false },
  { name: "codex", world: codex, skip: !hasCodex }
] as const

/** One turn on a session opened with `options`: its id, where it is stored, and its `SessionStarted`. */
const turn = (options: SessionOptions) =>
  Effect.gen(function*() {
    const session = yield* (yield* Agent).open(options)
    const events = yield* session.subscribe
    const collected = yield* events.pipe(Stream.runCollect, Effect.forkScoped)
    yield* session.turn("go")
    yield* session.end
    const all = yield* Fiber.join(collected)
    const started = all.find((event) => event._tag === "SessionStarted")
    if (started === undefined) return yield* Effect.die("no SessionStarted")
    return { sessionId: session.sessionId, location: Option.getOrUndefined(session.transcriptPath), started }
  }).pipe(Effect.scoped)

describe.each(providers)("$name", (provider) => {
  it.live.skipIf(provider.skip)(
    "a fork goes on with a copy under a new id, and the session it copied is not written to",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        const original = yield* turn(w.run()).pipe(Effect.provide(w.layer))
        const before = original.location !== undefined ? readFileSync(original.location, "utf8") : undefined
        const firstSize = w.lastRequestSize()

        const fork = yield* turn(w.run({ resume: original.sessionId, fork: true })).pipe(Effect.provide(w.layer))
        expect(fork.sessionId).not.toBe(original.sessionId)
        expect(fork.started).toMatchObject({ sessionId: fork.sessionId, resumed: true })
        // The provider's own word for the id, not only the one this library chose.
        expect(w.startedId(fork.started.raw)).toBe(fork.sessionId)
        // The copy has the original's conversation.
        expect(w.lastRequestSize()).toBeGreaterThan(firstSize)
        expect(fork.location).not.toBe(original.location)
        if (original.location !== undefined) expect(readFileSync(original.location, "utf8")).toBe(before)

        // The original is still there to resume, and to fork again.
        const resumed = yield* turn(w.run({ resume: original.sessionId })).pipe(Effect.provide(w.layer))
        expect(resumed.sessionId).toBe(original.sessionId)
        const again = yield* turn(w.run({ resume: original.sessionId, fork: true })).pipe(Effect.provide(w.layer))
        expect(again.sessionId).not.toBe(fork.sessionId)
        expect(again.sessionId).not.toBe(original.sessionId)
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "a session host forks a session another host is running, which a plain resume may not",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        yield* Effect.gen(function*() {
          const agent = yield* Agent
          const running = yield* agent.open(w.run())
          yield* running.turn("go")
          const firstSize = w.lastRequestSize()

          const resumed = yield* agent.open(w.run({ resume: running.sessionId })).pipe(Effect.flip)
          expect(resumed).toMatchObject({ _tag: "AgentError", message: expect.stringMatching(/already running/) })

          const fork = yield* agent.open(w.run({ resume: running.sessionId, fork: true }))
          expect(fork.sessionId).not.toBe(running.sessionId)
          yield* fork.turn("go")
          expect(w.lastRequestSize()).toBeGreaterThan(firstSize)
          // The one it copied is still its own session, and takes another turn.
          const outcome = yield* running.turn("go")
          expect(outcome._tag).toBe("Succeeded")
        }).pipe(Effect.provide(w.detached), Effect.scoped)
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "forking a session the provider has no record of fails SessionNotFound, naming that session",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        const unknown = SessionId.make(w.unknownId)
        const error = yield* turn(w.run({ resume: unknown, fork: true })).pipe(Effect.provide(w.layer), Effect.flip)
        expect(error).toMatchObject({ _tag: "SessionNotFound", sessionId: unknown })
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "fork without resume fails open, before anything starts",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        const error = yield* turn(w.run({ fork: true })).pipe(Effect.provide(w.layer), Effect.flip)
        expect(error).toMatchObject({ _tag: "AgentError", message: expect.stringMatching(/^fork: /) })
      }).pipe(Effect.scoped),
    timeout
  )
})
