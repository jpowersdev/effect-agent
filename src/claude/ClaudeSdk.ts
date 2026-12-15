/**
 * Transport for Claude Code: one `query()` from `@anthropic-ai/claude-agent-sdk`
 * in streaming-input mode, as an Effect service.
 *
 * ```ts skip-type-checking
 * import { ClaudeSdk } from "@jpowersdev/effect-agent/claude"
 * ClaudeSdk.layer({ record: "/tmp/run.jsonl" })
 * ```
 *
 * `open` spawns the CLI, waits for its initialize handshake and returns a
 * `ClaudeQuery`: push user messages, read raw frames, interrupt, end. Closing
 * the Scope closes the query (the SDK ends stdin, then kills the process after
 * a short grace), waits for the frame pump to finish, then kills the process
 * group, so commands the agent left running stop too.
 *
 * The CLI is spawned here (the SDK's `spawnClaudeCodeProcess`), detached into
 * its own process group, with the command wrapped by a `Launcher.Wrap`.
 *
 * Claude Code's Bash tool starts each command in a new session (its own
 * process group), so killing the CLI's group alone would leave `(cmd &)`
 * running. The CLI is also given a unique `EFFECT_AGENT_PROCESS` variable,
 * which every process it starts inherits, and on Linux processes carrying it
 * are killed too.
 *
 * `status` and `history` are the account and transcript reads `ClaudeAgent`
 * needs outside a session.
 *
 * With `record`, every frame (and every status/history answer, and every
 * SDK hook call with what it returned) is appended to a JSONL file that
 * `ClaudeReplay.layer` can play back without a process.
 *
 * @since 0.1.0
 */
import {
  type AccountInfo,
  getSessionInfo,
  getSessionMessages,
  type HookCallbackMatcher,
  type HookEvent,
  type Options,
  query as sdkQuery,
  type SDKControlGetUsageResponse,
  type SDKMessage,
  type SDKSessionInfo,
  type SDKUserMessage,
  type SessionMessage,
  type SessionStore,
  type SessionStoreEntry,
  type SpawnedProcess,
  type SpawnOptions
} from "@anthropic-ai/claude-agent-sdk"
import {
  Array as Arr,
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  pipe,
  Predicate,
  Queue,
  Record,
  Schema,
  Scope,
  Stream,
  String as Str
} from "effect"
import * as Env from "../internal/env.ts"
import * as Json from "../internal/json.ts"
import { type ChildProcess, homedir, spawn as nodeSpawn } from "../internal/node.ts"
import * as Recorder from "../internal/recorder.ts"
import type * as Launcher from "../Launcher.ts"
import * as ProcessTree from "../ProcessTree.ts"

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/**
 * A `command_lifecycle` frame's state.
 *
 * @since 0.1.0
 * @category models
 */
export const LifecycleState = Schema.Literals(["queued", "started", "completed", "cancelled", "discarded", "refused"])
/**
 * @since 0.1.0
 * @category models
 */
export type LifecycleState = typeof LifecycleState.Type

/**
 * `command_lifecycle` frames (capability `msg_lifecycle_v1`). Not part of the
 * SDK's `SDKMessage` union, so frames are checked against this with `decodeLifecycle`.
 *
 * @since 0.1.0
 * @category models
 */
export const CommandLifecycle = Schema.Struct({
  type: Schema.Literal("command_lifecycle"),
  command_uuid: Schema.String,
  state: LifecycleState,
  uuid: Schema.optionalKey(Schema.String),
  session_id: Schema.optionalKey(Schema.String)
})
/**
 * @since 0.1.0
 * @category models
 */
export type CommandLifecycle = typeof CommandLifecycle.Type

/**
 * Anything the CLI writes to us.
 *
 * @since 0.1.0
 * @category models
 */
export type Frame = SDKMessage | CommandLifecycle

const isLifecycle = Schema.is(CommandLifecycle)

/**
 * A frame as a `CommandLifecycle`, or undefined if it isn't one.
 *
 * @internal
 */
export const decodeLifecycle = (
  frame: unknown
): CommandLifecycle | undefined => (isLifecycle(frame) ? frame : undefined)

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A failure of an SDK call, the CLI process or a replay.
 *
 * @since 0.1.0
 * @category errors
 */
