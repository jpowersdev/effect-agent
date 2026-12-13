/**
 * ProcessTree.kill against real processes (Linux via `/proc`; macOS via tracked
 * command process groups + `ps -E`) plus cross-platform unit tests for `ps`
 * parsing and PGID reuse safety.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProcessTree } from "../src/index.ts"
import { liveNode } from "./support/node.ts"

/** A marked process that, on SIGTERM, starts a detached child (which inherits the marker) and exits. */
const spawnsOnTerm = (marker: string) => {
  const script = `
    process.on("SIGTERM", () => {
      require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: "ignore" }).unref()
      setTimeout(() => process.exit(0), 20)
    })
    setInterval(() => {}, 1000)
    process.send?.("ready")
  `
  const child = spawn(process.execPath, ["-e", script], {
    env: { ...process.env, [ProcessTree.markerVariable]: marker },
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  })
  return Effect.callback<number>((resume) => {
    child.once("message", () => resume(Effect.succeed(child.pid!)))
  })
}

describe.skipIf(process.platform !== "linux")("ProcessTree.kill", () => {
  liveNode("stops every marked process, including one started while stopping", () =>
    Effect.gen(function*() {
      const marker = ProcessTree.newMarker()
      const pid = yield* spawnsOnTerm(marker)
      const before = yield* ProcessTree.markedProcesses(marker)
      expect(before).toEqual([pid])
      yield* ProcessTree.kill(marker, { grace: "3 seconds" })
      expect(ProcessTree.isAlive(pid)).toBe(false)
      const after = yield* ProcessTree.markedProcesses(marker)
      expect(after).toEqual([])
    }))

  liveNode("sends each process one SIGTERM", () =>
    Effect.gen(function*() {
      const marker = ProcessTree.newMarker()
      const log = join(mkdtempSync(join(tmpdir(), "ea-pt-")), "terms")
      // Counts its SIGTERMs, and takes a moment to exit, as a process cleaning up would.
      const script = `
        process.on("SIGTERM", () => {
          require("node:fs").appendFileSync(${JSON.stringify(log)}, "term\\n")
          setTimeout(() => process.exit(0), 200)
        })
        setInterval(() => {}, 1000)
        process.send?.("ready")
      `
      const child = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, [ProcessTree.markerVariable]: marker },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        detached: true
      })
      yield* Effect.callback<void>((resume) => {
        child.once("message", () => resume(Effect.void))
      })
      // Its own group too, as the providers pass it: still one SIGTERM.
      yield* ProcessTree.kill(marker, { pid: child.pid!, grace: "3 seconds" })
      expect(readFileSync(log, "utf8")).toBe("term\n")
    }))

  liveNode("a process started in the group after its SIGTERM gets one too", () =>
    Effect.gen(function*() {
      const marker = ProcessTree.newMarker()
      const log = join(mkdtempSync(join(tmpdir(), "ea-pt-")), "terms")
      const child = `
        process.on("SIGTERM", () => {
          require("node:fs").appendFileSync(${JSON.stringify(log)}, "child\\n")
          process.exit(0)
        })
        setInterval(() => {}, 1000)
        process.send("ready")
      `
      // A group leader that, on SIGTERM, starts a child in its own group (not detached),
      // and exits once the child is listening for SIGTERM itself (or has already gone:
      // a SIGTERM that arrives while it is still starting stops it before it listens).
      const script = `
        process.on("SIGTERM", () => {
          const c = require("node:child_process").spawn(process.execPath, ["-e", ${
        JSON.stringify(child)
      }], { stdio: ["ignore", "ignore", "ignore", "ipc"] })
          c.once("message", () => process.exit(0))
          c.once("exit", (_code, signal) => {
            require("node:fs").appendFileSync(${JSON.stringify(log)}, "exit:" + signal + "\\n")
            process.exit(0)
          })
        })
        setInterval(() => {}, 1000)
        process.send?.("ready")
      `
      const leader = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, [ProcessTree.markerVariable]: marker },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        detached: true
      })
      yield* Effect.callback<void>((resume) => {
        leader.once("message", () => resume(Effect.void))
      })
      const started = Date.now()
      yield* ProcessTree.kill(marker, { pid: leader.pid!, grace: "3 seconds" })
      // Stopped by a SIGTERM of its own (handled, or before it could be), not SIGKILLed at the end of the grace period.
      expect(readFileSync(log, "utf8")).toMatch(/^(child|exit:SIGTERM)\n/)
      expect(Date.now() - started).toBeLessThan(2_000)
      const remaining = yield* ProcessTree.markedProcesses(marker)
      expect(remaining).toEqual([])
    }))

  liveNode("a process started while its parent is still stopping gets a SIGTERM too", () =>
    Effect.gen(function*() {
      const marker = ProcessTree.newMarker()
      const log = join(mkdtempSync(join(tmpdir(), "ea-pt-")), "terms")
      const child = `
        process.on("SIGTERM", () => {
          require("node:fs").appendFileSync(${JSON.stringify(log)}, "child\\n")
          process.exit(0)
        })
        setInterval(() => {}, 1000)
        process.send("ready")
      `
      // On SIGTERM, the parent starts a cleanup child a little later and waits for it to exit.
      const script = `
        process.on("SIGTERM", () => setTimeout(() => {
          const c = require("node:child_process").spawn(process.execPath, ["-e", ${
        JSON.stringify(child)
      }], { stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true })
          c.once("exit", (_code, signal) => {
            require("node:fs").appendFileSync(${JSON.stringify(log)}, "exit:" + signal + "\\n")
            process.exit(0)
          })
        }, 150))
        setInterval(() => {}, 1000)
        process.send?.("ready")
      `
      const parent = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, [ProcessTree.markerVariable]: marker },
        stdio: ["ignore", "ignore", "ignore", "ipc"]
      })
      yield* Effect.callback<void>((resume) => {
        parent.once("message", () => resume(Effect.void))
      })
      const started = Date.now()
      yield* ProcessTree.kill(marker, { grace: "3 seconds" })
      expect(Date.now() - started).toBeLessThan(2_000)
      // A SIGTERM of its own: handled, or (while it was still starting) its default action.
      expect(readFileSync(log, "utf8")).toMatch(/^(child\n)?exit:(null|SIGTERM)\n$/)
      const remaining = yield* ProcessTree.markedProcesses(marker)
      expect(remaining).toEqual([])
    }))

  liveNode("is a no-op when nothing carries the marker", () => ProcessTree.kill(ProcessTree.newMarker()))
})

