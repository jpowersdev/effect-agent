/**
 * Git worktrees for sessions: make one, see every one a repository has, and
 * remove one when asked.
 *
 * Nothing here remembers anything. `list` reads git's own record
 * (`git worktree list`), so it also shows worktrees made by hand or by
 * another tool, and it is right after a crash or a restart. For each one it
 * reports the facts that answer "can this be deleted": uncommitted changes,
 * unpushed commits, whether the branch is in the base branch, and when it
 * last changed.
 *
 * Nothing is ever removed automatically. `create` only adds, `remove` takes
 * one named worktree and refuses when work would be lost unless forced, and
 * `prune` only clears git's records of worktrees whose folders are already
 * gone.
 *
 * Worktrees made here live under one folder, `~/.effect-agent/worktrees/<project>/<name>`
 * by default, which is how `list` tells its own from everyone else's.
 *
 * @since 0.10.0
 */
import {
  Array as Arr,
  Config,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Random,
  Schema,
  Stream,
  String as Str
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/**
 * What every operation here needs: a way to run git, the file system and
 * paths. `NodeServices.layer` provides all three.
 *
 * @since 0.10.0
 * @category models
 */
export type Services = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path

/**
 * A git command failed, or git said something that could not be read.
 *
 * @since 0.10.0
 * @category errors
 */
export class WorktreeError
  extends Schema.TaggedError<WorktreeError, { readonly brand: unique symbol }>()("WorktreeError", {
    message: Schema.String,
    /** The git arguments that failed, when it was a command. */
    command: Schema.optional(Schema.String)
  })
{}

/**
 * `remove` was asked for a worktree that holds work found nowhere else, and
 * was not told to force it.
 *
 * @since 0.10.0
 * @category errors
 */
export class WorkWouldBeLost
  extends Schema.TaggedError<WorkWouldBeLost, { readonly brand: unique symbol }>()("WorkWouldBeLost", {
    path: Schema.String,
    /** What would be lost, one line each. */
    reasons: Schema.Array(Schema.String)
  })
{
  /**
   * @since 0.10.0
   */
  override get message(): string {
    return `Removing ${this.path} would lose work: ${Arr.join(this.reasons, "; ")}`
  }
}

/**
 * `remove` was asked for a path that is not one of the repository's
 * worktrees, or is the repository's own checkout.
 *
 * @since 0.10.0
 * @category errors
 */
export class NotAWorktree
  extends Schema.TaggedError<NotAWorktree, { readonly brand: unique symbol }>()("NotAWorktree", {
    path: Schema.String,
    message: Schema.String
  })
{}

/**
 * Where a worktree's branch stands against its remote: `tracked` (it has an
 * upstream that exists), `gone` (it had one, and the remote branch has been
 * deleted, as happens after a merge) or `none` (it was never pushed).
 *
 * @since 0.10.0
 * @category models
 */
export const Upstream = Schema.Literals(["tracked", "gone", "none"])

/**
 * @since 0.10.0
 * @category models
 */
export type Upstream = typeof Upstream.Type

/**
 * Whether a worktree's commits are in the base branch: `merged` (every
 * commit is), `squashed` (the base holds one commit with the same change, as
 * a squash merge leaves) or `no`.
 *
 * @since 0.10.0
 * @category models
 */
export const Merged = Schema.Literals(["merged", "squashed", "no"])

/**
 * @since 0.10.0
 * @category models
 */
export type Merged = typeof Merged.Type

/**
 * One worktree of a repository, with what is needed to judge whether it can
 * be deleted. `safeToRemove` sums the facts up; the facts stay beside it.
 *
 * @since 0.10.0
 * @category models
 */
export const Worktree = Schema.Struct({
  path: Schema.String,
  /** None when it is on a detached HEAD. */
  branch: Schema.OptionFromNullOr(Schema.String),
  head: Schema.String,
  /** The repository's own checkout, which is listed first and is never removed. */
  isMain: Schema.Boolean,
  /** It lives under this library's folder, so this library made it. */
  isOurs: Schema.Boolean,
  /** Git still has a record of it and its folder is gone. `prune` clears these. */
  isMissing: Schema.Boolean,
  isLocked: Schema.Boolean,
  /** Files changed, staged or untracked. */
  uncommittedChanges: Schema.Int,
  upstream: Upstream,
  /** Commits the upstream does not have. None unless `upstream` is `tracked`. */
  unpushedCommits: Schema.OptionFromNullOr(Schema.Int),
  merged: Merged,
  lastCommitAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromMillis),
  /**
   * Nothing would be lost by removing it: no uncommitted changes, and its
   * commits are in the base branch or fully pushed.
   */
  safeToRemove: Schema.Boolean,
  /** Why not, one line each. Empty when `safeToRemove`. */
  wouldLose: Schema.Array(Schema.String)
})

