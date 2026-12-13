---
"@jpowersdev/effect-agent": patch
---

Harden Antigravity lifecycle, environment fallbacks, recordings, and summaries:

- Fix a potential deadlock in `AntigravityAgent` `end` when called while the session is already failing.
- Bound the `AntigravityAcp` `--version` probe to 10s and redact MCP server header and environment values in transport recordings.
- Fall back to `os.homedir()` when `HOME` is unset or empty (preserving explicit `HOME` removal overrides), use `os.tmpdir()` for status probes, and normalize `ToolCall.summary` to a single line.
