---
title: "Providers"
description: "Run sessions on Claude Code, Codex, or Antigravity, and switch between them."
sidebar:
  order: 1
---

Your program asks for `Agent`. Which agent runs is decided by the layer you provide.

## Use Claude Code

The Claude layer runs Claude Code through the Agent SDK, which bundles the CLI. Sessions
use whatever account `claude` is signed in to. The layer reads session files through your
platform's services.

```ts
import { NodeServices } from "@effect/platform-node"
import { ClaudeAgent, ClaudeSdk } from "@jpowersdev/effect-agent/claude"

const Claude = ClaudeAgent.layer().pipe(
  Layer.provide(ClaudeSdk.layer()),
  Layer.provide(NodeServices.layer)
)

program.pipe(Effect.provide(Claude))
```

## Use Codex

Codex sessions each start a `codex app-server` process, so the layer needs your
platform's services. Codex reports tokens but not cost; `CodexAgent` ships default token
prices (`CodexAgent.CodexPricing`) to estimate cost and enforce `spendCapUsd`, which you
can override with `Layer.succeed(CodexAgent.CodexPricing, table)`.

```ts
import { NodeServices } from "@effect/platform-node"
import { CodexAgent, CodexAppServer } from "@jpowersdev/effect-agent/codex"

const Codex = CodexAgent.layer().pipe(
  Layer.provide(CodexAppServer.layer()),
  Layer.provide(NodeServices.layer)
)
```

## Use Antigravity

Antigravity sessions each start an `agy acp` process (ACP v1 over stdio) using the `agy`
CLI on `PATH` (or `agyPath` on `AntigravityAcp.layer`). Sessions reuse cached `agy`
sign-in credentials automatically, or authenticate via `GEMINI_API_KEY` or
`GOOGLE_CLOUD_PROJECT` when set in the environment. When ACP doesn't report USD cost,
`AntigravityAgent` estimates it from `AntigravityAgent.AntigravityPricing`.

```ts
import { NodeServices } from "@effect/platform-node"
import { AntigravityAcp, AntigravityAgent } from "@jpowersdev/effect-agent/antigravity"

const Antigravity = AntigravityAgent.layer().pipe(
  Layer.provide(AntigravityAcp.layer()),
  Layer.provide(NodeServices.layer)
)
```

## Pick one at startup

All three layers provide the same `Agent` service, so the choice can come from config.

```ts
const Provider = process.env.AGENT === "codex"
  ? Codex
  : process.env.AGENT === "antigravity"
  ? Antigravity
  : Claude

program.pipe(
  Effect.provide(Provider),
  NodeRuntime.runMain
)
```

## Check what the provider can do

The providers don't support the same options. Ask `capabilities` instead of checking the
provider's name.

```ts
const capabilities = yield* agent.capabilities
// { provider: "antigravity", version: "1.5.29", steer: true, cost: "estimated", ... }

const session = yield* agent.open(
  capabilities.spendCap !== "none" ? { cwd, spendCapUsd: 5 } : { cwd }
)
```

## What each supports

|                                           | Claude                              | Codex                                                                | Antigravity                                                                                                                                                                                           |
| ----------------------------------------- | ----------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Steer into the running turn               | ✅ at the next tool boundary        | ✅ `turn/steer`                                                      | ✅ concurrent `session/prompt`                                                                                                                                                                        |
| Resume, history                           | ✅                                  | ✅                                                                   | ✅ `session/resume`, `session/load`                                                                                                                                                                   |
| Fork (`resume` + `fork: true`)            | ✅                                  | ✅ `thread/fork`                                                     | ✅ `session/fork` (where the installed `agy` supports it)                                                                                                                                             |
| Structured output                         | ✅ fixed at session open            | ✅ per-turn OpenAI strict schema                                     | ❌ unsupported (`open` fails if `outputSchema` is passed)                                                                                                                                             |
| Streaming (`TextDelta` / `ThinkingDelta`) | ✅                                  | ✅                                                                   | ✅                                                                                                                                                                                                    |
| Cost                                      | ✅ reported                         | 🟡 estimated from `CodexPricing`                                     | 🟡 reported if ACP sends USD `cost`, else estimated from `AntigravityPricing`                                                                                                                         |
| Spend cap                                 | ✅ native (`maxBudgetUsd`)          | 🟡 estimated, enforced by interrupting                               | 🟡 reported or estimated, enforced via `session/cancel`                                                                                                                                               |
| Hooks (`SessionOptions.hooks`)            | ✅ also detached                    | ✅ also detached, via command hooks                                  | 🟡 `beforeTool` refusals (`refuseTool`) via `PreToolUse`, also detached (`capabilities.refuseTool: true`); `afterTool`, `beforeStop`, and context injection unsupported (`capabilities.hooks: false`) |
| `disable.askUser`                         | ✅                                  | ✅ refused when called, on models that have an asynchronous ask tool | ✅ refused via `PreToolUse` hook (`ask_question`)                                                                                                                                                     |
| `disable.subagents`                       | ✅                                  | ✅ refused when called                                               | ✅ refused via `PreToolUse` hook (`invoke_subagent`, `swarm`, etc.)                                                                                                                                   |
| `disable.tools`                           | ✅ any tool                         | ✅ any tool, by exact name: removed, or refused when called          | ✅ any tool, by exact name: refused via `PreToolUse` hook                                                                                                                                             |
| `mcp`                                     | ✅ servers and claude.ai connectors | ✅ servers in Codex's config, checked by a hook                      | ✅ servers in `~/.gemini/config/mcp_config.json`, isolated via `--gemini-dir`                                                                                                                         |
| `mcpServers`                              | ✅ HTTP and stdio                   | ✅ HTTP and stdio (`[A-Za-z0-9_]` names)                             | ✅ HTTP and stdio via ACP `session/new` (`[A-Za-z0-9_-]` names)                                                                                                                                       |
| Background tasks off                      | ✅ `backgroundTasks: false`         | ❌ no option                                                         | ❌ no option                                                                                                                                                                                          |
| Account `status`                          | ✅                                  | ✅                                                                   | ✅ auth check via `agy acp` + quota windows via `agy usage --json` (v1.5.22+)                                                                                                                         |

