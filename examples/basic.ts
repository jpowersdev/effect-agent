/**
 * Minimal multi-provider example: open a session, stream normalized events
 * while a turn runs, and print the final reply.
 *
 * Run with Node 24+ (from the repo root):
 *
 *   AGENT=claude node examples/basic.ts "Summarize this repository in 2 sentences."
 *   AGENT=codex node examples/basic.ts "Summarize this repository in 2 sentences."
 *   AGENT=antigravity node examples/basic.ts "Summarize this repository in 2 sentences."
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Array as Arr, Config, Console, Effect, Layer, Stream } from "effect"
import { AntigravityAcp, AntigravityAgent } from "../src/antigravity/index.ts" // in your app: "@jpowersdev/effect-agent/antigravity"
import { ClaudeAgent, ClaudeSdk } from "../src/claude/index.ts" // in your app: "@jpowersdev/effect-agent/claude"
import { CodexAgent, CodexAppServer } from "../src/codex/index.ts" // in your app: "@jpowersdev/effect-agent/codex"
import { Agent, type AgentEvent } from "../src/index.ts" // in your app: "@jpowersdev/effect-agent"

const ProviderLayer = Layer.unwrap(
  Effect.gen(function*() {
    const provider = yield* Config.String("AGENT").pipe(Config.withDefault("claude"))
    switch (provider) {
      case "codex":
        return CodexAgent.layer().pipe(Layer.provide(CodexAppServer.layer()), Layer.provide(NodeServices.layer))
      case "antigravity":
        return AntigravityAgent.layer().pipe(Layer.provide(AntigravityAcp.layer()), Layer.provide(NodeServices.layer))
      default:
        return ClaudeAgent.layer().pipe(Layer.provide(ClaudeSdk.layer()), Layer.provide(NodeServices.layer))
    }
  })
)

const logEvent = (event: AgentEvent) => {
  switch (event._tag) {
    case "SessionStarted":
      return Console.log(`[session] ${event.provider} ${event.sessionId} (model: ${event.model ?? "default"})`)
    case "ToolCall":
      return Console.log(`[tool] ${event.name}: ${event.summary}`)
    case "TurnEnded":
      return Console.log(`[done] ${event.outcome._tag}`)
    default:
      return Effect.void
  }
}

const prompt = Arr.join(process.argv.slice(2), " ") || "Reply with one sentence saying hello."

const program = Effect.scoped(
  Effect.gen(function*() {
    const agent = yield* Agent
    const session = yield* agent.open({ cwd: process.cwd(), effort: "low" })
    // Subscribe before sending so no events are missed.
    const events = yield* session.subscribe
    yield* events.pipe(Stream.runForEach(logEvent), Effect.forkScoped)

    const result = yield* session.turn(prompt)
    yield* Console.log(`\n${result.finalText}`)
    yield* session.end
  })
)

program.pipe(Effect.provide(ProviderLayer), NodeRuntime.runMain)