/**
 * @since 0.10.0
 * @category models
 */
export type Worktree = typeof Worktree.Type

/**
 * Where this library puts worktrees unless told otherwise:
 * `~/.effect-agent/worktrees`, under the home folder the environment names.
 *
 * @since 0.10.0
 * @category constants
 */
export const defaultRoot: Effect.Effect<string, WorktreeError, Path.Path> = Effect.gen(function*() {
  const path = yield* Path.Path
  const homeEnv = yield* Config.option(Config.String("HOME"))
  const userProfile = yield* Config.option(Config.String("USERPROFILE"))
  const home = homeEnv.pipe(
    Option.filter((v) => Str.trim(v) !== ""),
    Option.orElse(() => Option.filter(userProfile, (v) => Str.trim(v) !== ""))
  )
  if (Option.isNone(home)) {
    return yield* WorktreeError.make({ message: "No home folder is set, so pass a root for worktrees" })
  }
  return path.join(home.value, ".effect-agent", "worktrees")
}).pipe(
  Effect.mapError((e) =>
    e._tag === "WorktreeError"
      ? e
      : WorktreeError.make({ message: "No home folder is set, so pass a root for worktrees" })
  )
)

interface GitResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => stream.pipe(Stream.decodeText, Stream.mkString)

/** Runs git and hands back how it ended; a git that cannot start is the only failure. */
const run = (
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { readonly input?: string }
): Effect.Effect<GitResult, WorktreeError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make("git", [...args], {
        cwd,
        stdin: options?.input === undefined ? "ignore" : Stream.encodeText(Stream.make(options.input))
      })
    )
    const [stdout, stderr, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], {
      concurrency: "unbounded"
    })
    return { code, stdout, stderr }
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      WorktreeError.make({ message: `Could not run git: ${String(cause)}`, command: Arr.join(args, " ") })
    )
  )

/** Runs git and fails unless it exits cleanly. */
const git = (
  cwd: string,
  args: ReadonlyArray<string>
): Effect.Effect<string, WorktreeError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.flatMap(run(cwd, args), ({ code, stderr, stdout }) =>
    code === 0
      ? Effect.succeed(Str.trim(stdout))
      : Effect.fail(
        WorktreeError.make({ message: Str.trim(stderr) || `git exited with ${code}`, command: Arr.join(args, " ") })
      ))

/**
 * One record of `git worktree list --porcelain`.
 *
 * @since 0.10.0
 * @category models
 */
export interface Listed {
  readonly path: string
  readonly head: string
  readonly branch: Option.Option<string>
  readonly isBare: boolean
  readonly isLocked: boolean
  readonly isPrunable: boolean
}

const BRANCH_PREFIX = "refs/heads/"

/**
 * Reads the output of `git worktree list --porcelain -z`.
 *
 * @since 0.10.0
 * @category utils
 */
export const parseList = (output: string): ReadonlyArray<Listed> =>
  pipe(
    output,
    Str.split("\0\0"),
    Arr.map((record) => pipe(record, Str.split("\0"), Arr.filter((line) => line !== ""))),
    Arr.filter((lines) => lines.length > 0),
    Arr.map((lines) => {
      const value = (key: string) =>
        Option.map(
          Arr.findFirst(lines, (line) => line === key || Str.startsWith(`${key} `)(line)),
          Str.slice(key.length + 1)
        )
      return {
        path: Option.getOrElse(value("worktree"), () => ""),
        head: Option.getOrElse(value("HEAD"), () => ""),
        branch: Option.map(value("branch"), (ref) =>
          Str.startsWith(BRANCH_PREFIX)(ref) ? Str.slice(BRANCH_PREFIX.length)(ref) : ref),
        isBare: Option.isSome(value("bare")),
        isLocked: Option.isSome(value("locked")),
        isPrunable: Option.isSome(value("prunable"))
      }
    })
  )

/**
 * The folder name for a branch: the branch, with anything a path cannot
 * carry turned into a dash.
 *
 * @since 0.10.0
 * @category utils
 */