export class ClaudeSdkError
  extends Schema.TaggedError<ClaudeSdkError, { readonly brand: unique symbol }>()("ClaudeSdkError", {
    operation: Schema.String,
    message: Schema.String,
    /** The SDK's own tag, e.g. `process_killed_by_signal`, `process_exited_nonzero`, `error_result`. */
    errorClass: Schema.NullOr(Schema.String),
    signal: Schema.NullOr(Schema.String),
    exitCode: Schema.NullOr(Schema.Finite)
  })
{}

const isSdkError = Schema.is(ClaudeSdkError)

/**
 * Map whatever `operation` threw to a `ClaudeSdkError`; a `ClaudeSdkError` passes through.
 *
 * @internal
 */
export const toSdkError = (operation: string) => (cause: unknown): ClaudeSdkError => {
  if (isSdkError(cause)) return cause
  const c: { readonly [key: PropertyKey]: unknown } = Predicate.isObject(cause) ? cause : {}
  return ClaudeSdkError.make({
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    errorClass: typeof c.errorClass === "string" ? c.errorClass : null,
    signal: typeof c.signal === "string" ? c.signal : null,
    exitCode: typeof c.exitCode === "number" ? c.exitCode : null
  })
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

/**
 * The subset of `Options` written to a recording's `open` line (for id remapping on replay).
 *
 * @since 0.1.0
 * @category models
 */
export interface RecordedOpen {
  readonly sessionId?: string
  readonly resume?: string
  readonly model?: string
}

/**
 * One line of a JSONL recording.
 *
 * - `in`, `out` and `ctl interrupt`: the frames themselves.
 * - `ctl open` and `ctl end`: session boundaries.
 * - `error`: a thrown transport error.
 * - `hook`: one call of an SDK hook callback (`Options.hooks`). Its event, the
 *   input the CLI passed, what the callback returned, and `position`: the
 *   number of `in` frames the session had received when the CLI called it.
 *   It is written when the callback returns, so it may come after later
 *   lines; replay goes by `position`.
 *
 * @since 0.1.0
 * @category models
 */
export type RecordLine =
  | { readonly dir: "out"; readonly frame: SDKUserMessage }
  | { readonly dir: "in"; readonly frame: Frame }
  | { readonly dir: "ctl"; readonly call: "interrupt" | "end" }
  | { readonly dir: "ctl"; readonly call: "open"; readonly options: RecordedOpen }
  | {
    readonly dir: "hook"
    readonly event: HookEvent
    readonly position: number
    /** Index of the recorded callback within `hooks[event]` (omitted in older recordings). */
    readonly index?: number
    readonly input: unknown
    readonly output: unknown
  }
  | { readonly dir: "status"; readonly status: StatusSnapshot }
  | {
    readonly dir: "history"
    readonly sessionId: string
    readonly cwd: string
    readonly history: HistorySnapshot | null
  }
  | {
    readonly dir: "error"
    readonly error: {
      readonly operation: string
      readonly message: string
      readonly errorClass: string | null
      readonly signal: string | null
      readonly exitCode: number | null
    }
  }

/**
 * The recording line for a transport error.
 *
 * @internal
 */
export const errorLine = (e: ClaudeSdkError): RecordLine => ({
  dir: "error",
  error: {
    operation: e.operation,
    message: e.message,
    errorClass: e.errorClass,
    signal: e.signal,
    exitCode: e.exitCode
  }
})

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Claude Code's `~/.claude/projects/<dir>` name for a cwd: every non-alphanumeric becomes `-`; long paths get a hash suffix.
 *
 * @internal
 */
export const encodeProjectDir = (cwd: string): string => {
  const encoded = Str.replace(/[^a-zA-Z0-9]/g, "-")(cwd)
  if (encoded.length <= 200) return encoded
  let hash = 0
  for (let i = 0; i < cwd.length; i++) {
    hash = ((hash << 5) - hash + Option.getOrElse(Str.charCodeAt(cwd, i), () => 0)) | 0
  }
  return `${Str.slice(0, 200)(encoded)}-${Math.abs(hash).toString(36)}`
}

/**
 * `$CLAUDE_CONFIG_DIR`, if set (read through `Config`, so a `ConfigProvider` can supply it).
 *
 * @internal
 */
export const configDirFromEnv: Effect.Effect<string | undefined> = Env.variable("CLAUDE_CONFIG_DIR")

/**
 * The transcript file the CLI writes for a session. `configDir` defaults to `$CLAUDE_CONFIG_DIR` or `~/.claude`.
 *
 * @internal
 */
export const transcriptPath = (
  cwd: string,
  sessionId: string,
  /** `undefined`: inherit `$CLAUDE_CONFIG_DIR` or `~/.claude`; `null`: explicitly unset (`~/.claude`). */
  configDir?: string | null
): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const fromEnv = configDir === undefined ? yield* configDirFromEnv : undefined
    const explicit = configDir !== null && configDir !== undefined && configDir !== "" ? configDir : undefined
    const envDir = fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined
    const root = explicit ?? envDir ?? paths.join(homedir(), ".claude")
    const canonicalCwd = yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => paths.resolve(cwd)))
    return paths.join(Str.normalize("NFC")(root), "projects", encodeProjectDir(canonicalCwd), `${sessionId}.jsonl`)
  })

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))

