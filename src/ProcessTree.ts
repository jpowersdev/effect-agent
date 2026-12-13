/**
 * Stopping everything an agent started.
 *
 * A process-group kill is not enough: both Claude Code's Bash tool and Codex
 * start each command in a new session with its own process group. So every
 * agent process gets a unique `EFFECT_AGENT_PROCESS` variable, which
 * everything it starts inherits, and a sweep signals every live process
 * carrying it (Linux via `/proc`; macOS via `ps -E` combined with recorded
 * child process groups from `track`).
 *
 * Elsewhere, or for a command that clears its environment, only the agent's
 * own process group is reached. A cgroup `Launcher` (`systemd-run --scope`)
 * closes that gap on Linux.
 *
 * The Linux sweep reads `/proc` through `FileSystem`, so `markedProcesses`,
 * `kill` and `killNow` need one (`NodeServices.layer`, `BunServices.layer`).
 *
 * @since 0.1.0
 */
import {
  Array as Arr,
  Duration,
  Effect,
  FileSystem,
  Option,
  Queue,
  Schedule,
  type Scope,
  Semaphore,
  String as Str
} from "effect"
import { SecureRandom } from "effect/crypto"
import { spawn } from "./internal/node.ts"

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
 * One row of `ps -A -o pid=,ppid=,pgid=`.
 *
 * @internal
 */
export interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
}

const psTimeout = Duration.seconds(5)

const runPs = (args: ReadonlyArray<string>): Effect.Effect<string> =>
  Effect.callback<string>((resume) => {
    let settled = false
    const finish = (value: string) => {
      if (settled) return
      settled = true
      resume(Effect.succeed(value))
    }
    let child
    try {
      child = spawn("/bin/ps", [...args], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    } catch {
      finish("")
      return Effect.void
    }
    let stdout = ""
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.once("error", () => finish(""))
    child.once("close", (code) => finish(code === 0 ? stdout : ""))
    return Effect.sync(() => {
      if (!settled) {
        settled = true
        try {
          child.kill("SIGKILL")
        } catch {
          // Already exited.
        }
      }
    })
  }).pipe(Effect.timeoutOrElse({ duration: psTimeout, orElse: () => Effect.succeed("") }))

/**
 * Parse `ps -A -o pid=,ppid=,pgid=` output into a pid-indexed table.
 *
 * @internal
 */
export const parsePsTable = (output: string): ReadonlyMap<number, ProcessRow> => {
  const table = new Map<number, ProcessRow>()
  for (const rawLine of Str.split("\n")(output)) {
    const line = Str.trim(rawLine)
    if (line === "") continue
    const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgid = Number(match[3])
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0 && Number.isInteger(pgid) && pgid > 0) {
      table.set(pid, { pid, ppid, pgid })
    }
  }
  return table
}

/**
 * Parse `ps -E -ww -o pid=,command=` output and return PIDs carrying `EFFECT_AGENT_PROCESS=<marker>`.
 *
 * @internal
 */
export const parsePsEnv = (output: string, marker: string, selfPid: number = process.pid): Array<number> => {
  const needle = ` ${markerVariable}=${marker} `
  const found: Array<number> = []
  for (const rawLine of Str.split("\n")(output)) {
    const line = Str.trimStart(rawLine)
    if (line === "") continue
    const match = /^(\d+)\s+(.*)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) continue
    if (Str.includes(needle)(` ${match[2]} `)) found.push(pid)
  }
  return found
}

const readPsTable: Effect.Effect<ReadonlyMap<number, ProcessRow>> = runPs(["-A", "-o", "pid=,ppid=,pgid="]).pipe(
  Effect.map(parsePsTable)
)

const descendantsOf = (
  table: ReadonlyMap<number, ProcessRow>,
  rootPid: number
): Array<ProcessRow> => {
  const childrenByPpid = new Map<number, Array<ProcessRow>>()
  for (const row of table.values()) {
    const list = childrenByPpid.get(row.ppid)
    if (list !== undefined) list.push(row)
    else childrenByPpid.set(row.ppid, [row])
  }
  const seen = new Set<number>([rootPid])
  const queue: Array<number> = [rootPid]
  const out: Array<ProcessRow> = []
  while (queue.length > 0) {
    const parent = queue.shift()!
    const children = childrenByPpid.get(parent)
    if (children === undefined) continue
    for (const child of children) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      out.push(child)
      queue.push(child.pid)
    }
  }
  return out
}