export const nameFor = (branch: string): string =>
  pipe(branch, Str.replace(/[^A-Za-z0-9._-]+/g, "-"), Str.replace(/^[-.]+|[-.]+$/g, ""), Str.slice(0, 80)) || "worktree"

/** A path with its links followed, when the folder is there to ask; as given otherwise. */
const real = (target: string): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)))
  })

const exists = (target: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(target).pipe(Effect.orElseSucceed(() => false)))

/**
 * What would be lost by removing a worktree, from its facts. Empty means
 * nothing would.
 *
 * @since 0.10.0
 * @category utils
 */
export const wouldLose = (facts: {
  readonly uncommittedChanges: number
  readonly upstream: Upstream
  readonly unpushedCommits: Option.Option<number>
  readonly merged: Merged
}): ReadonlyArray<string> => {
  const reasons: Array<string> = []
  if (facts.uncommittedChanges > 0) {
    reasons.push(`${facts.uncommittedChanges} uncommitted ${facts.uncommittedChanges === 1 ? "change" : "changes"}`)
  }
  if (facts.merged === "no") {
    const unpushed = Option.getOrElse(facts.unpushedCommits, () => 0)
    if (facts.upstream === "tracked" && unpushed > 0) {
      reasons.push(`${unpushed} unpushed ${unpushed === 1 ? "commit" : "commits"}`)
    } else if (facts.upstream === "none") {
      reasons.push("commits that are not in the base branch and were never pushed")
    } else if (facts.upstream === "gone") {
      reasons.push("commits that are not in the base branch, and its remote branch is gone")
    }
  }
  return reasons
}

/** The repository's own checkout, whichever of its worktrees `repository` points into. */
const mainCheckout = (
  repository: string
): Effect.Effect<string, WorktreeError, ChildProcessSpawner.ChildProcessSpawner | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const commonDir = yield* git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir
  })

/** The branch (or main checkout commit) a repository's work is merged into. Never returns literal `HEAD`. */
const defaultBase = (
  main: string
): Effect.Effect<string | null, WorktreeError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    const remote = yield* run(main, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    if (remote.code === 0 && Str.trim(remote.stdout) !== "") return Str.trim(remote.stdout)
    const current = yield* git(main, ["branch", "--show-current"])
    if (current !== "") return current
    const sha = yield* run(main, ["rev-parse", "--verify", "HEAD"])
    return sha.code === 0 && Str.trim(sha.stdout) !== "" ? Str.trim(sha.stdout) : null
  })

/** The most changed files a squash check will look for; past this it says no. */
const SQUASH_FILE_LIMIT = 2000

/** The ids `git patch-id` gives the patches in `patch`, which stand for a change whatever its commit. */
const patchIds = (
  cwd: string,
  patch: string
): Effect.Effect<ReadonlyArray<string>, WorktreeError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.map(run(cwd, ["patch-id", "--stable"], { input: patch }), ({ stdout }) =>
    pipe(
      stdout,
      Str.split("\n"),
      Arr.map((line) => Str.split(" ")(line)[0]),
      Arr.filter((id) => id !== "")
    ))

/**
 * Whether the base holds one commit carrying the whole of `HEAD`'s change,
 * as a squash merge leaves. It compares the branch's change as one patch
 * with each commit the base has since made to the same files. Reads only.
 */
const isSquashed = (
  path: string,
  base: string
): Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    const forkPoint = yield* run(path, ["merge-base", base, "HEAD"])
    if (forkPoint.code !== 0) return false
    const from = Str.trim(forkPoint.stdout)
    const changed = yield* git(path, ["diff", "--no-renames", "--name-only", "-z", from, "HEAD"])
    const files = pipe(changed, Str.split("\0"), Arr.filter((name) => name !== ""))
    if (files.length === 0 || files.length > SQUASH_FILE_LIMIT) return false
    const [whole] = yield* patchIds(path, (yield* run(path, ["diff", "--no-renames", from, "HEAD"])).stdout)
    if (whole === undefined) return false
    const since = yield* run(path, ["log", "-p", "--no-renames", "--no-merges", `${from}..${base}`, "--", ...files])
    return (yield* patchIds(path, since.stdout)).includes(whole)
  }).pipe(Effect.orElseSucceed(() => false))

