---
"@jpowersdev/effect-agent": patch
---

Harden detached host recovery and deduplication:

- Persist recovered `TurnEnded(Interrupted)` entries when resuming an event log after a host crash so `awaitTurn` and `awaitMessage` settle across subsequent resumes.
- Make `TurnTracker.expect` idempotent when `MessageLanded` arrives before `log.sent`.
- Keep in-flight request IDs out of `makeOnce` cache eviction.
- Resolve relative host `dir` paths once in `DetachedAgent.layer`.
