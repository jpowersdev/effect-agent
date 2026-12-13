/**
 * `ClaudeSdk` without a process: plays back a JSONL recording made with
 * `ClaudeSdk.layer({ record })`.
 *
 * ```ts skip-type-checking
 * ClaudeAgent.layer().pipe(
 *   Layer.provide(ClaudeReplay.layerFile("test/fixtures/claude/simple-turn.jsonl")),
 *   Layer.provide(NodeServices.layer),
 * )
 * ```
 *
 * Each `open` takes the next recorded session (from its `ctl open` line).
 * When the client sends a message or calls a control method, the recorded
 * `in` frames up to the next recorded `out`/`ctl` line are emitted. The
 * client must make the same calls in the same order as the recorded run;
 * otherwise the call fails with a "replay diverged" error.
 *
 * Recorded message uuids are mapped, in order, to the uuids the client sends
 * (and recorded session ids to the client's), so `MessageId`s line up.
 *
 * Recorded `hook` lines (SDK hook calls) are replayed by calling the
 * session's own `Options.hooks` callbacks for that event, with the recorded
 * input, just before the `in` frame at the recorded position. Frames after it
 * wait for the callbacks, as the CLI would.
 *
 * What the callbacks return is passed to `ReplayOptions.onHook`; the model's
 * reply can't change in a replay. Client calls (`send`, `interrupt`,
 * `endInput`) are taken one at a time.
 *
 * `status` and `history` lines are served apart from the session lines:
 * `status` answers with each recorded status in turn (repeating the last),
 * `history` with the line recorded for that session id. Replayed sessions
 * have no process, so `pid` is none and `kill` ends the frames as a SIGKILL
 * would.
 *
 * @since 0.1.0
 */
import type { HookEvent, HookInput } from "@anthropic-ai/claude-agent-sdk"
import {
  Array as Arr,
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  pipe,
  type PlatformError,
  Predicate,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
  String as Str
} from "effect"
import * as Json from "../internal/json.ts"
import * as ClaudeSdk from "./ClaudeSdk.ts"

/**
 * One line of a JSONL recording.
 *
 * @since 0.13.0
 * @category models
 */
export type RecordLine = ClaudeSdk.RecordLine

/**
 * A parsed JSONL recording, one `RecordLine` per line.
 *
 * @since 0.1.0
 * @category models
 */
export type Recording = ReadonlyArray<RecordLine>

const hasDir = Schema.is(
  Schema.Struct({ dir: Schema.Literals(["out", "in", "ctl", "hook", "status", "history", "error"]) })
)

/** The SDK frames inside are the SDK's types; only the line's own shape (its `dir`) is checked. */
const isRecordLine = (value: unknown): value is ClaudeSdk.RecordLine => hasDir(value)

/**
 * Parse a JSONL recording; blank lines are skipped. Throws on a line that isn't a `RecordLine`.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parse = (text: string): Recording =>
  Arr.flatMap(Str.split(text, "\n"), (line, i) => {
    if (Str.trim(line) === "") return []
    const value = Option.getOrUndefined(Json.parse(line))
    if (!isRecordLine(value)) {
      throw new Error(`line ${i + 1} of the recording is not a recording line: ${Str.slice(0, 200)(line)}`)
    }
    return [value]
  })

/**
 * Read and parse a JSONL recording file. Dies on a line that isn't a `RecordLine`, as `parse` throws.
 *
 * @since 0.1.0
 * @category parsing
 */
export const load = (path: string): Effect.Effect<Recording, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.map(fs.readFileString(path), parse))

/**
 * @since 0.1.0
 * @category models
 */
export interface ReplayOptions {
  /**
   * Sessions `sessionExists` reports as present, besides those opened
   * earlier in this replay. `"all"` skips the resume precheck entirely.
   */
  readonly knownSessions?: ReadonlyArray<string> | "all"
  /** Reported CLI version; defaults to the first recorded `init` frame's. */
  readonly version?: string | null
  /** Each replayed hook call: the session's callbacks' outputs for the recorded input. A returned Effect is run before the replay goes on. */
  readonly onHook?: ((call: ReplayedHook) => void) | ((call: ReplayedHook) => Effect.Effect<void>)
}