const inspect = (
  listed: Listed,
  context: {
    readonly main: string
    readonly root: string
    readonly base: string | null
    readonly detectSquash: boolean
  }
): Effect.Effect<Worktree, WorktreeError, Services> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const here = yield* real(listed.path)
    const isMain = here === (yield* real(context.main))
    const isMissing = listed.isPrunable || !(yield* exists(listed.path))
    const root = yield* real(context.root)
    const about = {
      path: listed.path,
      branch: listed.branch,
      head: listed.head,
      isMain,
      isOurs: Str.startsWith(root + path.sep)(here),
      isMissing,
      isLocked: listed.isLocked
    }
    if (isMissing) {
      // Its folder is gone, so there is nothing in it to lose.
      return {
        ...about,
        uncommittedChanges: 0,
        upstream: "none" as const,
        unpushedCommits: Option.none(),
        merged: "no" as const,
        lastCommitAt: Option.none(),
        safeToRemove: true,
        wouldLose: []
      }
    }
    const status = yield* git(listed.path, ["--no-optional-locks", "status", "--porcelain"])
    const uncommittedChanges = status === "" ? 0 : Str.split("\n")(status).length
    const track = Option.isSome(listed.branch)
      ? yield* git(listed.path, [
        "for-each-ref",
        "--format=%(upstream)%00%(upstream:track)",
        `${BRANCH_PREFIX}${listed.branch.value}`
      ])
      : ""
    const [upstreamRef, tracking = ""] = Str.split("\0")(track)
    const upstream: Upstream = upstreamRef === "" ? "none" : Str.includes("gone")(tracking) ? "gone" : "tracked"
    const ahead = upstream === "tracked"
      ? yield* git(listed.path, ["rev-list", "--count", `${upstreamRef}..HEAD`])
      : undefined
    const unpushedCommits = ahead === undefined ? Option.none<number>() : Option.some(Number(ahead))
    const isAncestor = context.base !== null &&
      (yield* run(listed.path, ["merge-base", "--is-ancestor", "HEAD", context.base])).code === 0
    const merged: Merged = isAncestor
      ? "merged"
      : context.base !== null && context.detectSquash && (yield* isSquashed(listed.path, context.base))
      ? "squashed"
      : "no"
    const logResult = yield* run(listed.path, ["log", "-1", "--format=%ct"])
    const committedAt = logResult.code === 0 ? Str.trim(logResult.stdout) : ""
    const committed = committedAt !== "" ? Number(committedAt) : Number.NaN
    const reasons = wouldLose({ uncommittedChanges, upstream, unpushedCommits, merged })
    return {
      ...about,
      uncommittedChanges,
      upstream,
      unpushedCommits,
      merged,
      lastCommitAt: Number.isFinite(committed) ? Option.some(DateTime.makeUnsafe(committed * 1000)) : Option.none(),
      safeToRemove: !isMain && reasons.length === 0,
      wouldLose: reasons
    }
  })

/**
 * Every worktree of a repository, read from git's own record, each with the
 * facts that say whether it can be deleted. Reads only.
 *
 * `base` is the branch work is merged into; it defaults to the remote's
 * default branch (`origin/HEAD`). `detectSquash` (on by default) also
 * recognises a branch that was squash-merged, which costs a look through
 * what the base has since done to the same files, per unmerged worktree.
 *
 * @since 0.10.0
 * @category operations
 */
export const list = (options: {
  readonly repository: string
  readonly base?: string | undefined
  readonly root?: string | undefined
  readonly detectSquash?: boolean | undefined
  readonly concurrency?: number | undefined
}): Effect.Effect<ReadonlyArray<Worktree>, WorktreeError, Services> =>
  Effect.gen(function*() {
    const { stdout } = yield* Effect.filterOrFail(
      run(options.repository, ["worktree", "list", "--porcelain", "-z"]),
      ({ code }) => code === 0,
      ({ stderr }) => WorktreeError.make({ message: Str.trim(stderr), command: "worktree list" })
    )
    const main = yield* mainCheckout(options.repository)
    const context = {
      main,
      root: options.root ?? (yield* defaultRoot),
      base: options.base ?? (yield* defaultBase(main)),
      detectSquash: options.detectSquash ?? true
    }
    return yield* Effect.forEach(
      Arr.filter(parseList(stdout), ({ isBare }) => !isBare),
      (listed) => inspect(listed, context),
      { concurrency: options.concurrency ?? 8 }
    )
  })

/**
 * Makes a worktree on a new branch cut from `base` (or on `branch` as it is,
 * when it already exists) and says where it is. The folder is named after
 * the branch, with a suffix only when that name is taken. Removes nothing.
 *
 * @since 0.10.0
 * @category operations
 */
