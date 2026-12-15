---
title: "Sessions"
description: "Give an agent work, steer it while it runs, and pick it up later."
sidebar:
  order: 2
---

A session is one agent process working in one directory. It stays open until the scope
it was opened in closes, so you can keep giving it work.

## Run a task

`turn` sends a message and waits for the turn it starts to end.

```ts
const agent = yield* Agent
const session = yield* agent.open({ cwd: "/path/to/repo" })

const result = yield* session.turn("Fix the failing test")
yield* Effect.log(result.finalText)
```

If the turn fails, `turn` fails with a typed error. See
[Events and endings](../events-and-endings/).

## Add to a turn while it runs

`steer` delivers a message into the running turn, at its next tool boundary. If that
turn ends first, the message starts a new one.

```ts
yield* session.send("Upgrade the project to Effect 4")

// Later, when the user adds something
const steered = yield* session.steer("Leave the docs folder alone")
// { _tag: "Landed", turnId, messageId } or { _tag: "StartedNewTurn", ... }
```

## Queue the next task

`send` returns once the message is accepted. If a turn is running, the message waits
for it to end.

```ts
yield* session.send("Fix the lint errors")
yield* session.send("Then update the changelog") // runs after the first turn
```

## Stop a turn

`interrupt` ends the running turn with `Interrupted`. The session stays open.

```ts
yield* session.interrupt
yield* session.send("Try a smaller change instead")
```

## Finish

Closing the scope stops the agent right away, along with every process it started.
`end` lets queued messages run first.

```ts
yield* session.end // finish the queue, then exit
```

## Give it standing instructions

`appendSystemPrompt` is added to the provider's default system prompt. It doesn't
replace it.

```ts
agent.open({
  cwd,
  model: "claude-sonnet-5-5",
  effort: "high",
  appendSystemPrompt: "Commit when the tests pass. Never push."
})
```

## Get an answer as data

Give the session a JSON Schema as `outputSchema`. Every turn then answers in it: a turn
that succeeds has the answer, parsed, as `structured`, and `finalText` is the same
answer as JSON text.

```ts
const session = yield* agent.open({
  cwd,
  outputSchema: {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["page", "ignore"] },
      reason: { type: "string" }
    },
    required: ["verdict", "reason"],
    additionalProperties: false
  }
})
const { structured } = yield* session.turn("Triage the alert in alert.json.")
const triage = yield* Schema.decodeUnknownEffect(Triage)(structured)
```

The provider holds the model to the schema, and `structured` is whatever JSON came back:
decode it with your own Schema to get a type. A turn that ends without an answer in the
schema fails with `StructuredOutputFailed`; what the turn did before that stands.

The schema belongs to the session, not to a turn. Claude Code takes it when it starts
and can't change it afterwards, so Codex, which could take a different one each turn, is
given the same one on every turn. It isn't stored with the session either: a resume or a
fork has the schema its own `open` passes, or none. So to ask one conversation for a
different shape, fork it with another `outputSchema`.

Write the schema for both providers: an object at the top, `additionalProperties: false`,
and every property listed in `required`. Codex's API refuses anything looser.
`capabilities.structuredOutput` says whether a provider can.

## Cap what it spends

The turn that crosses the cap fails with `SpendCapReached`. Codex enforces it from
estimated cost, by interrupting the turn.

```ts
agent.open({ cwd, spendCapUsd: 5 })
```

## Run it unattended

Nobody is there to answer questions, so turn off the ask-the-user tools. You can turn
off subagents and named tools too.

```ts
agent.open({
  cwd,
  disable: { askUser: true, subagents: true, tools: ["WebSearch"] }
})
```

Empty or whitespace-only `disable.tools` entries fail `open` on every provider. On Codex
and Antigravity, `disable.tools` takes exact provider-native names matching
`[A-Za-z0-9_.:/-]+`, and `open` fails for a pattern such as a glob or `Bash(git push:*)`.
To refuse calls by their arguments, use `hooks.beforeTool` with `refuseTool` (below), or
see [Controlling tools](../controlling-tools/) for the full picture across providers.

