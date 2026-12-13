/**
 * `SessionOptions.outputSchema` on the real `claude` and `codex`, against local
 * stand-ins for the model: free and offline, with throwaway config. The
 * schema reaches the model, a turn answered in it succeeds with the parsed
 * value, and one that isn't fails `StructuredOutputFailed`. Skipped for Codex
 * where there is no `codex`; Claude's CLI comes with the SDK.
 */
import { NodeServices } from "@effect/platform-node"
import { afterAll, describe, expect, it } from "@effect/vitest"
import { Effect, Layer, type Scope } from "effect"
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

const outputSchema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["page", "ignore"] }, confidence: { type: "number" } },
  required: ["verdict", "confidence"],
  additionalProperties: false
}
const answer = { verdict: "page", confidence: 0.75 }

interface World {
  readonly run: (options?: Partial<SessionOptions>) => SessionOptions
  readonly layer: Layer.Layer<Agent>
  /** The same provider in a session host. */
  readonly detached: Layer.Layer<Agent>
  /** The model's next reply is this answer, the way the provider's model gives one. */
  readonly answer: (value: unknown) => void
  /** Where the provider put the schema in its last request to the model, as JSON text. */
  readonly sentSchema: () => string
}

const dirs = () => {
  const root = mkdtempSync(join(tmpRoot, "ea-out-"))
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
    // Claude Code gives the model a tool to answer with.
    answer: (value) => void mock.script.push({ name: "StructuredOutput", input: value }),
    sentSchema: () => JSON.stringify(mock.requests.at(-1)?.schemas["StructuredOutput"])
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
    // The API holds the model's last message to the schema.
    answer: (value) => void mock.script.push(MockResponses.message(JSON.stringify(value))),
    sentSchema: () => JSON.stringify(mock.requests.at(-1)?.text)
  }
})

const providers = [
  { name: "claude", world: claude, skip: false },
  { name: "codex", world: codex, skip: !hasCodex }
] as const

describe.each(providers)("$name", (provider) => {
  it.live.skipIf(provider.skip)(
    "every turn of a session with outputSchema succeeds with the answer parsed",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open(w.run({ outputSchema }))
          w.answer(answer)
          const first = yield* session.turn("go")
          expect(first.structured).toEqual(answer)
          // The schema itself was sent, not a description of it.
          expect(w.sentSchema()).toContain("\"enum\":[\"page\",\"ignore\"]")
          // The session's, so the next turn is held to it too.
          w.answer({ verdict: "ignore", confidence: 0 })
          const second = yield* session.turn("again")
          expect(second.structured).toEqual({ verdict: "ignore", confidence: 0 })
          yield* session.end
        }).pipe(Effect.provide(w.layer), Effect.scoped)
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "a turn that ends without an answer in the schema fails StructuredOutputFailed",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open(w.run({ outputSchema }))
          // The stand-in says "done", which is no answer on either provider.
          const error = yield* session.turn("go").pipe(Effect.flip)
          expect(error._tag).toBe("StructuredOutputFailed")
          yield* session.end
        }).pipe(Effect.provide(w.layer), Effect.scoped)
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "without outputSchema a turn has no structured",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open(w.run())
          const outcome = yield* session.turn("go")
          expect(outcome).not.toHaveProperty("structured")
          yield* session.end
        }).pipe(Effect.provide(w.layer), Effect.scoped)
      }).pipe(Effect.scoped),
    timeout
  )

  it.live.skipIf(provider.skip)(
    "a session host takes outputSchema, and the answer crosses to the client",
    () =>
      Effect.gen(function*() {
        const w = yield* provider.world
        yield* Effect.gen(function*() {
          const session = yield* (yield* Agent).open(w.run({ outputSchema }))
          w.answer(answer)
          const outcome = yield* session.turn("go")
          expect(outcome.structured).toEqual(answer)
        }).pipe(Effect.provide(w.detached), Effect.scoped)
      }).pipe(Effect.scoped),
    timeout
  )
})