/**
 * The CLI version bundled with the installed SDK (its `manifest.json`), or null.
 *
 * @internal
 */
export const bundledVersion: Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path> = Effect.gen(
  function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const entry = yield* paths.fromFileUrl(new URL(import.meta.resolve("@anthropic-ai/claude-agent-sdk")))
    const text = yield* fs.readFileString(paths.join(paths.dirname(entry), "manifest.json"))
    return decodeManifest(text).pipe(Option.map((m) => m.version), Option.getOrNull)
  }
).pipe(Effect.catchCause(() => Effect.succeed(null)))

// ---------------------------------------------------------------------------
// Process
// ---------------------------------------------------------------------------

/**
 * How to start the CLI process.
 *
 * @since 0.1.0
 * @category models
 */
export interface Launch {
  /** From `Launcher.prepare`; applied to the SDK's command and args at spawn time. */
  readonly wrap: Launcher.Wrap
}

const noLaunch: Launch = { wrap: (command) => command }

/** The last few KB of the CLI's stderr (the SDK only keeps this for processes it spawns itself). */
const stderrTailBytes = 4096

/**
 * An SDK `spawnClaudeCodeProcess` that wraps the command and starts it in its own process group.
 *
 * @internal
 */
export const makeSpawner = (launch: Launch) => {
  let child: ChildProcess | undefined
  let stderr = ""
  const marker = ProcessTree.newMarker()
  const spawn = (options: SpawnOptions): SpawnedProcess => {
    const command = launch.wrap({ command: options.command, args: options.args })
    // `signal` is the SDK's forwarded abort: it fires only after stdin EOF plus a
    // grace period, so it is safe to hand to spawn (which then SIGTERMs the child).
    child = nodeSpawn(command.command, [...command.args], {
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      env: { ...options.env, [ProcessTree.markerVariable]: marker },
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true
    })
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      stderr = Str.slice(-stderrTailBytes)(stderr + chunk)
    })
    // The SDK listens for `error` too; this keeps an unhandled one from crashing us.
    child.on("error", () => {})
    // Node's ChildProcess has everything the SDK's SpawnedProcess asks for, but the two declare
    // their event listeners differently, so the types don't line up.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return child as unknown as SpawnedProcess
  }
  return {
    spawn,
    marker,
    pid: (): number | undefined => child?.pid,
    stderr: (): string => Str.trim(stderr),
    /** Completes when the process has exited (at once if it never started). */
    exited: Effect.callback<void>((resume) => {
      const started = child
      if (
        started === undefined || started.pid === undefined || started.exitCode !== null || started.signalCode !== null
      ) {
        return resume(Effect.void)
      }
      const onExit = () => resume(Effect.void)
      started.once("exit", onExit)
      return Effect.sync(() => started.off("exit", onExit))
    })
  }
}

// ---------------------------------------------------------------------------
// Status and history
// ---------------------------------------------------------------------------