/**
 * One replayed hook call, as passed to `ReplayOptions.onHook`.
 *
 * @since 0.1.0
 * @category models
 */
export interface ReplayedHook {
  readonly event: HookEvent
  readonly input: unknown
  /** What each of the session's callbacks for that event returned (none: the session has no such hook). */
  readonly outputs: ReadonlyArray<unknown>
  /** What the recorded run's callbacks returned. */
  readonly recorded: unknown
}

const diverged = (operation: string, expected: string, line: ClaudeSdk.RecordLine | undefined) =>
  ClaudeSdk.ClaudeSdkError.make({
    operation,
    message: `replay diverged: client called ${expected}, recording has ${
      line === undefined ? "nothing more" : line.dir === "ctl" ? `ctl ${line.call}` : line.dir
    }`,
    errorClass: "replay_diverged",
    signal: null,
    exitCode: null
  })

const recordedVersion = (recording: Recording): string | null => {
  for (const line of recording) {
    if (line.dir !== "in") continue
    const f = line.frame as { type?: unknown; subtype?: unknown; claude_code_version?: unknown }
    if (f.type === "system" && f.subtype === "init" && typeof f.claude_code_version === "string") {
      return f.claude_code_version
    }
  }
  return null
}

/**
 * `ClaudeSdk` playing back a recording.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (all: Recording, options: ReplayOptions = {}): Layer.Layer<ClaudeSdk.ClaudeSdk> =>
  Layer.sync(ClaudeSdk.ClaudeSdk, () => {
    const statuses = Arr.flatMap(all, (l) => (l.dir === "status" ? [l.status] : []))
    const histories = Arr.flatMap(all, (l) => (l.dir === "history" ? [l] : []))
    const recording = Arr.filter(all, (l) => l.dir !== "status" && l.dir !== "history")
    let statusCursor = 0
    let cursor = 0
    /** Recorded id -> client id (message uuids and session ids). */
    const ids = new Map<string, string>()
    const opened = new Set<string>()
    const recordedSessions = new Set(
      Arr.flatMap(
        recording,
        (
          l
        ) => (l.dir === "ctl" && l.call === "open" && typeof l.options.sessionId === "string" &&
            l.options.sessionId !== ""
          ? [l.options.sessionId]
          : [])
      )
    )

    const remap = <A>(value: A): A => {
      if (ids.size === 0) return value
      let text = Json.stringify(value)
      for (const [recorded, actual] of ids) if (recorded !== actual) text = Str.replaceAll(recorded, actual)(text)
      // The same value with ids swapped: still an `A`, which a JSON round trip can't show.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      return Option.getOrElse(Json.parse(text), () => value) as A
    }

    const open = (sdkOptions: Parameters<ClaudeSdk.ClaudeSdk["Service"]["open"]>[0]) =>
      Effect.gen(function*() {
        while (cursor < recording.length) {
          const l = recording[cursor]
          if (l.dir === "ctl" && l.call === "open") break
          cursor++
        }
        const header = recording[cursor]
        if (header === undefined || header.dir !== "ctl" || header.call !== "open") {
          return yield* diverged("open", "open", header)
        }
        cursor++
        if (header.options.sessionId !== undefined && sdkOptions.sessionId !== undefined) {
          ids.set(header.options.sessionId, sdkOptions.sessionId)
        }
        if (header.options.resume !== undefined && sdkOptions.resume !== undefined) {
          ids.set(header.options.resume, sdkOptions.resume)
        }
        if (sdkOptions.sessionId !== undefined) opened.add(sdkOptions.sessionId)

        const output = yield* Queue.unbounded<ClaudeSdk.Frame, ClaudeSdk.ClaudeSdkError | Cause.Done>()
        let ended = false
        // Aborted by `close` and `kill`, as the SDK aborts the hooks of a query that ends.
        const hooksScope = yield* Scope.make()
        const hooksSignal = yield* Effect.abortSignal.pipe(Scope.provide(hooksScope))
        const abortHooks = Scope.close(hooksScope, Exit.void)
        const one = yield* Semaphore.make(1)
        const withPermit = one.withPermits(1)

        // This session's hook calls, by the `in` frame they come before.
        const hooksAt = new Map<number, Array<Extract<ClaudeSdk.RecordLine, { dir: "hook" }>>>()
        for (let i = cursor; i < recording.length; i++) {
          const l = recording[i]
          if (l.dir === "ctl" && l.call === "open") break
          if (l.dir === "hook") hooksAt.set(l.position, [...(hooksAt.get(l.position) ?? []), l])
        }
        let received = 0

        const callHook = (line: Extract<ClaudeSdk.RecordLine, { dir: "hook" }>) =>
          Effect.gen(function*() {
            // A recorded hook input is what the SDK passed the recorded run's callbacks; it is not checked, as the frames aren't.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            const input = remap(line.input) as HookInput
            const toolUseId = Predicate.hasProperty(input, "tool_use_id") && typeof input.tool_use_id === "string"
              ? input.tool_use_id
              : undefined
            const callbacks = Arr.flatMap(sdkOptions.hooks?.[line.event] ?? [], (matcher) => matcher.hooks)
            const targets = line.index !== undefined
              ? (callbacks[line.index] !== undefined ? [callbacks[line.index]] : [])
              : callbacks
            const outputs: Array<unknown> = []
            for (const callback of targets) {
              const hookOutput: unknown = yield* Effect.tryPromise({
                try: () => callback(input, toolUseId, { signal: hooksSignal }),
                catch: (error) => ({ error: String(error) })
              }).pipe(Effect.catch((failure) => Effect.succeed(failure)))
              outputs.push(hookOutput)
            }
            const observed = options.onHook?.({ event: line.event, input, outputs, recorded: line.output })
            if (Effect.isEffect(observed)) yield* observed
          })

        /** Hook calls recorded before the `in` frame at `position` (all that are left, with `rest`). */
        const hooksBefore = (position: number, rest = false) =>
          Effect.suspend(() => {
            const due = rest
              ? pipe(
                hooksAt.entries(),
                Arr.filter(([at]) => at >= position),
                Arr.flatMap(([at, ls]) => (hooksAt.delete(at), ls))
              )
              : (hooksAt.get(position) ?? [])
            hooksAt.delete(position)
            return Effect.forEach(due, callHook, { concurrency: 1, discard: true })
          })

        /** Emit `in` frames until the next client action; returns a recorded transport error. */
        const advance = (ending: boolean): Effect.Effect<ClaudeSdk.ClaudeSdkError | undefined> =>
          Effect.gen(function*() {
            while (cursor < recording.length) {
              if (ended) return undefined
              const l = recording[cursor]
              if (l.dir === "ctl" && l.call === "open") break
              if (l.dir === "out" || l.dir === "ctl") {
                if (!ending) return undefined
                // Never replay turns the caller did not submit.
                ended = true
                Queue.endUnsafe(output)
                return undefined
              }
              cursor++
              if (l.dir === "in") {
                yield* hooksBefore(received)
                received++
                if (ended) return undefined
                Queue.offerUnsafe(output, remap(l.frame))
              } else if (l.dir === "error") {
                const error = ClaudeSdk.ClaudeSdkError.make(remap(l.error))
                ended = true
                Queue.failCauseUnsafe(output, Cause.fail(error))
                return error
              }
            }
            yield* hooksBefore(received, true)
            ended = true
            Queue.endUnsafe(output)
            return undefined
          })

        const expect = (operation: string, matches: (l: ClaudeSdk.RecordLine) => boolean) =>
          Effect.suspend(() => {
            const l = recording[cursor]
            if (ended || l === undefined || !matches(l)) return Effect.fail(diverged(operation, operation, l))
            cursor++
            return Effect.succeed(l)
          })

        const startError = yield* one.withPermit(advance(false))
        if (startError !== undefined) return yield* startError

        const killed = Effect.sync(() => {
          Queue.failCauseUnsafe(
            output,
            Cause.fail(
              ClaudeSdk.ClaudeSdkError.make({
                operation: "frames",
                message: "Claude Code process terminated by signal SIGKILL",
                errorClass: "process_killed_by_signal",
                signal: "SIGKILL",
                exitCode: null
              })
            )
          )
        })

        const query: ClaudeSdk.ClaudeQuery = {
          frames: Stream.fromQueue(output),
          send: (message) =>
            expect("send", (l) => l.dir === "out").pipe(
              Effect.tap((l) =>
                Effect.sync(() => {
                  const recorded = l.dir === "out" ? l.frame.uuid : undefined
                  if (recorded !== undefined && message.uuid !== undefined) ids.set(recorded, message.uuid)
                })
              ),
              Effect.andThen(advance(false)),
              Effect.asVoid,
              withPermit
            ),
          interrupt: expect("interrupt", (l) => l.dir === "ctl" && l.call === "interrupt").pipe(
            Effect.andThen(advance(false)),
            Effect.asVoid,
            withPermit
          ),
          endInput: Effect.suspend(() => {
            if (ended) return Effect.void
            const l = recording[cursor]
            if (l !== undefined && l.dir === "ctl" && l.call === "end") {
              cursor++
              return Effect.asVoid(advance(true))
            }
            if (l === undefined || (l.dir === "ctl" && l.call === "open")) return Effect.asVoid(advance(true))
            // Caller ended before recorded client actions: close cleanly without replaying unsubmitted turns.
            ended = true
            Queue.endUnsafe(output)
            return Effect.void
          }).pipe(withPermit),
          close: Effect.suspend(() => {
            ended = true
            return Effect.andThen(abortHooks, Effect.sync(() => Queue.endUnsafe(output)))
          }),
          pid: Option.none(),
          kill: Effect.suspend(() => {
            if (ended) return Effect.void
            ended = true
            return Effect.andThen(abortHooks, killed)
          })
        }
        yield* Effect.addFinalizer(() => query.close)
        return query
      })

    return ClaudeSdk.ClaudeSdk.of({
      open,
      sessionExists: ({ sessionId }) =>
        Effect.sync(
          () =>
            options.knownSessions === "all" ||
            opened.has(sessionId) ||
            recordedSessions.has(sessionId) ||
            (options.knownSessions ?? []).includes(sessionId)
        ),
      version: Effect.succeed(options.version !== undefined ? options.version : recordedVersion(recording)),
      status: () =>
        Effect.suspend(() => {
          const status = statuses[Math.min(statusCursor++, statuses.length - 1)]
          return status === undefined
            ? Effect.fail(diverged("status", "status", recording[cursor]))
            : Effect.succeed(status)
        }),
      history: ({ sessionId }) =>
        Effect.sync(() => {
          const line = Option.getOrUndefined(
            Arr.findFirst(histories, (l) => l.sessionId === sessionId || ids.get(l.sessionId) === sessionId)
          )
          return line?.history == null ? null : remap(line.history)
        })
    })
  })

/**
 * `layer` for a recording file, read when the layer is built.
 *
 * @since 0.1.0
 * @category layers
 */
export const layerFile = (
  path: string,
  options: ReplayOptions = {}
): Layer.Layer<ClaudeSdk.ClaudeSdk, never, FileSystem.FileSystem> =>
  // A recording that can't be read is a bug in the caller's setup.
  load(path).pipe(Effect.orDie, Effect.map((recording) => layer(recording, options)), Layer.unwrap)
