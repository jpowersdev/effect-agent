/**
 * Worktree against real git repositories in a temporary folder: a "remote"
 * (bare), a clone of it, and worktrees of the clone.
 */
import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worktree } from "../src/index.ts"

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null"
}

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFileSync(join(cwd, file), text)
  git(cwd, "add", file)
  git(cwd, "commit", "-m", message)
}

/** A remote, a clone with one commit pushed to `main`, and a folder for worktrees. */
const setup = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "effect-agent-worktree-test-")))
  const remote = join(dir, "remote.git")
  const repository = join(dir, "app")
  const root = join(dir, "worktrees")
  git(dir, "init", "--bare", "-b", "main", remote)
  git(dir, "clone", remote, repository)
  git(repository, "checkout", "-b", "main")
  commit(repository, "README.md", "one\n", "First")
  git(repository, "push", "-u", "origin", "main")
  git(repository, "remote", "set-head", "origin", "main")
  return { dir, remote, repository, root }
}

const withRepository = <A, E>(use: (paths: ReturnType<typeof setup>) => Effect.Effect<A, E, Worktree.Services>) =>
  Effect.suspend(() => {
    const paths = setup()
    return use(paths).pipe(
      Effect.ensuring(Effect.sync(() => rmSync(paths.dir, { recursive: true, force: true }))),
      Effect.provide(NodeServices.layer)
    )
  })

const find = (all: ReadonlyArray<Worktree.Worktree>, path: string) => {
  const found = all.find((worktree) => worktree.path === path)
  if (found === undefined) throw new Error(`no worktree at ${path}`)
  return found
}

describe("Worktree.parseList", () => {
  it("reads a branch, a detached head, and a locked and prunable record", () => {
    const output = [
      ["worktree /repo", "HEAD aaa", "branch refs/heads/main"],
      ["worktree /trees/one", "HEAD bbb", "detached", "locked being used"],
      [
        "worktree /trees/two",
        "HEAD ccc",
        "branch refs/heads/feat/x",
        "prunable gitdir file points to non-existent location"
      ]
    ]
      .map((lines) => lines.join("\0") + "\0")
      .join("\0")
    expect(Worktree.parseList(output)).toEqual([
      { path: "/repo", head: "aaa", branch: Option.some("main"), isBare: false, isLocked: false, isPrunable: false },
      { path: "/trees/one", head: "bbb", branch: Option.none(), isBare: false, isLocked: true, isPrunable: false },
      {
        path: "/trees/two",
        head: "ccc",
        branch: Option.some("feat/x"),
        isBare: false,
        isLocked: false,
        isPrunable: true
      }
    ])
  })
})

describe("Worktree.nameFor", () => {
  it.each([
    ["feat/add-thing", "feat-add-thing"],
    ["jp/FND-12 fix it", "jp-FND-12-fix-it"],
    ["../..", "worktree"]
  ])("names the folder for %s %s", (branch, name) => {
    expect(Worktree.nameFor(branch)).toBe(name)
  })
})

describe("Worktree.wouldLose", () => {
  const clean = {
    uncommittedChanges: 0,
    upstream: "none",
    unpushedCommits: Option.none<number>(),
    merged: "no"
  } as const

  it("loses nothing when the work is merged, even if it was never pushed", () => {
    expect(Worktree.wouldLose({ ...clean, merged: "squashed" })).toEqual([])
  })

  it("loses nothing when every commit is pushed", () => {
    expect(Worktree.wouldLose({ ...clean, upstream: "tracked", unpushedCommits: Option.some(0) })).toEqual([])
  })

  it("names uncommitted changes and unpushed commits", () => {
    expect(
      Worktree.wouldLose({ ...clean, uncommittedChanges: 2, upstream: "tracked", unpushedCommits: Option.some(1) })
    ).toEqual(["2 uncommitted changes", "1 unpushed commit"])
  })

  it("names unmerged work whose remote branch is gone", () => {
    expect(Worktree.wouldLose({ ...clean, upstream: "gone" })).toHaveLength(1)
  })
})

