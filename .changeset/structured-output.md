---
"@jpowersdev/effect-agent": minor
---

Add `RunOptions.outputSchema`: a JSON Schema every turn of the session answers in. A turn that succeeds carries the parsed answer as `TurnSucceeded.structured` (also on `TurnEnded.outcome`), with `finalText` the same answer as JSON text. A turn that ends without an answer in the schema fails with the new `StructuredOutputFailed`, a member of `TurnFailure`: on Claude when Claude Code gives up asking (`error_max_structured_output_retries`) or lets the turn end without one, on Codex when the final message isn't JSON. The schema is the session's rather than a turn's, because Claude Code takes it once, when it starts (the SDK's `outputFormat`); Codex is sent the same one on every `turn/start`. It isn't stored with the session, so a resume or fork can pass a different one. `capabilities.structuredOutput` says whether a provider can. Detached sessions take it too; `open` fails against a host from a release before 0.10.0, which would drop it.

If you match on every `TurnFailure` member exhaustively, add a case for `StructuredOutputFailed`. It only occurs on sessions opened with `outputSchema`.