describe("ProcessTree macOS tracking logic", () => {
  it("parses `ps -A -o pid=,ppid=,pgid=` and skips malformed lines", () => {
    const table = ProcessTree.parsePsTable([
      "  1000    1 1000",
      " 71655 1000 71655",
      " 71657    1 71655",
      "  bad  line",
      ""
    ].join("\n"))
    expect(table.get(1000)).toEqual({ pid: 1000, ppid: 1, pgid: 1000 })
    expect(table.get(71655)).toEqual({ pid: 71655, ppid: 1000, pgid: 71655 })
    expect(table.get(71657)).toEqual({ pid: 71657, ppid: 1, pgid: 71655 })
    expect(table.size).toBe(3)
  })

  it("parses `ps -E` env tokens without matching prefixes or selfPid", () => {
    const marker = "abc-123"
    const output = [
      `  100 /usr/bin/node app.js PATH=/bin ${ProcessTree.markerVariable}=${marker} HOME=/tmp`,
      `  101 /usr/bin/node app.js ${ProcessTree.markerVariable}=${marker}-extra`,
      `  102 /usr/bin/python3 srv.py ${ProcessTree.markerVariable}=${marker}`,
      `  103 /usr/bin/node self.js ${ProcessTree.markerVariable}=${marker}`
    ].join("\n")
    expect(ProcessTree.parsePsEnv(output, marker, 103)).toEqual([100, 102])
  })

  it("tracks child process groups across shell reparenting and skips reused groups", () => {
    const recorded = new Map<number, Set<number>>()
    const selfPid = 500
    // Sample 1: agent (1000) spawns a setsid command shell (71655, pgid 71655).
    const sample1 = ProcessTree.parsePsTable([
      "  500    1   500",
      " 1000  500  1000",
      "71655 1000 71655",
      "71657 71655 71655"
    ].join("\n"))
    ProcessTree.updateTrackedGroups(recorded, sample1, 1000, selfPid)
    expect(recorded.get(71655)).toEqual(new Set([71655, 71657]))

    // Sample 2: shell 71655 exits; sleep 71657 is reparented to launchd (ppid 1) in pgid 71655.
    const sample2 = ProcessTree.parsePsTable([
      "  500    1   500",
      " 1000  500  1000",
      "71657    1 71655"
    ].join("\n"))
    ProcessTree.updateTrackedGroups(recorded, sample2, 1000, selfPid)
    expect(ProcessTree.selectSafeGroups(recorded, sample2, new Set(), 1000, selfPid)).toEqual([71655])

    // Sample 3: sleep 71657 exits (group empties) -> pruned so later reuse is never hit.
    const sample3 = ProcessTree.parsePsTable([
      "  500    1   500",
      " 1000  500  1000"
    ].join("\n"))
    ProcessTree.updateTrackedGroups(recorded, sample3, 1000, selfPid)
    expect(recorded.size).toBe(0)

    // Unrelated group whose recorded member exited and whose PGID was reused is NOT selected.
    const reusedRecorded = new Map<number, Set<number>>([[88888, new Set([88889])]])
    const sampleReused = ProcessTree.parsePsTable([
      "  500    1   500",
      " 1000  500  1000",
      "88888    1 88888"
    ].join("\n"))
    expect(ProcessTree.selectSafeGroups(reusedRecorded, sampleReused, new Set(), 1000, selfPid)).toEqual([])
    // Unless a live member carries the marker.
    expect(ProcessTree.selectSafeGroups(reusedRecorded, sampleReused, new Set([88888]), 1000, selfPid)).toEqual([
      88888
    ])
  })
})