## How Antigravity differs

- **Transport & auth.** Speaks ACP v1 over stdio with `agy acp` (verified on `initialize`).
  Reuses cached `agy` sign-in credentials automatically, and auto-authenticates via
  `GEMINI_API_KEY` or `GOOGLE_CLOUD_PROJECT` when set in the environment.
- **Session isolation via `--gemini-dir`.** Each session runs with a scoped temporary
  `--gemini-dir` whose `antigravity-cli` directory symlinks to `~/.gemini/antigravity-cli`
  (so auth and saved conversations persist), whose `config/mcp_config.json` is empty unless
  `mcp` is set, and whose `config/hooks.json` installs `PreToolUse` hooks that hard-refuse
  `disable.*` tools and fail-closed-check every MCP call (`call_mcp_tool` and eager
  `mcp_<server>_<tool>`). `beforeTool` receives Antigravity's native tool names and
  arguments (including `call_mcp_tool`). Emitted MCP `ToolCall` events are normalized to
  `mcp__<server>__<tool>` when the server is known unambiguously.
- **Model & effort selection.** Accepts either a base model id (`gemini-4-neon`, set via
  `session/set_config_option`) or a combined slug (`gemini-4-neon-high`, set via
  `session/set_model`), and maps `effort` to `thought_level`.
- **Hooks only refuse.** `hooks.beforeTool` can refuse a call with `refuseTool(...)`,
  locally and on detached sessions, and the refusal holds under
  `--dangerously-skip-permissions`. Like all hooks it fails open. Each `beforeTool` call
  starts a short-lived process of your runtime (node or bun) and makes a socket round trip;
  a detached session pays this on every tool call that reaches `beforeTool`, even if it
  never uses hooks, because the host registers `beforeTool` so that a client can attach
  later and answer it. Antigravity's
  `PreToolUse` cannot add context, so nonempty text returned from `beforeTool` is ignored
  with a warning. `open` and `attach` fail with `hooks.afterTool` or `hooks.beforeStop`. So
  `capabilities.refuseTool` is `true` and `capabilities.hooks` is `false`.
- **No structured output.** `agy acp` has no JSON-schema output API, so `open` fails with
  `AgentError` if `outputSchema` is passed.
- **Permissions & sandbox.** Defaults to `permissionMode: "bypassPermissions"`
  (`--dangerously-skip-permissions`); set `permissionMode: "dontAsk"` to decline prompts,
  and `sandbox: true` (`--sandbox`) or `mode` (`"default" | "accept-edits" | "auto" | "plan"`)
  on `AntigravityAgent.layer(...)`.

## How Codex differs

Codex runs hooks as commands, so a session with hooks or refused tools costs more than
one without, and `disable.askUser`, `disable.subagents` and `mcp` always refuse tools. The first
`open` per layer starts an extra `codex app-server`, and each hook call starts a short-lived
process of your runtime. `open` fails if Codex won't run the hooks, rather than running
without them.

A detached session pays this even if it never uses hooks. Each host has its own layer, so
every `open` starts the extra `codex app-server`. All three hooks are registered so that a
client can answer them later, so every tool call starts two of those processes, about 20 ms
each on Node.

- A tool that's refused rather than removed is still visible to the model, which gets the
  refusal as the tool's result. Subagent tools usually work this way, because current
  models select them regardless of Codex's switches. So does `request_user_input_async`,
  which the gpt-6 family's catalog entries add and no switch removes. The session's
  instructions also tell the model not to use either.
- Hooks see Codex's tool names, such as `Bash` and `apply_patch`.
- Codex 0.162.1 loads the MCP servers in its `config.toml` whatever a session says: it
  ignores `mcp_servers` in thread config and in `-c` flags, even `enabled = false` there.
  Only `enabled = false` in the file stops one. So a Codex session without `mcp` can still
  call them; `mcp: { allow: [] }` refuses every call. ChatGPT apps are turned off either way.
- Codex runs no hooks for hosted tools like web search, or after a failed `apply_patch`.
  `isError` is only set for shell commands.
- Turning hooks off in config works as on Claude: your own hooks stop, managed ones still
  run, and a session's `hooks` and `disable` keep working. A managed policy that stops
  hooks is different. Claude still runs a session's hooks; on Codex, `open` fails when a
  session needs them, which any `disable.askUser`, `disable.subagents` or `mcp` does. It also
  fails if `CodexAgent.layer({ config })` would stop them.
