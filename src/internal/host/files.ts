/**
 * Host directory bookkeeping shared by the host server (`Host.ts`) and its
 * clients (`DetachedAgent.ts`): defaults, manifest reading, liveness, event
 * file pruning, and exclusive per-session locking.
 *
 * Kept separate from `Host.ts` so clients don't pull in the RPC server stack.
 *
 * @internal
 */
import { Clock, Duration, Effect, FileSystem, Option, Path, Schema, String as Str } from "effect"
import { SecureRandom } from "effect/crypto"
import { AgentError } from "../../AgentError.ts"
import { Manifest, manifestPath } from "../../host/HostSpec.ts"
import * as ProcessTree from "../../ProcessTree.ts"
import {
  closeSync,
  createHash,
  createServer,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  type Socket,
  writeSync
} from "../node.ts"
import * as EventFile from "./eventFile.ts"

/**
 * Defaults for the optional `HostSpec` settings.
 *
 * @internal
 */
export const defaults = {
  maxEvents: 50_000,
  orphanTimeout: Duration.minutes(30),
  linger: Duration.seconds(5),
  retainEvents: Duration.hours(24),
  /** Results of `Send` / `Steer` / `Turn` remembered by `requestId`. */
  requestResults: 1_000
} as const

/** @internal */
export const ManifestJson = Schema.fromJsonString(Manifest)
const decodeManifest = Schema.decodeUnknownOption(ManifestJson)

/**
 * Read a manifest file; undefined if missing or unreadable.
 *
 * @internal
 */
export const readManifest = (path: string): Effect.Effect<Manifest | undefined, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(path).pipe(
      Effect.map((text) => Option.getOrUndefined(decodeManifest(text))),
      Effect.orElseSucceed(() => undefined)
    ))

/**
 * `readManifest` for the host's `exit` handler, which cannot wait for an Effect.
 *
 * @internal
 */
export const readManifestSync = (path: string): Manifest | undefined => {
  try {
    return Option.getOrUndefined(decodeManifest(readFileSync(path, "utf8")))
  } catch {
    return undefined
  }
}

/**
 * Whether the manifest's host process is still running.
 *
 * @internal
 */
export const isLive = (manifest: Manifest): boolean => ProcessTree.isAlive(manifest.pid)

/**
 * Prune expired events files in `dir` (those of live hosts are kept).
 *
 * @internal
 */
export const pruneEvents = (
  dir: string,
  retainEvents: Duration.Duration
): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =>
  EventFile.prune(
    dir,
    Duration.toMillis(retainEvents),
    (sessionId) =>
      Effect.map(readManifest(manifestPath(dir, sessionId)), (manifest) => manifest !== undefined && isLive(manifest))
  )

const activeSessionLocks = new Set<string>()

const errorCodeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined

const parseLockOwner = (text: string): { readonly pid: number; readonly token: string } | undefined => {
  const trimmed = Str.trim(text)
  if (trimmed === "") return undefined
  const [pidText, token = ""] = Str.split(":")(trimmed)
  const pid = Number(pidText)
  return Number.isInteger(pid) && pid > 0 ? { pid, token } : undefined
}

type LockState =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Live"; readonly pid: number | null }
  | { readonly _tag: "Stale"; readonly text: string; readonly victimId: string }

const victimIdOf = (text: string): string => Str.slice(0, 24)(createHash("sha256").update(text).digest("hex"))