export const create = (options: {
  readonly repository: string
  readonly branch: string
  /** What the new branch starts from: a branch, a tag or a commit. */
  readonly base: string
  readonly root?: string | undefined
  /** The folder under the root. Defaults to the repository's own folder name. */
  readonly project?: string | undefined
}): Effect.Effect<{ readonly path: string; readonly branch: string }, WorktreeError, Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const main = yield* mainCheckout(options.repository)
    const parent = paths.join(options.root ?? (yield* defaultRoot), options.project ?? paths.basename(main))
    const name = nameFor(options.branch)
    const suffix = Str.padStart(8, "0")((yield* Random.nextIntBetween(0, 0xffffffff)).toString(16))
    const path = (yield* exists(paths.join(parent, name)))
      ? paths.join(parent, `${name}-${suffix}`)
      : paths.join(parent, name)
    yield* fs
      .makeDirectory(parent, { recursive: true })
      .pipe(Effect.mapError((cause) => WorktreeError.make({ message: `Could not make ${parent}: ${cause.message}` })))
    const hasBranch =
      (yield* run(main, ["show-ref", "--verify", "--quiet", `${BRANCH_PREFIX}${options.branch}`])).code === 0
    yield* git(
      main,
      hasBranch
        ? ["worktree", "add", path, options.branch]
        : ["worktree", "add", "--no-track", "-b", options.branch, path, options.base]
    )
    return { path, branch: options.branch }
  })

/**
 * Removes one worktree, and only this one. It refuses when the worktree
 * holds work found nowhere else, unless `force` is set. Its branch is left
 * alone either way.
 *
 * @since 0.10.0
 * @category operations
 */
export const remove = (options: {
  readonly repository: string
  readonly path: string
  readonly force?: boolean | undefined
  readonly base?: string | undefined
  readonly root?: string | undefined
}): Effect.Effect<void, WorktreeError | WorkWouldBeLost | NotAWorktree, Services> =>
  Effect.gen(function*() {
    const { stdout } = yield* Effect.filterOrFail(
      run(options.repository, ["worktree", "list", "--porcelain", "-z"]),
      ({ code }) => code === 0,
      ({ stderr }) => WorktreeError.make({ message: Str.trim(stderr), command: "worktree list" })
    )
    const listed = Arr.filter(parseList(stdout), ({ isBare }) => !isBare)
    const target = yield* real(options.path)
    const resolved = yield* Effect.forEach(
      listed,
      (worktree) => Effect.map(real(worktree.path), (path) => ({ worktree, path })),
      { concurrency: 8 }
    )
    const found = Option.getOrUndefined(Arr.findFirst(resolved, ({ path }) => path === target))?.worktree
    if (found === undefined) {
      return yield* NotAWorktree.make({
        path: options.path,
        message: `${options.path} is not a worktree of this repository`
      })
    }
    const main = yield* mainCheckout(options.repository)
    if ((yield* real(found.path)) === (yield* real(main))) {
      return yield* NotAWorktree.make({
        path: options.path,
        message: `${options.path} is the repository's own checkout`
      })
    }
    if (options.force !== true) {
      const inspected = yield* inspect(found, {
        main,
        root: options.root ?? (yield* defaultRoot),
        base: options.base ?? (yield* defaultBase(main)),
        detectSquash: true
      })
      if (inspected.wouldLose.length > 0) {
        return yield* WorkWouldBeLost.make({ path: inspected.path, reasons: inspected.wouldLose })
      }
    }
    yield* git(main, ["worktree", "remove", ...(options.force === true ? ["--force"] : []), found.path])
    return undefined
  })

/**
 * Clears git's records of worktrees whose folders are already gone, and
 * says which they were. Deletes nothing on disk.
 *
 * @since 0.10.0
 * @category operations
 */
export const prune = (options: {
  readonly repository: string
}): Effect.Effect<
  ReadonlyArray<string>,
  WorktreeError,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function*() {
    const beforeOut = yield* git(options.repository, ["worktree", "list", "--porcelain", "-z"])
    const before = Arr.filter(parseList(beforeOut), ({ isBare }) => !isBare)
    yield* git(options.repository, ["worktree", "prune"])
    const afterOut = yield* git(options.repository, ["worktree", "list", "--porcelain", "-z"])
    const after = Arr.filter(parseList(afterOut), ({ isBare }) => !isBare)
    const remaining = new Set(Arr.map(after, ({ path }) => path))
    return pipe(
      before,
      Arr.filter(({ path }) => !remaining.has(path)),
      Arr.map(({ path }) => path)
    )
  })