/**
 * What `status` read from an idle CLI.
 *
 * @since 0.1.0
 * @category models
 */
export interface StatusSnapshot {
  readonly account: AccountInfo
  /** The experimental usage API's answer, or null if it failed (see `usageError`). */
  readonly usage: SDKControlGetUsageResponse | null
  readonly usageError: string | null
}

/**
 * A stored session: its metadata (when the SDK found it) and transcript messages (system messages included).
 *
 * @since 0.1.0
 * @category models
 */
export interface HistorySnapshot {
  readonly info: SDKSessionInfo | null
  readonly messages: ReadonlyArray<SessionMessage>
}

const compactBoundary = (entry: Record<string, unknown>) =>
  entry.type === "system" && entry.subtype === "compact_boundary"

/**
 * Transcript entries for `getSessionMessages` to read in full. The SDK starts
 * a transcript at its last compact boundary (as a resume would); here each
 * boundary is disguised as a plain system entry and linked to the message
 * before it (`logicalParentUuid`), so the whole conversation comes back.
 *
 * @internal
 */
export const bridgeCompactions = (entries: ReadonlyArray<SessionStoreEntry>): Array<SessionStoreEntry> =>
  Arr.map(entries, (entry) =>
    compactBoundary(entry)
      ? {
        ...entry,
        subtype: "effect_agent_compact_boundary",
        parentUuid: entry.parentUuid ?? entry.logicalParentUuid ?? null
      }
      : entry)

/**
 * `getSessionMessages` drops system entries' fields; put back what mapping
 * needs from the transcript: `subtype`, and a compact boundary's metadata
 * as `compact_metadata` (the stream frame's name for it).
 *
 * @internal
 */
export const restoreSystemFields = (
  messages: ReadonlyArray<SessionMessage>,
  entries: ReadonlyArray<SessionStoreEntry>
): Array<SessionMessage> => {
  const byUuid = new Map(
    Arr.flatMap(entries, (e) => (typeof e.uuid === "string" && e.type === "system" ? [[e.uuid, e]] : []))
  )
  return Arr.map(messages, (m) => {
    const entry = m.type === "system" ? byUuid.get(m.uuid) : undefined
    if (entry === undefined) return m
    return {
      ...m,
      ...(typeof entry.subtype === "string" && { subtype: entry.subtype }),
      ...(entry.compactMetadata !== undefined && { compact_metadata: entry.compactMetadata })
    }
  })
}

const isEntry = Schema.is(Schema.Struct({ type: Schema.String }))

/**
 * Entries of a transcript JSONL file; lines that are not JSON objects with a `type` are skipped.
 *
 * @internal
 */
export const parseTranscript = (text: string): Array<SessionStoreEntry> =>
  Arr.flatMap(Str.split(text, "\n"), (line) => {
    // Blank, or cut off by a crash mid-write.
    const entry = Option.getOrUndefined(Json.parse(line))
    return isEntry(entry) ? [entry] : []
  })

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * An open query, as returned by `ClaudeSdk.open`.
 *
 * @since 0.1.0
 * @category models
 */
export interface ClaudeQuery {
  /**
   * Raw frames, buffered for the life of the query. Single consumer, but safe
   * to stop and re-read. Ends when the process exits; fails if it dies.
   */
  readonly frames: Stream.Stream<Frame, ClaudeSdkError>
  /** Queue a user message (set `uuid` and `priority` yourself). */
  readonly send: (message: SDKUserMessage) => Effect.Effect<void, ClaudeSdkError>
  readonly interrupt: Effect.Effect<void, ClaudeSdkError>
  /** End the input stream: the CLI finishes queued work and exits. */
  readonly endInput: Effect.Effect<void>
  /** Close the query now; the process is stopped. */
  readonly close: Effect.Effect<void>
  /** The CLI process's pid (the wrapped command's); none without a process (replay). */
  readonly pid: Option.Option<number>
  /** SIGKILL the process group (and marked processes) now. The frame stream then fails as for any process death. */
  readonly kill: Effect.Effect<void>
}

/**
 * A stored session to look for, as taken by `sessionExists` and `history`.
 *
 * @since 0.1.0
 * @category models
 */