const readLockState = (path: string, now: number): LockState => {
  let text = ""
  let mtimeMs = now
  try {
    const fd = openSync(path, "r")
    try {
      mtimeMs = fstatSync(fd).mtimeMs
      text = readFileSync(fd, "utf8")
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") return { _tag: "Missing" }
    return { _tag: "Live", pid: null }
  }
  const owner = parseLockOwner(text)
  if (owner !== undefined) {
    const live = owner.pid === process.pid ? activeSessionLocks.has(owner.token) : ProcessTree.isAlive(owner.pid)
    return live ? { _tag: "Live", pid: owner.pid } : { _tag: "Stale", text, victimId: victimIdOf(text) }
  }
  // Empty file created moments ago by a concurrent writer mid-write.
  return now - mtimeMs < 5_000 ? { _tag: "Live", pid: null } : { _tag: "Stale", text, victimId: victimIdOf(text) }
}

const createExclusive = (path: string, content: string, tag: string): boolean => {
  const tmp = `${path}.tmp.${process.pid}.${tag}`
  try {
    const fd = openSync(tmp, "wx", 0o600)
    try {
      writeSync(fd, content)
    } finally {
      closeSync(fd)
    }
    try {
      // Hard-linking a populated file is atomic in POSIX and ensures `path` is never observed empty.
      linkSync(tmp, path)
      return true
    } catch (err) {
      const code = errorCodeOf(err)
      if (code === "EEXIST") return false
      if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS") {
        try {
          const fallbackFd = openSync(path, "wx", 0o600)
          try {
            writeSync(fallbackFd, content)
          } finally {
            closeSync(fallbackFd)
          }
          return true
        } catch (fallbackErr) {
          if (errorCodeOf(fallbackErr) === "EEXIST") return false
          throw fallbackErr
        }
      }
      throw err
    }
  } finally {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

const acquireAbstractLock = (
  abstractPath: string
): Effect.Effect<
  | { readonly acquired: true; readonly release: Effect.Effect<void>; readonly releaseSync: () => void }
  | { readonly acquired: false },
  AgentError
> =>
  Effect.callback((resume) => {
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
      // Lock sockets carry no traffic; destroy incoming connections immediately so they can never stall `server.close`.
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      socket.destroy()
    })
    const destroySockets = () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    }
    let settled = false
    let closed = false
    const releaseSync = () => {
      if (closed) return
      closed = true
      destroySockets()
      try {
        server.close()
      } catch {
        // Already closed.
      }
    }
    const release = Effect.callback<void>((done) => {
      if (closed) {
        done(Effect.void)
        return
      }
      closed = true
      destroySockets()
      try {
        server.close(() => done(Effect.void))
      } catch {
        done(Effect.void)
      }
    })
    server.once("error", (err) => {
      if (settled) return
      settled = true
      releaseSync()
      if (errorCodeOf(err) === "EADDRINUSE") {
        resume(Effect.succeed({ acquired: false as const }))
      } else {
        resume(
          Effect.fail(
            AgentError.make({ message: `cannot bind session lock: ${String(err)}`, provider: "host", cause: err })
          )
        )
      }
    })
    server.listen(abstractPath, () => {
      if (settled) {
        destroySockets()
        try {
          server.close()
        } catch {
          // Already closed.
        }
        return
      }
      settled = true
      server.unref()
      resume(Effect.succeed({ acquired: true as const, release, releaseSync }))
    })
    return Effect.sync(() => {
      if (!settled) {
        settled = true
        releaseSync()
      }
    })
  })

/**
 * Acquire exclusive ownership for one `(dir, sessionId)` across processes and within the
 * current process. On Linux this binds a kernel-managed abstract Unix socket (automatically
 * released by the kernel on crash, so stale locks cannot exist); elsewhere it uses an
 * exclusive lock file with monotonic per-victim crash recovery.
 *
 * @internal
 */
