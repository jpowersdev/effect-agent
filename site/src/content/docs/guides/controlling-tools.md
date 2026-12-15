---
title: "Controlling tools"
description: "Forbid built-in tools, refuse calls by their arguments, restrict MCP servers, and configure provider permissions."
sidebar:
  order: 3
---

Every session starts with permission prompts off so an unattended run never blocks waiting
for a human. From there, you have four ways to restrict what the agent can run, from static
tool bans down to OS-level sandboxes:

- **`disable`**: forbid ask-user prompts, subagents, or named tools for the whole session.
- **`hooks.beforeTool` + `refuseTool`**: inspect a call's arguments at runtime and refuse it
  with a reason the model sees.
- **`mcp` and `mcpServers`**: control which MCP servers load and which MCP tools can be
  called, fail-closed.
- **Provider layer permissions & sandboxes**: configure `permissionMode` or `sandbox` when
  building the provider layer.

## Forbid built-in tools (`disable`)

Pass `disable` in [`SessionOptions`](../../api/core/agent/#sessionoptions-interface) to turn
off interactive prompts, subagents, or specific provider-native tools:

```ts
agent.open({
  cwd,
  disable: {
    askUser: true,
    subagents: true,
    tools: ["WebSearch"]
  }
})
```

How each provider enforces `disable.tools`:

- **Claude**: removes matching tools via `disallowedTools`. Accepts exact tool names and
  Claude's rule syntax (such as `"Bash(git push:*)"`).
- **Codex**: removes tools that have a per-thread switch (`toolSwitches`, such as
  `web_search` or `shell`) and refuses the rest when called via a `PreToolUse` hook.
- **Antigravity**: refuses disabled tools when called via a `PreToolUse` hook.

Empty or whitespace-only entries in `disable.tools` fail `open` on every provider. On Codex
and Antigravity, `disable.tools` accepts **exact provider-native names only** (matching
`[A-Za-z0-9_.:/-]+`), and `open` fails with `AgentError` for whitespace-padded names, globs
(like `"run_*"`), or Claude-style `Tool(pattern)` entries instead of silently matching
nothing.

## Refuse calls by arguments (`hooks.beforeTool`)

To stop a tool call conditionally — for example, blocking a specific shell command or
pausing work mid-session — pass `hooks.beforeTool` and return `refuseTool(reason)`:

```ts
import { refuseTool, type ToolHookInput } from "@jpowersdev/effect-agent"
import { Effect, Option } from "effect"

const shellTools = new Set(["Bash", "exec_command", "run_command"])

const commandOf = (input: unknown): string => {
  if (typeof input !== "object" || input === null) return ""
  const record = input as Record<string, unknown>
  const cmd = record.command ?? record.cmd ?? record.CommandLine
  return typeof cmd === "string" ? cmd : ""
}

const beforeTool = (call: ToolHookInput) =>
  Effect.succeed(
    shellTools.has(call.name) && /\bgit\s+push\b/.test(commandOf(call.input))
      ? refuseTool("Pushing to a remote is disabled in this session.")
      : Option.none()
  )

const session = yield* agent.open({
  cwd,
  hooks: { beforeTool }
})
```

When `beforeTool` returns `refuseTool(reason)`, the tool does not run and the model gets
`reason` as the tool's result.

- **Works across all three providers.** `capabilities.refuseTool` is `true` on Claude,
  Codex, and Antigravity, locally and on detached sessions, and refusals hold even when
  permissions are bypassed.
- **Native tool names and arguments.** `beforeTool` receives each provider's native tool
  name and arguments (Claude's `Bash` / `Write`, Codex's `Bash` / `apply_patch`,
  Antigravity's `run_command` / `write_file` / `call_mcp_tool`).
- **Antigravity is refusal-only.** On Antigravity, `capabilities.refuseTool` is `true` and
  `capabilities.hooks` is `false`: `open` and `attach` fail if `hooks.afterTool` or
  `hooks.beforeStop` are passed, and any nonempty context text returned by `beforeTool` is
  ignored with a warning.
- **Detached sessions.** Every detached session registers the hooks its provider supports
  (`beforeTool` on Antigravity; all three on Claude and Codex), so a client can supply
  `beforeTool` at `open` or later through `attach`. See [Reattach](../reattach/).

### Refusal hooks fail open

`beforeTool` is an advisory guardrail, not a security boundary:

- A hook that fails, defects, times out, or (on a detached session) has no attached client
  refuses nothing and lets the call proceed.
- Inspecting shell command strings catches ordinary mistakes, not indirect execution via
  scripts, aliases, or alternative clients.

When a restriction must hold unconditionally (for example, preventing pushes to a git
remote or writes outside a workspace), enforce it in the execution environment: withhold
write-capable credentials, run inside an OS sandbox, or delegate sensitive operations to a
trusted host tool.

## Restrict MCP servers (`mcp` and `mcpServers`)

Without `mcp`, a session loads only its own `mcpServers` — no user-configured MCP servers,
no claude.ai connectors, and no ChatGPT apps. The one exception is Codex, which still loads
servers from `config.toml`; pass `mcp: { allow: [] }` to refuse every call to them.

With `mcp`, every call to an MCP tool is checked **fail-closed** before it reaches the
server, permissions bypassed or not:

```ts
agent.open({
  cwd,
  mcp: {
    allow: ["github/get_*", "github/list_*"],
    deny: ["*/*{delete,push,create}*"]
  }
})
```

- Globs match `server/tool` (split at the first `__` of `mcp__<server>__<tool>`).
- MCP resource-reading tools are always refused when `mcp` is set, because they name the
  server in their arguments rather than the tool name.
- On Codex and Antigravity, the MCP check runs through a fail-closed hook relay with a
  10-second internal deadline: if the relay is unreachable or hangs, the call is refused
  rather than failing open.

See [Sessions](../sessions/#let-it-use-the-machines-mcp-servers) for the full glob rules.

## Provider permissions and sandboxes

`SessionOptions` controls per-session tool bans, hooks, and MCP policy. OS sandboxes and
CLI permission modes live on each provider's layer options instead:

| Provider    | Layer options                                                                           | Default                                                 | Tighter headless setup                                                                                                              |
| ----------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Claude      | [`ClaudeAgent.Options`](../../api/claude/claudeagent/#options-interface)                | `permissionMode: "bypassPermissions"`                   | `permissionMode: "dontAsk"` with `allowedTools` (e.g. `Read`, `Bash(git status:*)`, `mcp__srv__*`), or `permissionMode: "settings"` |
| Codex       | [`CodexAgent.Options`](../../api/codex/codexagent/#options-interface)                   | No sandbox (`danger-full-access`), approvals `"never"`  | `sandbox: { mode: "workspace-write" \| "read-only", mcpServerTools: "approve" }`                                                    |
| Antigravity | [`AntigravityAgent.Options`](../../api/antigravity/antigravityagent/#options-interface) | `permissionMode: "bypassPermissions"`, `sandbox: false` | `permissionMode: "dontAsk"` (declines unapproved prompts), `sandbox: true`, optional `mode`                                         |

See [Providers](../providers/) for the full feature matrix and per-provider nuances.