const groupMembersMap = (table: ReadonlyMap<number, ProcessRow>): Map<number, Array<ProcessRow>> => {
  const byPgid = new Map<number, Array<ProcessRow>>()
  for (const row of table.values()) {
    const list = byPgid.get(row.pgid)
    if (list !== undefined) list.push(row)
    else byPgid.set(row.pgid, [row])
  }
  return byPgid
}

/**
 * Update `recorded` (`pgid -> member pids`) from a fresh process table snapshot:
 * records every non-root process group led by or containing a descendant of `rootPid`,
 * extends continuously-live groups with newly spawned orphans, and prunes groups that
 * have emptied so a later PGID reuse cannot match them.
 *
 * @internal
 */
export const updateTrackedGroups = (
  recorded: Map<number, Set<number>>,
  table: ReadonlyMap<number, ProcessRow>,
  rootPid: number,
  selfPid: number = process.pid
): void => {
  const selfPgid = table.get(selfPid)?.pgid
  const rootPgid = table.get(rootPid)?.pgid ?? rootPid
  const byPgid = groupMembersMap(table)

  // Prune groups that emptied; keep growing groups that stayed continuously alive.
  for (const [pgid, members] of recorded) {
    const live = byPgid.get(pgid)
    if (live === undefined || live.length === 0) {
      recorded.delete(pgid)
      continue
    }
    const continuous = Arr.some(live, (m) => members.has(m.pid) || m.ppid === rootPid) ||
      Arr.every(live, (m) => m.pid !== pgid)
    if (continuous) {
      for (const m of live) members.add(m.pid)
    } else {
      recorded.delete(pgid)
    }
  }

  for (const desc of descendantsOf(table, rootPid)) {
    const pgid = desc.pgid
    if (pgid <= 1 || pgid === rootPgid || pgid === selfPgid) continue
    let members = recorded.get(pgid)
    if (members === undefined) {
      members = new Set<number>()
      recorded.set(pgid, members)
    }
    members.add(desc.pid)
    for (const m of byPgid.get(pgid) ?? []) members.add(m.pid)
  }
}

/**
 * Choose which tracked process groups are still safe to signal: each group must still
 * have a live member we recorded, a live marked member, or a live direct child of `rootPid`.
 * Also includes any live non-root group currently containing a descendant of `rootPid`.
 *
 * @internal
 */
export const selectSafeGroups = (
  recorded: ReadonlyMap<number, ReadonlySet<number>>,
  table: ReadonlyMap<number, ProcessRow>,
  marked: ReadonlySet<number>,
  rootPid: number | undefined,
  selfPid: number = process.pid
): Array<number> => {
  const selfPgid = table.get(selfPid)?.pgid
  const rootPgid = rootPid !== undefined ? (table.get(rootPid)?.pgid ?? rootPid) : undefined
  const byPgid = groupMembersMap(table)
  const safe = new Set<number>()

  if (rootPid !== undefined) {
    for (const desc of descendantsOf(table, rootPid)) {
      if (desc.pgid > 1 && desc.pgid !== rootPgid && desc.pgid !== selfPgid) safe.add(desc.pgid)
    }
  }

  for (const [pgid, members] of recorded) {
    if (pgid <= 1 || pgid === rootPgid || pgid === selfPgid) continue
    const live = byPgid.get(pgid)
    if (live === undefined || live.length === 0) continue
    const verified = Arr.some(
      live,
      (m) => members.has(m.pid) || marked.has(m.pid) || (rootPid !== undefined && m.ppid === rootPid)
    )
    if (verified) safe.add(pgid)
  }

  return Array.from(safe)
}

/**
 * Tracks descendant process groups while a session runs on macOS.
 *
 * @since 0.12.2
 * @category models
 */
