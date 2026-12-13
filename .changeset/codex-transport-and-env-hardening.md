---
"@jpowersdev/effect-agent": patch
---

Harden Codex transport, pagination, status, recordings, and layer env:

- Settle pending requests, incoming streams, and exit signals cleanly when the stdout reader fails or the connection scope closes in `CodexAppServer`, and bound the `--version` probe to 10s.
- Redact MCP server `http_headers` and `env` values when writing `CodexAppServer` recordings.
- Fail `CodexAgent.history` on pagination cursor cycles or exceeding 10,000 pages instead of returning partial history, and only swallow `-32600` errors on `account/rateLimits/read`.
- Key the Codex hook trust cache by `CODEX_HOME`, use `os.tmpdir()` for status queries, preserve `null` `capUsd` on `sessionBudgetExceeded`, normalize `ToolCall.summary` to a single line, and add `CodexAgentOptions.env`.
