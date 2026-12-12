---
"@jpowersdev/effect-agent": patch
---

Serialize detached session ownership across host startup and client-side stale-file cleanup so concurrent resumes or `listHosts`/`attach` cannot race on event logs or unlink a replacement host's socket.