export interface SessionLookup {
  readonly sessionId: string
  readonly cwd: string
  /** Where the transcript would be (see `transcriptPath`). */
  readonly transcript: string
}

/**
 * Types for the `ClaudeSdk` service.
 *
 * @since 0.15.0
 * @category services
 */
export declare namespace ClaudeSdk {
  /**
   * The `ClaudeSdk` service interface (`yield* ClaudeSdk`).
   *
   * @since 0.15.0
   * @category models
   */
  export interface Service {
    /** Spawn a query and wait for the CLI's initialize handshake. */
    readonly open: (options: Options, launch?: Launch) => Effect.Effect<ClaudeQuery, ClaudeSdkError, Scope.Scope>
    /** Whether the CLI has a record of a session (for resume). */
    readonly sessionExists: (lookup: SessionLookup) => Effect.Effect<boolean>
    /** The CLI version, if known without a turn. */
    readonly version: Effect.Effect<string | null>
    /**
     * Account and plan-limit status from an idle CLI (no prompt is sent). The
     * process is gone when this completes.
     */
    readonly status: (options: Options, launch?: Launch) => Effect.Effect<StatusSnapshot, ClaudeSdkError>
    /** A stored session's transcript; null if the CLI has no record of it in `cwd`. */
    readonly history: (lookup: SessionLookup) => Effect.Effect<HistorySnapshot | null, ClaudeSdkError>
  }
}

/**
 * The transport: `layer` spawns the real CLI, `ClaudeReplay.layer` plays back a recording.
 *
 * @since 0.1.0
 * @category services
 */
export class ClaudeSdk extends Context.Service<ClaudeSdk, ClaudeSdk.Service>()(
  "@jpowersdev/effect-agent/claude/ClaudeSdk"
) {}

/**
 * @since 0.1.0
 * @category models
 */
export interface LayerOptions {
  /** Append every frame to this JSONL file (see `RecordLine`). */
  readonly record?: string
}

/** Add the process's stderr to a process-death error, as the SDK does for processes it spawns. */
const withStderr = (error: ClaudeSdkError, stderr: string): ClaudeSdkError =>
  stderr === "" || Str.includes("stderr:")(error.message) || (error.signal === null && error.exitCode === null)
    ? error
    : ClaudeSdkError.make({
      operation: error.operation,
      message: `${error.message}. stderr: ${Str.slice(-1000)(stderr)}`,
      errorClass: error.errorClass,
      signal: error.signal,
      exitCode: error.exitCode
    })

/** After the SDK's own close: wait for the process, then clear out its process group. */
const reap = (
  spawner: ReturnType<typeof makeSpawner>,
  wait: Duration.Input,
  grace: Duration.Input,
  groups?: () => ReadonlyMap<number, ReadonlySet<number>>
) =>
  spawner.exited.pipe(
    Effect.timeoutOption(wait),
    Effect.andThen(
      Effect.suspend(() => {
        const pid = spawner.pid()
        return pid === undefined
          ? Effect.void
          : ProcessTree.kill(spawner.marker, { pid, grace, ...(groups !== undefined && { groups: groups() }) })
      })
    )
  )

/** `hooks` with every callback recorded as a `hook` line (at `position()` frames). */
const recordHooks = (
  hooks: NonNullable<Options["hooks"]>,
  record: (line: RecordLine) => void,
  position: () => number
): NonNullable<Options["hooks"]> =>
  pipe(
    Record.toEntries<string, Array<HookCallbackMatcher> | undefined>(hooks),
    Arr.map(([event, matchers]): [string, Array<HookCallbackMatcher>] => {
      let nextIndex = 0
      return [
        event,
        Arr.map(
          matchers ?? [],
          (matcher): HookCallbackMatcher => ({
            ...matcher,
            hooks: Arr.map(matcher.hooks, (callback) => {
              const index = nextIndex++
              return (input, toolUseId, opts) => {
                const at = position()
                return callback(input, toolUseId, opts).then((output) => {
                  record({ dir: "hook", event: input.hook_event_name, position: at, index, input, output })
                  return output
                })
              }
            })
          })
        )
      ]
    }),
    Record.fromEntries
  )

