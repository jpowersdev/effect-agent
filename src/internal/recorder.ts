/**
 * A JSONL recording of what a transport sent and received. Lines are
 * buffered in the order they are recorded (`record` is synchronous, so the
 * order is exact) and appended by a fiber every 200 ms, on `flush`, and when
 * the recorder's Scope closes. A write that fails is logged; the session
 * goes on.
 *
 * @internal
 */
import { Array as Arr, Effect, FileSystem, Path, type PlatformError, Schedule, Semaphore } from "effect"
import * as Json from "./json.ts"

/** @internal */
export interface Recorder {
  readonly record: (line: unknown) => void
  /** Append what has been recorded so far. */
  readonly flush: Effect.Effect<void>
}

/** @internal */
export const none: Recorder = { record: () => {}, flush: Effect.void }

/**
 * Record to `path` until the Scope closes. `truncate` empties the file first;
 * otherwise lines are appended to what is there.
 *
 * @internal
 */
export const make = Effect.fnUntraced(function*(
  path: string,
  options: {
    readonly truncate: boolean
    /** Appends `data` to the file. Tests use it to slow a write down. */
    readonly append?: (path: string, data: string) => Effect.Effect<void, PlatformError.PlatformError>
  }
) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const append = options.append ??
    ((file: string, data: string) => fs.writeFileString(file, data, { flag: "a", mode: 0o600 }))
  yield* fs.makeDirectory(paths.dirname(path), { recursive: true })
  if (options.truncate) {
    yield* fs.writeFileString(path, "", { mode: 0o600 })
    yield* fs.chmod(path, 0o600).pipe(Effect.ignore)
  } else if (options.append === undefined) {
    yield* fs.chmod(path, 0o600).pipe(Effect.ignore)
  }
  let buffer: Array<string> = []
  // One write at a time, so concurrent flushes can't reorder lines. A write,
  // once its lines are taken from the buffer, finishes before the next one
  // starts, even if its flush is interrupted (as the periodic one is when the
  // Scope closes): it is uninterruptible.
  const lock = yield* Semaphore.make(1)
  const flush = lock.withPermit(
    Effect.uninterruptible(
      Effect.suspend(() => {
        if (buffer.length === 0) return Effect.void
        const data = Arr.join(buffer, "")
        buffer = []
        return append(path, data).pipe(
          Effect.catch((error) => Effect.logError(`cannot write recording ${path}`, error))
        )
      })
    )
  )
  yield* Effect.addFinalizer(() => flush)
  yield* flush.pipe(Effect.repeat(Schedule.spaced("200 millis")), Effect.forkScoped)
  const recorder: Recorder = {
    record: (line) => {
      buffer.push(`${Json.stringify(line)}\n`)
    },
    flush
  }
  return recorder
})
