---
"@jpowersdev/effect-agent": minor
---

Add `RunOptions.fork`: with `resume`, `fork: true` goes on with a copy of that session under a new id and leaves the original untouched, so one session can be resumed later or forked many times. `AgentSession.sessionId` and `SessionStarted` report the new id. On Claude it is the SDK's `forkSession`; on Codex, `thread/fork` in place of `thread/resume`, with the same thread overrides. `fork` without `resume` fails `open` with an `AgentError`, and forking a session the provider has no record of fails with `SessionNotFound` naming that session. `capabilities.fork` says whether a provider can. Detached sessions fork too; a host from a release before 0.10.0 doesn't know `fork`, and `open` fails rather than let it write to the session you meant to copy.