describe("Worktree", () => {
  it.live("makes a worktree under the root, named after the branch", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const made = yield* Worktree.create({ repository, branch: "feat/one", base: "origin/main", root })
        expect(made).toEqual({ path: join(root, "app", "feat-one"), branch: "feat/one" })
        expect(git(made.path, "branch", "--show-current")).toBe("feat/one")
      })
    ))

  it.live("adds a suffix only when the folder name is taken", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const first = yield* Worktree.create({ repository, branch: "feat/one", base: "origin/main", root })
        const second = yield* Worktree.create({ repository, branch: "feat-one", base: "origin/main", root })
        expect(second.path).not.toBe(first.path)
        expect(second.path.startsWith(`${first.path}-`)).toBe(true)
      })
    ))

  it.live("lists the repository's own checkout and tells its own worktrees from others", () =>
    withRepository(({ dir, repository, root }) =>
      Effect.gen(function*() {
        const ours = yield* Worktree.create({ repository, branch: "ours", base: "origin/main", root })
        const theirs = join(dir, "by-hand")
        git(repository, "worktree", "add", "-b", "theirs", theirs, "origin/main")
        const all = yield* Worktree.list({ repository, root })
        expect(all.map(({ path }) => path).toSorted()).toEqual([repository, ours.path, theirs].toSorted())
        expect(find(all, repository)).toMatchObject({ isMain: true, isOurs: false, safeToRemove: false })
        expect(find(all, ours.path)).toMatchObject({ isMain: false, isOurs: true, branch: Option.some("ours") })
        expect(find(all, theirs)).toMatchObject({ isOurs: false })
      })
    ))

  it.live("says a new worktree with nothing in it is safe to remove", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const made = yield* Worktree.create({ repository, branch: "empty", base: "origin/main", root })
        const all = yield* Worktree.list({ repository, root })
        expect(find(all, made.path)).toMatchObject({
          merged: "merged",
          upstream: "none",
          uncommittedChanges: 0,
          safeToRemove: true,
          wouldLose: []
        })
      })
    ))

  it.live("reports uncommitted changes, unpushed commits and work that was never pushed", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const local = yield* Worktree.create({ repository, branch: "local", base: "origin/main", root })
        commit(local.path, "a.txt", "a\n", "Local only")
        writeFileSync(join(local.path, "untracked.txt"), "x\n")

        const pushed = yield* Worktree.create({ repository, branch: "pushed", base: "origin/main", root })
        commit(pushed.path, "b.txt", "b\n", "Pushed")
        git(pushed.path, "push", "-u", "origin", "pushed")

        const ahead = yield* Worktree.create({ repository, branch: "ahead", base: "origin/main", root })
        commit(ahead.path, "c.txt", "c\n", "Pushed")
        git(ahead.path, "push", "-u", "origin", "ahead")
        commit(ahead.path, "d.txt", "d\n", "Not pushed")

        const all = yield* Worktree.list({ repository, root })
        expect(find(all, local.path)).toMatchObject({
          uncommittedChanges: 1,
          upstream: "none",
          merged: "no",
          safeToRemove: false
        })
        expect(find(all, local.path).wouldLose).toHaveLength(2)
        expect(find(all, pushed.path)).toMatchObject({
          upstream: "tracked",
          unpushedCommits: Option.some(0),
          merged: "no",
          safeToRemove: true
        })
        expect(find(all, ahead.path)).toMatchObject({
          unpushedCommits: Option.some(1),
          safeToRemove: false,
          wouldLose: ["1 unpushed commit"]
        })
        expect(Option.isSome(find(all, local.path).lastCommitAt)).toBe(true)
      })
    ))

  it.live("recognises a branch that was squash-merged and whose remote branch was deleted", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const made = yield* Worktree.create({ repository, branch: "squashed", base: "origin/main", root })
        commit(made.path, "a.txt", "a\n", "One")
        commit(made.path, "b.txt", "b\n", "Two")
        git(made.path, "push", "-u", "origin", "squashed")
        // Something else lands on main first, then the branch is squash-merged and deleted.
        commit(repository, "other.txt", "other\n", "Unrelated")
        git(repository, "merge", "--squash", "squashed")
        git(repository, "commit", "-m", "Squashed (#1)")
        git(repository, "push", "origin", "main")
        git(repository, "push", "origin", "--delete", "squashed")
        git(repository, "fetch", "--prune")

        const objectsBefore = git(repository, "count-objects", "-v")
        const all = yield* Worktree.list({ repository, root })
        expect(find(all, made.path)).toMatchObject({
          upstream: "gone",
          merged: "squashed",
          safeToRemove: true
        })
        expect(git(repository, "count-objects", "-v")).toBe(objectsBefore)

        const unchecked = yield* Worktree.list({ repository, root, detectSquash: false })
        expect(find(unchecked, made.path)).toMatchObject({ merged: "no", safeToRemove: false })
      })
    ))

  it.live("refuses to remove a worktree that holds work, and removes it when forced", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const made = yield* Worktree.create({ repository, branch: "work", base: "origin/main", root })
        commit(made.path, "a.txt", "a\n", "Local only")
        const refused = yield* Effect.flip(Worktree.remove({ repository, path: made.path, root }))
        expect(refused._tag).toBe("WorkWouldBeLost")
        expect(existsSync(made.path)).toBe(true)

        yield* Worktree.remove({ repository, path: made.path, root, force: true })
        expect(existsSync(made.path)).toBe(false)
        // The branch, and so the commit, is kept.
        expect(git(repository, "branch", "--list", "work")).toContain("work")
      })
    ))

  it.live("removes a worktree with nothing to lose, and never the repository's own checkout", () =>
    withRepository(({ dir, repository, root }) =>
      Effect.gen(function*() {
        const made = yield* Worktree.create({ repository, branch: "empty", base: "origin/main", root })
        yield* Worktree.remove({ repository, path: made.path, root })
        expect(existsSync(made.path)).toBe(false)

        const main = yield* Effect.flip(Worktree.remove({ repository, path: repository, root, force: true }))
        expect(main._tag).toBe("NotAWorktree")
        const stranger = yield* Effect.flip(Worktree.remove({ repository, path: dir, root, force: true }))
        expect(stranger._tag).toBe("NotAWorktree")
        expect(existsSync(repository)).toBe(true)
      })
    ))

  it.live("prunes only the records of worktrees whose folders are gone", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const kept = yield* Worktree.create({ repository, branch: "kept", base: "origin/main", root })
        const gone = yield* Worktree.create({ repository, branch: "gone", base: "origin/main", root })
        rmSync(gone.path, { recursive: true, force: true })

        const before = yield* Worktree.list({ repository, root })
        expect(find(before, gone.path)).toMatchObject({ isMissing: true })

        const pruned = yield* Worktree.prune({ repository })
        expect(pruned).toEqual([gone.path])
        const after = yield* Worktree.list({ repository, root })
        expect(after.map(({ path }) => path).toSorted()).toEqual([repository, kept.path].toSorted())
      })
    ))

  it.live("does not treat a detached commit as merged when origin/HEAD is absent", () =>
    withRepository(({ dir, repository, root }) =>
      Effect.gen(function*() {
        git(repository, "remote", "remove", "origin")
        const detached = join(dir, "detached-wt")
        git(repository, "worktree", "add", "--detach", detached, "HEAD")
        commit(detached, "detached.txt", "only here\n", "Detached commit")

        const listed = yield* Worktree.list({ repository: detached, root })
        const entry = find(listed, detached)
        expect(entry).toMatchObject({ merged: "no", safeToRemove: false })

        const refused = yield* Effect.flip(Worktree.remove({ repository: detached, path: detached, root }))
        expect(refused._tag).toBe("WorkWouldBeLost")
        expect(existsSync(detached)).toBe(true)
      })
    ))

  it.live("prune does not report a locked offline worktree as pruned", () =>
    withRepository(({ repository, root }) =>
      Effect.gen(function*() {
        const locked = yield* Worktree.create({ repository, branch: "locked-offline", base: "origin/main", root })
        git(repository, "worktree", "lock", locked.path)
        rmSync(locked.path, { recursive: true, force: true })

        const pruned = yield* Worktree.prune({ repository })
        expect(pruned).toEqual([])
        const listed = yield* Worktree.list({ repository, root })
        expect(find(listed, locked.path)).toMatchObject({ isLocked: true, isMissing: true })
      })
    ))

  it.live("defaultRoot rejects empty HOME and falls back to USERPROFILE", () =>
    Effect.gen(function*() {
      const fallback = yield* Worktree.defaultRoot.pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: "", USERPROFILE: "/win/home" } }))
          )
        )
      )
      expect(fallback).toBe("/win/home/.effect-agent/worktrees")

      const missing = yield* Worktree.defaultRoot.pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: "", USERPROFILE: "  " } }))
          )
        ),
        Effect.flip
      )
      expect(missing._tag).toBe("WorktreeError")
    }))

  it.live("list handles an orphan worktree with no commits yet", () =>
    withRepository(({ dir, repository, root }) =>
      Effect.gen(function*() {
        const orphan = join(dir, "orphan-wt")
        git(repository, "worktree", "add", "--orphan", "-b", "orphan", orphan)
        const listed = yield* Worktree.list({ repository, root })
        expect(find(listed, orphan)).toMatchObject({
          branch: Option.some("orphan"),
          lastCommitAt: Option.none(),
          uncommittedChanges: 0
        })
      })
    ))
})