const openQuery = Effect.fnUntraced(function*(
  options: Options,
  launch: Launch,
  recorder: Recorder.Recorder | null,
  /** For the process sweeps, which read /proc: the query's own effects then need no services. */
  fs: FileSystem.FileSystem
) {
  const withFs = Effect.provideService(FileSystem.FileSystem, fs)
  const record = (line: RecordLine) => recorder?.record(line)
  const recording = recorder !== null
  const spawner = makeSpawner(launch)
  const tracker = yield* ProcessTree.track(() => spawner.pid())
  /** `in` frames so far: where a hook call happened, for `hook` lines. */
  let frames = 0
  const input = yield* Queue.unbounded<SDKUserMessage, Cause.Done>()
  const output = yield* Queue.unbounded<Frame, ClaudeSdkError | Cause.Done>()

  record({
    dir: "ctl",
    call: "open",
    options: {
      ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
      ...(options.resume !== undefined && { resume: options.resume }),
      ...(options.model !== undefined && { model: options.model })
    }
  })

  /** How the frame stream ended: cleanly, or with the cause the frame reader should fail with. */
  const pumpEnded = (exit: Exit.Exit<void, ClaudeSdkError>): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
        Queue.endUnsafe(output)
        return Effect.void
      }
      const found = Cause.findErrorOption(exit.cause)
      if (Option.isSome(found)) {
        const error = withStderr(found.value, spawner.stderr())
        error.pipe(errorLine, record)
        Queue.failCauseUnsafe(output, Cause.fail(error))
      } else {
        // A bug on our side (e.g. the recording can't be written): the reader sees the defect.
        Queue.failCauseUnsafe(output, exit.cause)
      }
      // Either way the frames stop here: whatever still carries the marker is an orphan.
      return withFs(
        ProcessTree.kill(spawner.marker, { pid: spawner.pid(), grace: Duration.seconds(2), groups: tracker.groups() })
      )
    })

  // Spawn the CLI and start its pump in one uninterruptible step, so an
  // interrupt can't leave a process with nothing to stop it.
  const { query } = yield* Effect.acquireRelease(
    Effect.gen(function*() {
      const opened = yield* Effect.try({
        try: () =>
          sdkQuery({
            prompt: Stream.toAsyncIterable(Stream.fromQueue(input)),
            options: {
              ...options,
              ...(recording && options.hooks !== undefined &&
                { hooks: recordHooks(options.hooks, record, () => frames) }),
              spawnClaudeCodeProcess: spawner.spawn
            }
          }),
        catch: toSdkError("open")
      })
      // Pump the SDK generator into a queue so readers can come and go without
      // calling `return()` on the generator (which would end the session).
      const pump = yield* Stream.fromAsyncIterable(opened as AsyncIterable<Frame>, toSdkError("frames")).pipe(
        Stream.runForEach((frame) =>
          Effect.sync(() => {
            frames++
            if (
              frame.type === "assistant" || frame.type === "user" || frame.type === "tool_progress" ||
              frame.type === "tool_use_summary"
            ) {
              tracker.nudge()
            }
            record({ dir: "in", frame })
            Queue.offerUnsafe(output, frame)
          })
        ),
        Effect.onExit(pumpEnded),
        Effect.forkDetach
      )
      return { query: opened, pump }
    }),
    // Close the query (the SDK ends stdin, then force-kills after a grace
    // period), give the pump time to observe the exit, then kill whatever is
    // left in the process group (commands the agent started in the background).
    ({ query: opened, pump }) =>
      tracker.sample.pipe(
        Effect.andThen(
          Effect.sync(() => {
            Queue.endUnsafe(input)
            opened.close()
          })
        ),
        Effect.andThen(Fiber.await(pump).pipe(Effect.timeoutOption(Duration.seconds(10)))),
        Effect.andThen(Fiber.interrupt(pump)),
        Effect.andThen(withFs(reap(spawner, Duration.seconds(5), Duration.seconds(3), tracker.groups))),
        Effect.andThen(recorder?.flush ?? Effect.void)
      )
  )

  yield* Effect.tryPromise({ try: () => query.initializationResult(), catch: toSdkError("initialize") }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () => {
        const stderr = spawner.stderr()
        return Effect.fail(
          ClaudeSdkError.make({
            operation: "initialize",
            message: `Claude Code did not initialize within 30s${
              stderr !== "" ? `. stderr: ${Str.slice(-1000)(stderr)}` : ""
            }`,
            errorClass: "initialize_timeout",
            signal: null,
            exitCode: null
          })
        )
      }
    })
  )

  const result: ClaudeQuery = {
    frames: Stream.fromQueue(output),
    send: (message) =>
      Effect.suspend(() => {
        record({ dir: "out", frame: message })
        return Queue.offer(input, message)
      }).pipe(
        Effect.flatMap((accepted) =>
          accepted
            ? Effect.void
            : Effect.fail(
              ClaudeSdkError.make({
                operation: "send",
                message: "input has ended",
                errorClass: null,
                signal: null,
                exitCode: null
              })
            )
        )
      ),
    interrupt: Effect.suspend(() => {
      record({ dir: "ctl", call: "interrupt" })
      return Effect.tryPromise({ try: () => query.interrupt(), catch: toSdkError("interrupt") })
    }).pipe(Effect.asVoid),
    endInput: Effect.sync(() => {
      record({ dir: "ctl", call: "end" })
      Queue.endUnsafe(input)
    }),
    close: Effect.sync(() => {
      Queue.endUnsafe(input)
      query.close()
    }),
    pid: Option.fromNullishOr(spawner.pid()),
    kill: Effect.suspend(() => {
      const pid = spawner.pid()
      return pid === undefined
        ? Effect.void
        : tracker.sample.pipe(
          Effect.andThen(
            Effect.suspend(() => withFs(ProcessTree.killNow(spawner.marker, pid, { groups: tracker.groups() })))
          )
        )
    })
  }
  return result
})

