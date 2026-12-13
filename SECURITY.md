# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `@jpowersdev/effect-agent` (such as path traversal, credential leakage in transport recordings or event logs, privilege/sandbox bypass in hook or MCP enforcement, or unsafe process signaling), please **do not** open a public GitHub issue.

Instead, report it privately via GitHub Security Advisories:

https://github.com/jpowersdev/effect-agent/security/advisories/new

Include reproduction steps, affected versions, and impact. Reports will be acknowledged as promptly as possible, and fixes will be released before public disclosure.

## Security Model Notes

- **Subprocess execution:** By default, agent sessions run with non-interactive permissions (`bypassPermissions` on Claude/Antigravity, `danger-full-access` on Codex) so automated workflows do not hang waiting for prompts. Configure provider sandboxes (`CodexAgent.Options.sandbox`, `AntigravityAgent.Options.sandbox`, `ClaudeAgent.Options.permissionMode`) and/or a cgroup/container `Launcher` when running untrusted prompts or repositories.
- **Local files & sockets:** Host directories (`0o700`), event logs (`0o600`), and transport recordings (`0o600`) are restricted to the current user, and MCP server headers/environment variables are redacted before transport recordings are written.
- **Session IDs:** Detached host lookups validate `SessionId` as a single path-safe filename component before reading, locking, creating, or deleting files.
