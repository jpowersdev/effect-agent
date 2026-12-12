---
"@jpowersdev/effect-agent": patch
---

Fall back to a short `/tmp` directory (`0o700`) in `CodexHooks.serve` when `TMPDIR` exceeds the Unix domain socket path limit.