const statusQuery = (options: Options, launch: Launch) =>
  Effect.scoped(
    Effect.gen(function*() {
      const spawner = makeSpawner(launch)
      // An input stream that never yields, ended cleanly when the scope closes (no leaked fiber).
      const input = yield* Queue.unbounded<SDKUserMessage, Cause.Done>()
      // Nothing to save, so don't wait out the SDK's grace: close, then clear the group.
      const query = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            sdkQuery({
              prompt: Stream.toAsyncIterable(Stream.fromQueue(input)),
              options: { ...options, spawnClaudeCodeProcess: spawner.spawn }
            }),
          catch: toSdkError("status")
        }),
        (q) =>
          Effect.sync(() => {
            Queue.endUnsafe(input)
            q.close()
          }).pipe(Effect.andThen(reap(spawner, Duration.seconds(1), Duration.seconds(1))))
      )
      yield* Effect.tryPromise({ try: () => query.initializationResult(), catch: toSdkError("initialize") }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => {
            const stderr = spawner.stderr()
            return Effect.fail(
              ClaudeSdkError.make({
                operation: "initialize",
                message: `Claude Code did not initialize within 30s${
                  stderr !== "" ? `. stderr: ${Str.slice(-1000)(stderr)}` : ""
                }`,
                errorClass: "initialize_timeout",
                signal: null,
                exitCode: null
              })
            )
          }
        })
      )
      const account = yield* Effect.tryPromise({ try: () => query.accountInfo(), catch: toSdkError("accountInfo") })
      const usage = yield* Effect.tryPromise({
        try: () => query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        catch: toSdkError("usage")
      }).pipe(Effect.result)
      const snapshot: StatusSnapshot = usage._tag === "Success"
        ? { account, usage: usage.success, usageError: null }
        : { account, usage: null, usageError: usage.failure.message }
      return snapshot
    })
  )

/** The SDK's record of a session, or undefined if it has none (or can't say). */
const sessionInfo = (sessionId: string, cwd: string): Effect.Effect<SDKSessionInfo | undefined> =>
  Effect.tryPromise({ try: () => getSessionInfo(sessionId, { dir: cwd }), catch: () => undefined }).pipe(
    Effect.orElseSucceed(() => undefined)
  )

