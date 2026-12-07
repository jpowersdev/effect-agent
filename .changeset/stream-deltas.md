---
"@jpowersdev/effect-agent": minor
---

Add `RunOptions.stream`, and two events it turns on: `TextDelta`, a piece of the answer as the model writes it, and `ThinkingDelta`, a piece of its reasoning. Each has `turnId`, `key` (the block it belongs to), `text` (the new piece only) and `raw`. The deltas with one `key`, joined in order, are one block, and the whole block still follows as the `Text` event, which now has that `key` too, so a consumer can replace what the deltas built with it. Open a session with `stream: { text: true, thinking: true }`, or either one.

It is off by default: there is an event for every few words, and without `stream` the same frames are `Heartbeat`s at most once a second, as before. On Claude it sets the SDK's `includePartialMessages` and maps `stream_event` frames (`text_delta`, `thinking_delta`, and text a block starts with). On Codex it maps `item/agentMessage/delta`, `item/reasoning/summaryTextDelta` and `item/reasoning/textDelta`, which were heartbeats. `capabilities.stream` says whether a provider can. Detached sessions stream too; a host from a release before 0.11.0 ignores `stream` and sends only the `Text`.

If you match on every `AgentEvent` exhaustively, add cases for `TextDelta` and `ThinkingDelta`. They only occur on sessions opened with `stream`.
