---
"@jpowersdev/effect-agent": patch
---

Harden detached session hosts and decouple client/server layering:

- Validate `SessionId` path safety before reading, locking, creating, or deleting host files.
- Acquire the exclusive session lock before opening a resumed session in `Host` and report `capabilities.refuseTool` accurately when hooks cannot run.
- Stop spawned hosts on interruption or failure during `DetachedAgent.open`, fork child scopes for `open`/`attach`, interrupt reconnect fibers on `detach`, and preserve post-dial `AgentError`s in `attach`.
- Extract host manifest/lock file helpers into an internal module so `DetachedAgent` no longer imports the `Host` RPC server, and support `CodexOptionsSpec.env`.
