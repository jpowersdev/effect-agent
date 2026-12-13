/**
 * `SessionOptions.stream` on the real `claude` and `codex`, against local
 * stand-ins for the model that write their answer in two pieces: free and
 * offline, with throwaway config. A session that asks for text deltas gets
 * each piece and then the whole `Text`; one that doesn't gets only the
 * `Text`. Skipped for Codex where there is no `codex`; Claude's CLI comes
 * with the SDK.
 */
import { NodeServices } from "@effect/platform-node"
import { afterAll, describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, type Scope, Stream } from "effect"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Agent, type SessionOptions } from "../src/Agent.ts"
import { ClaudeAgent, ClaudeSdk } from "../src/claude/index.ts"
import { CodexAgent, CodexAppServer } from "../src/codex/index.ts"
import { DetachedAgent } from "../src/host/index.ts"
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
}

const dirs = () => {
  const root = mkdtempSync(join(tmpRoot, "ea-str-"))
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
    )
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
      .pipe(Layer.provide(NodeServices.layer))
  }
})

const providers = [
  { name: "claude", world: claude, skip: false },
  { name: "codex", world: codex, skip: !hasCodex }
] as const

/** One turn on a session opened with `options`: its text events, in order. */
const turn = (options: SessionOptions) =>
  Effect.gen(function*() {
    const session = yield* (yield* Agent).open(options)
    const events = yield* session.subscribe
    const collected = yield* events.pipe(Stream.runCollect, Effect.forkScoped)
    const outcome = yield* session.turn("go")
    yield* session.end
    const all = yield* Fiber.join(collected)
    return {
      outcome,
      text: all.flatMap((
        event
      ) => (event._tag === "TextDelta" || event._tag === "Text" || event._tag === "ThinkingDelta" ? [event] : []))
    }
  }).pipe(Effect.scoped)

describe.each(providers)("$name", (provider) => {
  it.live.skipIf(provider.skip)(
    "stream.text reports each piece of the answer under one key, then the whole Text",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        const { outcome, text } = yield* turn(w.run({ stream: { text: true } })).pipe(Effect.provide(w.layer))
        expect(text.map((event) => [event._tag, event.text])).toEqual([
          ["TextDelta", "do"],
          ["TextDelta", "ne"],
          ["Text", "done"]
        ])
        // The deltas and the whole Text they wrote share one key.
        const keys = new Set(text.map((event) => event.key))
        expect(keys.size).toBe(1)
        expect(keys.has(undefined)).toBe(false)
        expect(text.every((event) => event.turnId === outcome.turnId)).toBe(true)
        expect(outcome.finalText).toBe("done")
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "without stream there are no deltas, only the Text",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        const plain = yield* turn(w.run()).pipe(Effect.provide(w.layer))
        expect(plain.text.map((event) => [event._tag, event.text])).toEqual([["Text", "done"]])
        // Asking for thinking alone doesn't turn text deltas on.
        const thinking = yield* turn(w.run({ stream: { thinking: true } })).pipe(Effect.provide(w.layer))
        expect(thinking.text.map((event) => [event._tag, event.text])).toEqual([["Text", "done"]])
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "a session host streams too",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        const { text } = yield* turn(w.run({ stream: { text: true } })).pipe(Effect.provide(w.detached))
        expect(text.map((event) => [event._tag, event.text])).toEqual([
          ["TextDelta", "do"],
          ["TextDelta", "ne"],
          ["Text", "done"]
        ])
      }).pipe(Effect.scoped),
    timeout
  )
})
