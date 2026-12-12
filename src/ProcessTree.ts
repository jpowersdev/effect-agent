/**
 * Stopping everything an agent started.
 *
 * A process-group kill is not enough: both Claude Code's Bash tool and Codex
 * start each command in a new session with its own process group. So every
 * agent process gets a unique `EFFECT_AGENT_PROCESS` variable, which
 * everything it starts inherits, and a sweep signals every live process
 * carrying it (Linux, via /proc).
 *
 * Elsewhere, or for a command that clears its environment, only the agent's
 * own process group is reached. A cgroup `Launcher` (`systemd-run --scope`)
 * closes that gap.
 *
 * The sweep reads /proc through `FileSystem`, so `markedProcesses`, `kill`
 * and `killNow` need one (`NodeServices.layer`, `BunServices.layer`).
 *
 * @since 0.1.0
 */
import { Array as Arr, Duration, Effect, FileSystem, Option, Schedule, String as Str } from "effect"
import { SecureRandom } from "effect/crypto"

/**
 * The environment variable that marks an agent process and everything it starts.
 *
 * @since 0.1.0
 * @category constants
 */
export const markerVariable = "EFFECT_AGENT_PROCESS"

/**
 * A fresh, unique value for `markerVariable`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const newMarker = (): string => SecureRandom.uuidV4Unsafe()

/** What `process.kill` throws: `code` says why. */
const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined

/**
 * Send a signal to a process (or, with a negative id, a process group). False when it is gone.
 *
 * @since 0.2.0
 * @category utils
 */
export const signal = (pid: number, sig: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(pid, sig)
    return true
  } catch (error) {
    // EPERM: it exists but isn't ours to signal.
    return errorCode(error) === "EPERM"
  }
}

/**
 * Whether a process is running (ours or not).
 *
 * @since 0.2.0
 * @category predicates
 */
export const isAlive = (pid: number): boolean => signal(pid, 0)

/** /proc files are bytes, not text: one character per byte. */
const latin1 = new TextDecoder("latin1")

/** A /proc file's bytes as text; none if the process is gone or not ours. */
const readProc = (fs: FileSystem.FileSystem, path: string): Effect.Effect<Option.Option<string>> =>
  fs.readFile(path).pipe(
    Effect.map((bytes) => latin1.decode(bytes)),
    Effect.option
  )

/**
 * Live processes whose environment carries `EFFECT_AGENT_PROCESS=<marker>` (Linux; elsewhere none).
 *
 * @since 0.1.0
 * @category utils
 */
export const markedProcesses = (marker: string): Effect.Effect<Array<number>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (process.platform !== "linux") return []
    const fs = yield* FileSystem.FileSystem
    const needle = `\0${markerVariable}=${marker}\0`
    const entries = yield* fs.readDirectory("/proc").pipe(Effect.orElseSucceed((): Array<string> => []))
    const found: Array<number> = []
    for (const entry of entries) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
      const environ = yield* readProc(fs, `/proc/${entry}/environ`)
      if (Option.isSome(environ) && Str.includes(needle)(`\0${environ.value}`)) found.push(Number(entry))
    }
    return found
  })

/** A process's group id (Linux, from /proc); undefined if it is gone or unknown. */
const processGroupOf = (pid: number): Effect.Effect<number | undefined, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const stat = yield* readProc(fs, `/proc/${pid}/stat`)
    if (Option.isNone(stat)) return undefined
    // `pid (comm) state ppid pgrp ...`; comm may hold spaces and parentheses.
    const afterComm = Str.slice(Option.getOrElse(Str.lastIndexOf(")")(stat.value), () => -1) + 2)(stat.value)
    const pgrp = Number(Str.split(" ")(afterComm)[2])
    return Number.isInteger(pgrp) ? pgrp : undefined
  })

/**
 * SIGTERM the process group of `pid` (when given) and every process carrying
 * `marker` (each process gets one SIGTERM), then SIGKILL whatever is left
 * after `grace`. Processes they start while stopping (carrying the marker)
 * are found and stopped too. A no-op once they are all gone.
 *
 * @since 0.1.0
 * @category utils
 */
export const kill = (
  marker: string,
  options: { readonly pid?: number | undefined; readonly grace?: Duration.Input } = {}
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const group = options.pid !== undefined ? -options.pid : undefined
    /** Marked processes already sent SIGTERM, so each is signalled at most once. */
    const signalled = new Set<number>()
    /** Marked processes still alive at the most recent `/proc` scan. */
    let live = new Set<number>()
    const signalAll = (pids: Iterable<number>, sig: NodeJS.Signals | 0) => {
      let alive = false
      for (const p of pids) alive = signal(p, sig) || alive
      return alive
    }
    /** Sweep /proc for marked processes not seen yet, and SIGTERM them (but not `skip`). Whether any is alive. */
    const terminateNew = Effect.fnUntraced(function*(skip: ReadonlySet<number> = new Set()) {
      const marked = yield* markedProcesses(marker)
      live = new Set(marked)
      const found = Arr.filter(marked, (p) => !signalled.has(p))
      for (const p of found) signalled.add(p)
      const sent = signalAll(
        Arr.filter(found, (p) => !skip.has(p)),
        "SIGTERM"
      )
      return sent || Arr.some(marked, isAlive)
    })
    // Sweep before signalling the group, so the members found now are exactly those the
    // group signal reaches: they aren't signalled twice. Anything found later is.
    const before = yield* markedProcesses(marker)
    const inGroup = new Set<number>()
    if (options.pid !== undefined) {
      for (const p of before) {
        const pgrp = yield* processGroupOf(p)
        if (pgrp === options.pid) inGroup.add(p)
      }
    }
    const groupAlive = group !== undefined && signal(group, "SIGTERM")
    const anyNew = yield* terminateNew(inGroup)
    if (!anyNew && !groupAlive) return
    // Until all are gone, sweeping /proc again for any they start (with the marker) while
    // stopping: every fourth check while some are alive (a sweep reads every process's
    // environ), and every time the known ones have gone (the group may live on through one).
    let checks = 0
    const allGone = Effect.gen(function*() {
      const knownAlive = signalAll(live, 0)
      const sweep = !knownAlive || ++checks % 4 === 0
      const swept = sweep ? yield* terminateNew() : false
      if (knownAlive || swept) return false
      return !(group !== undefined && signal(group, 0))
    })
    const done = yield* allGone.pipe(
      Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (gone) => gone }),
      Effect.timeoutOption(options.grace ?? Duration.seconds(3))
    )
    if (Option.isSome(done)) return
    // Only escalate to processes currently carrying the marker (never stale PIDs that may have been reused).
    const left = yield* markedProcesses(marker)
    if (group !== undefined) signal(group, "SIGKILL")
    signalAll(left, "SIGKILL")
  })

/**
 * SIGKILL the process group of `pid` (when given) and every process carrying `marker`, now.
 *
 * @since 0.1.0
 * @category utils
 */
export const killNow = (marker: string, pid?: number): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (pid !== undefined) signal(-pid, "SIGKILL")
    const marked = yield* markedProcesses(marker)
    for (const p of marked) signal(p, "SIGKILL")
  })
