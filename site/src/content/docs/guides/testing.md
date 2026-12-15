---
title: "Testing"
description: "Test code that uses effect-agent against recorded sessions, with no agent running."
sidebar:
  order: 8
---

## Record a session

Run your program once against the real CLI, with `record` on the transport.

```ts
const Recording = ClaudeAgent.layer().pipe(
  Layer.provide(ClaudeSdk.layer({
    record: "test/fixtures/fix-issue.jsonl"
  })),
  Layer.provide(NodeServices.layer)
)
```

For Codex and Antigravity, `CodexAppServer.layer({ record })` and
`AntigravityAcp.layer({ record })` do the same. Each connection starts the file afresh,
except one that opens while another is recording (a `status` call during a session, say):
that one isn't recorded.

## Replay it in a test

Swap the transport for a replay. The real event mapping runs, but no process starts, so
the test is fast and free.

```ts
import { NodeServices } from "@effect/platform-node"
import { it } from "@effect/vitest"
import { ClaudeReplay } from "@jpowersdev/effect-agent/claude"

const Replay = ClaudeAgent.layer().pipe(
  Layer.provide(ClaudeReplay.layerFile("test/fixtures/fix-issue.jsonl")),
  Layer.provide(NodeServices.layer)
)

it.effect("replies on the issue", () =>
  Effect.gen(function*() {
    yield* work(issue)
    expect(replies).toHaveLength(1)
  }).pipe(Effect.provide(Replay)))
```

For Codex, use `CodexReplay.layer(recordingText)` or `CodexReplay.layerFile(path)`; for Antigravity, use
`AntigravityReplay.layer(recordingText)` or `AntigravityReplay.layerFile(path)`. The
program has to make the calls it made while recording. If it doesn't, the replay fails
with `replay_diverged`.

## Test your hooks

A Claude recording includes each hook call. The replay calls your session's hooks at
the same points, with the inputs the CLI sent, and reports what they returned.

```ts
const answers: Array<ReadonlyArray<unknown>> = []

const Replay = ClaudeAgent.layer().pipe(
  Layer.provide(
    ClaudeReplay.layerFile("test/fixtures/fix-issue.jsonl", {
      onHook: (call) => answers.push(call.outputs)
    })
  ),
  Layer.provide(NodeServices.layer)
)
```

The model's replies come from the recording, so they don't change with your hooks.

Codex and Antigravity replays run no commands, so they never call your hooks. Test those by
calling them directly, or with a real `codex` or `agy`.

## Work on effect-agent itself

```sh
pnpm typecheck && pnpm test
EFFECT_AGENT_TEST_HOST=bun pnpm test  # session hosts under Bun instead of Node

# Against the real CLIs (costs a little)
node scripts/live-claude.ts
node scripts/live-codex.ts
node scripts/live-antigravity.ts

pnpm build
```

To take a new Claude Code or Codex release, follow
[UPGRADING.md](https://github.com/jpowersdev/effect-agent/blob/main/UPGRADING.md).
