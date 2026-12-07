---
"@jpowersdev/effect-agent": minor
---

Add `Worktree`: make a git worktree for a session under `~/.effect-agent/worktrees/<project>/<name>`, list every worktree a repository has with what would be lost by deleting it (uncommitted changes, unpushed commits, whether it is merged or squash-merged into the base branch, last commit time), remove one on request (refused when work would be lost unless forced) and prune the records of worktrees whose folders are gone. Nothing is ever removed automatically.