export const acquireSessionLock = (
  dir: string,
  sessionId: string,
  options?: { readonly retries?: number; readonly backend?: "auto" | "file" }
): Effect.Effect<
  | { readonly owner: number | null; readonly release: Effect.Effect<void>; readonly releaseSync: () => void }
  | { readonly acquired: true; readonly release: Effect.Effect<void>; readonly releaseSync: () => void },
  AgentError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const realDir = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => paths.resolve(dir)))
    const manifestFile = manifestPath(realDir, sessionId)

    if (process.platform === "linux" && options?.backend !== "file") {
      const digest = Str.slice(0, 48)(createHash("sha256").update(`${realDir}\0${sessionId}`).digest("hex"))
      const abstractPath = `\0effect-agent-host:${digest}`
      const maxAttempts = Math.max(1, options?.retries ?? 1)
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = yield* acquireAbstractLock(abstractPath)
        if (res.acquired) return res
        const existing = yield* readManifest(manifestFile)
        if (existing !== undefined && isLive(existing)) {
          return { owner: existing.pid, release: Effect.void, releaseSync: () => undefined }
        }
        if (attempt + 1 < maxAttempts) yield* Effect.sleep("15 millis")
      }
      const existing = yield* readManifest(manifestFile)
      return {
        owner: existing !== undefined && isLive(existing) ? existing.pid : null,
        release: Effect.void,
        releaseSync: () => undefined
      }
    }

    const lockFile = `${manifestFile}.lock`
    const token = SecureRandom.uuidV4Unsafe()
    const content = `${process.pid}:${token}\n`
    const releaseSync = () => {
      activeSessionLocks.delete(token)
      try {
        if (readFileSync(lockFile, "utf8") === content) rmSync(lockFile, { force: true })
      } catch {
        // Already removed.
      }
    }
    const release = Effect.sync(releaseSync)
    const maxAttempts = Math.max(8, options?.retries ?? 8)
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const now = yield* Clock.currentTimeMillis
      const step = yield* Effect.try({
        try: ():
          | { readonly _tag: "Acquired" }
          | { readonly _tag: "Held"; readonly pid: number | null }
          | { readonly _tag: "Retry"; readonly wait: boolean } =>
        {
          let acquired = false
          activeSessionLocks.add(token)
          try {
            acquired = createExclusive(lockFile, content, `${token}-${attempt}`)
          } finally {
            if (!acquired) activeSessionLocks.delete(token)
          }
          if (acquired) return { _tag: "Acquired" }

          const state = readLockState(lockFile, now)
          if (state._tag === "Missing") return { _tag: "Retry", wait: false }
          if (state._tag === "Live") return { _tag: "Held", pid: state.pid }

          // Monotonic-generation per-victim reaper: never unlink an abandoned generation while
          // `lockFile` still holds this exact victim, so concurrent contenders cannot race to
          // remove a newly elected reaper or unlink a freshly acquired session lock.
          const reapBase = `${lockFile}.reap.${state.victimId}`
          const reapToken = SecureRandom.uuidV4Unsafe()
          const reapContent = `${process.pid}:${reapToken}\n`
          for (let gen = 0; gen < 64; gen++) {
            const reapFile = `${reapBase}.${gen}`
            let wonReap = false
            activeSessionLocks.add(reapToken)
            try {
              wonReap = createExclusive(reapFile, reapContent, `${reapToken}-${gen}`)
            } finally {
              if (!wonReap) activeSessionLocks.delete(reapToken)
            }
            if (wonReap) {
              try {
                let stillVictim = false
                try {
                  stillVictim = readFileSync(lockFile, "utf8") === state.text
                } catch {
                  stillVictim = false
                }
                if (stillVictim) rmSync(lockFile, { force: true })
                // Victim content is now permanently absent from `lockFile`; safe to sweep prior generations.
                for (let prev = 0; prev < gen; prev++) {
                  try {
                    rmSync(`${reapBase}.${prev}`, { force: true })
                  } catch {
                    // Already removed.
                  }
                }
              } finally {
                activeSessionLocks.delete(reapToken)
                try {
                  if (readFileSync(reapFile, "utf8") === reapContent) rmSync(reapFile, { force: true })
                } catch {
                  // Already removed.
                }
              }
              return { _tag: "Retry", wait: false }
            }
            const reapState = readLockState(reapFile, now)
            if (reapState._tag === "Missing") return { _tag: "Retry", wait: false }
            if (reapState._tag === "Live") return { _tag: "Retry", wait: true }
            // `reapState._tag === "Stale"`: leave this abandoned generation in place and advance to `gen + 1`.
          }
          return { _tag: "Retry", wait: true }
        },
        catch: (err) =>
          AgentError.make({ message: `cannot lock session: ${String(err)}`, provider: "host", cause: err })
      })
      if (step._tag === "Acquired") return { acquired: true as const, release, releaseSync }
      if (step._tag === "Held") return { owner: step.pid, release: Effect.void, releaseSync: () => undefined }
      if (step.wait) yield* Effect.sleep("10 millis")
    }
    return { owner: null, release: Effect.void, releaseSync: () => undefined }
  })