Sessions run with permission checks off unless the provider layer says otherwise
(`ClaudeAgent.Options.permissionMode`, `CodexAgent.Options.sandbox`,
`AntigravityAgent.Options.permissionMode`). Without `mcp` (below), sessions load only their
own `mcpServers`: no user-configured servers, no claude.ai connectors, and no ChatGPT apps.
Codex is an exception because it still loads servers from `config.toml` (see
[How Codex differs](../providers/#how-codex-differs)).

## Let it use the machine's MCP servers

`mcp` lets a session use the MCP servers and claude.ai connectors already set up on the
machine, limited by globs. Each call to an MCP tool is checked in the session's own
process before it reaches the server, permissions bypassed or not, and refused unless its
name matches an `allow` glob and no `deny` glob.

```ts
agent.open({
  cwd,
  mcp: {
    allow: [
      "claude_ai_Slack/slack_{read,search}_*",
      "claude_ai_Notion/notion-{search,fetch}"
    ],
    deny: ["*/*{send,reply,delete,trash}*"]
  }
})
```

Globs are matched against `server/tool`: the provider's `mcp__<server>__<tool>`, split at
the first `__`. A claude.ai connector's server is `claude_ai_<Name>`, as
`claude_ai_Slack` or `claude_ai_Google_Calendar`, and characters outside `[A-Za-z0-9_-]`
are already `_`. The globs are `effect/Glob`'s, so `*` stays within the server or the tool,
and `{a,b}` is either.

- A refused call reaches the model as the tool's result, with the reason ("is not in
  mcp.allow", or "matches mcp.deny pattern …"). The model may still see the tool.
- `allow: []` loads the servers, but nothing can be called.
- A name with a second `__`, which could belong to another server, must pass under every
  reading: `mcp__a__b__c` is checked as both `a/b__c` and `a__b/c`.
- Reading MCP resources is always refused, because those tools name the server in their
  input.
- Built-in tools are unaffected. `disable.tools` governs those.
- On Codex the check is a hook, so it costs what `disable.askUser` does, and `open` fails
  where hooks can't run. claude.ai connectors are Claude's; ChatGPT apps stay off.

## Set its environment

`env` is applied over your process's environment. `undefined` removes a variable.

```ts
agent.open({
  cwd,
  env: { GIT_PAGER: "cat", NODE_OPTIONS: undefined }
})
```

Variables that tell an agent it's nested, such as `CLAUDECODE`, are always removed.
Codex sessions also drop Claude Code's login token, `CLAUDE_CODE_OAUTH_TOKEN`: Codex
passes its environment to every command it runs. Set it in `env` to keep it.

## Store the options, or send them elsewhere

`SessionSettings` is `SessionOptions` without `hooks`, as a `Schema`. Durations encode as
milliseconds and an `undefined` env value as `null`, so the result is plain JSON.

```ts
const json = yield* Schema.encodeEffect(Schema.fromJsonString(SessionSettings))(
  toSessionSettings(options)
)
```

## Keep it going until the tests pass

A `beforeStop` hook runs when the agent is about to end its turn. Returning text keeps
the turn going, with that text added to its context.

```ts
agent.open({
  cwd,
  hooks: {
    beforeStop: () =>
      testsPass.pipe(
        Effect.map((ok) => (ok ? Option.none() : Option.some("The tests still fail.")))
      )
  }
})
```

Hooks run inside the agent's tool loop, so keep them fast. A hook that fails adds
nothing. They run even if the user has turned their own hooks off.

`beforeStop` and `afterTool` need `capabilities.hooks`. Antigravity does not support them,
so `open` fails if they are passed.

## Remind it of a rule

`beforeTool` runs before each tool call, and can add a note the model sees with it.

```ts
const beforeTool = (call: ToolHookInput) =>
  Effect.succeed(
    call.name === "Bash" ? Option.some("Use pnpm, not npm.") : Option.none()
  )
```

Context injection also needs `capabilities.hooks`. On Antigravity, nonempty text returned
from `beforeTool` is ignored with a warning in the log.

## Refuse a tool call

`beforeTool` can return `refuseTool(reason)` instead: the tool doesn't run, and the model
gets the reason as its result. It holds with permissions bypassed, for built-in tools
(Claude's Bash and Write, Codex's commands and `apply_patch`, Antigravity's `run_command`
and `write_file`) and MCP tools alike.

```ts
const beforeTool = (_call: ToolHookInput) =>
  Ref.get(paused).pipe(
    Effect.map((
      on
    ) => (on ? refuseTool("The board is paused; stop here.") : Option.none()))
  )
```

A refusal fails open: a hook that fails or times out, or on a detached session has no
client to answer it, refuses nothing. It stops a call before it starts; a command that's
already running, in the background too, runs on. `capabilities.refuseTool` says whether
a session can refuse. A host from a release before 0.7.0 can't, and adds the reason as a
note instead, while the tool runs.

## Continue an earlier session

Pass the session id to `resume`. It fails with `SessionNotFound` if the provider has no
record of it.

```ts
yield* store.save(session.sessionId)

// Later, in another process
const session = yield* agent.open({ cwd, resume: yield* store.load })
```

## Fork an earlier session

With `resume`, `fork: true` goes on with a copy of that session under a new id. The
session it copied is not written to, so you can resume it later, fork it again, or fork
it several times at once. `session.sessionId` and `SessionStarted` report the new id.

```ts
const base = yield* store.load
const attempt = yield* agent.open({ cwd, resume: base, fork: true })
// attempt.sessionId !== base
```

`fork` without `resume` fails `open` with an `AgentError`: there is nothing to copy. A
session the provider has no record of fails with `SessionNotFound`, naming the session
you asked to fork. `capabilities.fork` says whether a provider can.

## Read an earlier session

`history` returns a stored session's messages, tool calls and turn endings as events.
It doesn't start an agent.

```ts
const past = yield* agent.history(sessionId, {
  cwd
})
const prompts = past.filter((event) => event._tag === "UserMessage")
```
