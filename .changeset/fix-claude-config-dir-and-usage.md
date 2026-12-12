---
"@jpowersdev/effect-agent": patch
---

Keep custom `CLAUDE_CONFIG_DIR` authoritative in `ClaudeAgent.history` and `sessionExists` without falling back to host SDK lookups, and extract `usage.output_tokens_details.thinking_tokens` into `reasoningTokens`.