const isHostDefaultTranscript = (
  { sessionId, cwd, transcript }: SessionLookup,
  fs: FileSystem.FileSystem,
  paths: Path.Path
): Effect.Effect<boolean> => {
  // Compare against the actual process environment directory the Claude SDK reads,
  // not Effect's ConfigProvider (which may override CLAUDE_CONFIG_DIR independently).
  const hostConfigDir = Env.host()["CLAUDE_CONFIG_DIR"]
  return transcriptPath(cwd, sessionId, hostConfigDir !== undefined && hostConfigDir !== "" ? hostConfigDir : null)
    .pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths),
      Effect.map((hostDefault) => paths.resolve(transcript) === paths.resolve(hostDefault))
    )
}

const readHistory = (lookup: SessionLookup, fs: FileSystem.FileSystem, paths: Path.Path) =>
  Effect.gen(function*() {
    const { sessionId, cwd, transcript } = lookup
    const failed = toSdkError("history")
    const usesHostConfigDir = yield* isHostDefaultTranscript(lookup, fs, paths)
    // Only consult host-env SDK lookups when the effective config dir matches the host's.
    const info = usesHostConfigDir ? ((yield* sessionInfo(sessionId, cwd)) ?? null) : null
    const there = yield* fs.exists(transcript).pipe(Effect.orElseSucceed(() => false))
    const text = there ? yield* fs.readFileString(transcript).pipe(Effect.mapError(failed)) : null
    if (info === null && text === null) return null
    const plain = Effect.tryPromise({
      try: () => getSessionMessages(sessionId, { dir: cwd, includeSystemMessages: true }),
      catch: failed
    })
    if (text === null) {
      const snapshot: HistorySnapshot = { info, messages: yield* plain }
      return snapshot
    }
    const entries = parseTranscript(text)
    const bridged = bridgeCompactions(entries)
    // `sessionStore` is an alpha SDK option; without it, history starts at the last compaction.
    const store: SessionStore = {
      append: () => Promise.resolve(),
      load: (key) => Promise.resolve(key.subpath === undefined ? bridged : null)
    }
    const fromStore = Effect.tryPromise({
      try: () => getSessionMessages(sessionId, { dir: cwd, includeSystemMessages: true, sessionStore: store }),
      catch: failed
    })
    const messages = yield* (usesHostConfigDir ? fromStore.pipe(Effect.catch(() => plain)) : fromStore)
    const snapshot: HistorySnapshot = { info, messages: restoreSystemFields(messages, entries) }
    return snapshot
  })

/**
 * `ClaudeSdk` backed by the SDK and a real CLI process.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: LayerOptions = {}): Layer.Layer<ClaudeSdk, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    ClaudeSdk,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const recorder = options.record !== undefined
        ? yield* Recorder.make(options.record, { truncate: false }).pipe(
          // A recording that can't even start is a bug in the caller's setup.
          Effect.orDie
        )
        : null
      const record = (line: RecordLine) => recorder?.record(line)
      const version = yield* Effect.cached(
        bundledVersion.pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, paths)
        )
      )
      return ClaudeSdk.of({
        open: (sdkOptions, launch = noLaunch) => openQuery(sdkOptions, launch, recorder, fs),
        sessionExists: (lookup) =>
          Effect.gen(function*() {
            const usesHostConfigDir = yield* isHostDefaultTranscript(lookup, fs, paths)
            if (!usesHostConfigDir) return yield* fs.exists(lookup.transcript).pipe(Effect.orElseSucceed(() => false))
            const info = yield* sessionInfo(lookup.sessionId, lookup.cwd)
            if (info !== undefined) return true
            return yield* fs.exists(lookup.transcript).pipe(Effect.orElseSucceed(() => false))
          }),
        version,
        status: (sdkOptions, launch = noLaunch) =>
          statusQuery(sdkOptions, launch).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.tap((status) => Effect.sync(() => record({ dir: "status", status })))
          ),
        history: (lookup) =>
          readHistory(lookup, fs, paths).pipe(
            Effect.tap((history) =>
              Effect.sync(() => record({ dir: "history", sessionId: lookup.sessionId, cwd: lookup.cwd, history }))
            )
          )
      })
    })
  )