export interface Tracker {
  /** Sample the process table now (no-op off macOS). */
  readonly sample: Effect.Effect<void>
  /** Request a non-blocking background sample (e.g. on tool call/result). */
  readonly nudge: () => void
  /** Recorded non-root process groups (`pgid -> member pids`). */
  readonly groups: () => ReadonlyMap<number, ReadonlySet<number>>
}

const emptyGroups: ReadonlyMap<number, ReadonlySet<number>> = new Map()
const noopTracker: Tracker = {
  sample: Effect.void,
  nudge: () => {},
  groups: () => emptyGroups
}

/**
 * Track process groups started under `rootPid` while a session runs (macOS only;
 * no-op elsewhere, where `/proc` already finds every marked process).
 * Samples periodically in the scope and whenever `nudge()` or `sample` is invoked.
 *
 * @since 0.12.2
 * @category utils
 */
export const track = (
  rootPid: () => number | undefined,
  options?: { readonly interval?: Duration.Input }
): Effect.Effect<Tracker, never, Scope.Scope> =>
  Effect.gen(function*() {
    if (process.platform !== "darwin") return noopTracker
    const recorded = new Map<number, Set<number>>()
    const semaphore = yield* Semaphore.make(1)
    const triggers = yield* Queue.sliding<void>(1)
    const sampleOnce = semaphore.withPermits(1)(
      Effect.gen(function*() {
        const pid = rootPid()
        if (pid === undefined) return
        const table = yield* readPsTable
        updateTrackedGroups(recorded, table, pid)
      })
    )
    const interval = Duration.fromInputUnsafe(options?.interval ?? Duration.seconds(1))
    yield* Effect.forever(
      Queue.take(triggers).pipe(
        Effect.timeoutOption(interval),
        Effect.andThen(sampleOnce)
      )
    ).pipe(Effect.forkScoped)
    return {
      sample: sampleOnce,
      nudge: () => {
        Queue.offerUnsafe(triggers, undefined)
      },
      groups: () => {
        const copy = new Map<number, Set<number>>()
        for (const [pgid, members] of recorded) copy.set(pgid, new Set(members))
        return copy
      }
    }
  })

/**
 * Live processes whose environment carries `EFFECT_AGENT_PROCESS=<marker>` (Linux via `/proc`,
 * macOS via `ps -E`; elsewhere none).
 *
 * @since 0.1.0
 * @category utils
 */
export const markedProcesses = (marker: string): Effect.Effect<Array<number>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (process.platform === "darwin") {
      const uid = process.getuid?.()
      const args = uid !== undefined
        ? ["-E", "-ww", "-o", "pid=,command=", "-u", String(uid)]
        : ["-E", "-ww", "-o", "pid=,command="]
      const out = yield* runPs(args)
      return parsePsEnv(out, marker)
    }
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
 * Options for `ProcessTree.kill`.
 *
 * @since 0.12.2
 * @category models
 */
export interface KillOptions {
  readonly pid?: number | undefined
  readonly grace?: Duration.Input
  /**
   * Recorded descendant process groups (`pgid -> member pids`) from `track`.
   * Before signalling a group on macOS, `kill` verifies it still has a recorded member,
   * a marked member, or a direct child of `pid`, so a reused PGID is never signalled.
   */
  readonly groups?: ReadonlyMap<number, ReadonlySet<number>>
}

/**
 * SIGTERM the process group of `pid` (when given), any verified tracked command groups
 * on macOS, and every process carrying `marker` (each process gets one SIGTERM), then
 * SIGKILL whatever is left after `grace`. Processes they start while stopping (carrying
 * the marker) are found and stopped too. A no-op once they are all gone.
 *
 * @since 0.1.0
 * @category utils
 */