describe.skipIf(process.platform !== "darwin")("ProcessTree.kill (macOS)", () => {
  liveNode(
    "sweeps a command's detached background `(sleep 300 &)` via tracked process groups",
    () =>
      Effect.gen(function*() {
        const marker = ProcessTree.newMarker()
        const dir = mkdtempSync(join(tmpdir(), "ea-pt-mac-"))
        const pidFile = join(dir, "sleep.pid")
        const shCmd = `(sleep 300 & echo $! > ${JSON.stringify(pidFile)}); sleep 0.5`
        // Fake agent CLI (detached) that spawns a setsid shell running `(sleep 300 &)` whose shell exits.
        const agentScript = `
          const { spawn } = require("node:child_process")
          const { existsSync, readFileSync } = require("node:fs")
          const pidFile = ${JSON.stringify(pidFile)}
          const sh = spawn("/bin/sh", ["-c", ${JSON.stringify(shCmd)}], { detached: true, stdio: "ignore" })
          sh.unref()
          const poll = setInterval(() => {
            if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "") {
              clearInterval(poll)
              process.send?.("ready")
            }
          }, 20)
          setInterval(() => {}, 1000)
        `
        const agent = spawn(process.execPath, ["-e", agentScript], {
          env: { ...process.env, [ProcessTree.markerVariable]: marker },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          detached: true
        })
        const agentPid = agent.pid!
        const ready = new Promise<void>((resolve, reject) => {
          agent.once("message", () => resolve())
          agent.once("exit", (code, sig) => reject(new Error(`fake agent exited early (${sig ?? code})`)))
        })
        const tracker = yield* ProcessTree.track(() => agentPid, { interval: "100 millis" })
        yield* Effect.promise(() => ready)
        yield* tracker.sample
        const sleepPid = Number(readFileSync(pidFile, "utf8").trim())
        expect(Number.isInteger(sleepPid) && sleepPid > 0).toBe(true)
        // Wait for the wrapper shell to exit so `sleep` is reparented to launchd (ppid 1).
        yield* Effect.sleep("700 millis")
        expect(ProcessTree.isAlive(sleepPid)).toBe(true)

        yield* ProcessTree.kill(marker, { pid: agentPid, grace: "3 seconds", groups: tracker.groups() })
        expect(ProcessTree.isAlive(agentPid)).toBe(false)
        expect(ProcessTree.isAlive(sleepPid)).toBe(false)
      }).pipe(Effect.scoped),
    15_000
  )

  liveNode("sweeps a reparented `setsid` node process carrying the marker via `ps -E`", () =>
    Effect.gen(function*() {
      const marker = ProcessTree.newMarker()
      const dir = mkdtempSync(join(tmpdir(), "ea-pt-mac-node-"))
      const pidFile = join(dir, "orphan.pid")
      const launcherScript = `
        const { spawn } = require("node:child_process")
        const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          detached: true,
          stdio: "ignore",
          env: process.env
        })
        require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(orphan.pid))
        orphan.unref()
        process.exit(0)
      `
      const launcher = spawn(process.execPath, ["-e", launcherScript], {
        env: { ...process.env, [ProcessTree.markerVariable]: marker },
        stdio: "ignore"
      })
      yield* Effect.callback<void>((resume) => {
        launcher.once("exit", () => resume(Effect.void))
      })
      const orphanPid = Number(readFileSync(pidFile, "utf8").trim())
      expect(ProcessTree.isAlive(orphanPid)).toBe(true)
      const found = yield* ProcessTree.markedProcesses(marker)
      expect(found).toContain(orphanPid)

      yield* ProcessTree.kill(marker, { grace: "3 seconds" })
      expect(ProcessTree.isAlive(orphanPid)).toBe(false)
    }))

  liveNode("does not signal an unrelated process whose PGID was reused", () =>
    Effect.gen(function*() {
      const marker = ProcessTree.newMarker()
      const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
        detached: true
      })
      const unrelatedPid = unrelated.pid!
      try {
        expect(ProcessTree.isAlive(unrelatedPid)).toBe(true)
        // Simulate a stale tracked group whose recorded member exited (dead PID 999999)
        // and whose PGID matches `unrelatedPid` (which carries no marker and is not a child).
        const staleGroups = new Map<number, Set<number>>([[unrelatedPid, new Set([999999])]])
        yield* ProcessTree.kill(marker, { grace: "1 second", groups: staleGroups })
        expect(ProcessTree.isAlive(unrelatedPid)).toBe(true)
      } finally {
        ProcessTree.signal(-unrelatedPid, "SIGKILL")
      }
    }))
})
