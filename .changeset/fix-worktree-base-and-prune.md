---
"@jpowersdev/effect-agent": patch
---

Resolve `Worktree` default base from the main checkout as a branch name or concrete commit SHA (never literal `HEAD`) so detached commits aren't treated as merged when `origin/HEAD` is absent, and diff `git worktree list` before/after `Worktree.prune` so locked offline worktrees aren't reported as pruned.