export const kill = (
  marker: string,
  options: KillOptions = {}
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const isDarwin = process.platform === "darwin"
    const group = options.pid !== undefined ? -options.pid : undefined
    /** Marked processes already sent SIGTERM, so each is signalled at most once. */
    const signalled = new Set<number>()
    /** Marked processes still alive at the most recent scan. */
    let live = new Set<number>()
    /** Tracked non-root process groups signalled on macOS (positive PGIDs). */
    const signalledGroups = new Set<number>()
    const signalAll = (pids: Iterable<number>, sig: NodeJS.Signals | 0) => {
      let alive = false
      for (const p of pids) alive = signal(p, sig) || alive
      return alive
    }
    /** Sweep for marked processes not seen yet, and SIGTERM them (but not `skip`). Whether any is alive. */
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
    // Sweep before signalling groups, so the members found now are exactly those the
    // group signals reach: they aren't signalled twice. Anything found later is.
    const before = yield* markedProcesses(marker)
    const inGroup = new Set<number>()
    let extraGroups: Array<number> = []
    if (isDarwin) {
      const table = yield* readPsTable
      const beforeSet = new Set(before)
      extraGroups = selectSafeGroups(options.groups ?? emptyGroups, table, beforeSet, options.pid)
      const targetPgids = new Set<number>(extraGroups)
      if (options.pid !== undefined) targetPgids.add(table.get(options.pid)?.pgid ?? options.pid)
      for (const p of before) {
        const pgrp = table.get(p)?.pgid
        if (pgrp !== undefined && targetPgids.has(pgrp)) inGroup.add(p)
      }
    } else if (options.pid !== undefined) {
      for (const p of before) {
        const pgrp = yield* processGroupOf(p)
        if (pgrp === options.pid) inGroup.add(p)
      }
    }
    let groupsAlive = group !== undefined && signal(group, "SIGTERM")
    for (const pgid of extraGroups) {
      signalledGroups.add(pgid)
      groupsAlive = signal(-pgid, "SIGTERM") || groupsAlive
    }
    const anyNew = yield* terminateNew(inGroup)
    if (!anyNew && !groupsAlive) return
    // Until all are gone, sweeping again for any they start (with the marker) while
    // stopping: every fourth check while some are alive, and every time the known ones
    // have gone (a group may live on through one).
    let checks = 0
    const allGone = Effect.gen(function*() {
      const knownAlive = signalAll(live, 0)
      const sweep = !knownAlive || ++checks % 4 === 0
      const swept = sweep ? yield* terminateNew() : false
      if (knownAlive || swept) return false
      if (group !== undefined && signal(group, 0)) return false
      for (const pgid of signalledGroups) {
        if (signal(-pgid, 0)) return false
      }
      return true
    })
    const done = yield* allGone.pipe(
      Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (gone) => gone }),
      Effect.timeoutOption(options.grace ?? Duration.seconds(3))
    )
    if (Option.isSome(done)) return
    // Only escalate to processes currently carrying the marker and groups still verified
    // as ours (never stale PIDs or reused PGIDs).
    const left = yield* markedProcesses(marker)
    if (group !== undefined) signal(group, "SIGKILL")
    if (isDarwin && (options.groups !== undefined || options.pid !== undefined)) {
      const table = yield* readPsTable
      const safeLeft = selectSafeGroups(options.groups ?? emptyGroups, table, new Set(left), options.pid)
      for (const pgid of safeLeft) signal(-pgid, "SIGKILL")
    }
    signalAll(left, "SIGKILL")
  })

/**
 * SIGKILL the process group of `pid` (when given), any verified tracked command groups
 * on macOS, and every process carrying `marker`, now.
 *
 * @since 0.1.0
 * @category utils
 */
export const killNow = (
  marker: string,
  pid?: number,
  options?: { readonly groups?: ReadonlyMap<number, ReadonlySet<number>> }
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (pid !== undefined) signal(-pid, "SIGKILL")
    const marked = yield* markedProcesses(marker)
    if (process.platform === "darwin" && (options?.groups !== undefined || pid !== undefined)) {
      const table = yield* readPsTable
      const safeGroups = selectSafeGroups(options?.groups ?? emptyGroups, table, new Set(marked), pid)
      for (const pgid of safeGroups) signal(-pgid, "SIGKILL")
    }
    for (const p of marked) signal(p, "SIGKILL")
  })
