/**
 * Every Node built-in the library calls directly: the calls Effect's
 * platform services (`FileSystem`, `Path`, `ChildProcessSpawner`) have no
 * equivalent for. Everything else goes through those services, so this is
 * the one file the `node-builtin-import` lint rule is switched off in, one
 * import at a time.
 *
 * @internal
 */

// The Claude SDK takes a `spawnClaudeCodeProcess` that must return a Node
// `ChildProcess` (it reads and writes its Node streams), and a session host
// is started with a file descriptor as its stderr, which it keeps after this
// process exits. `ChildProcessSpawner` gives neither: its handle has Effect
// streams, and its stderr is a pipe that closes with the parent.
// oxlint-disable-next-line effecttsgo/node-builtin-import
export { type ChildProcess, spawn } from "node:child_process"

// Synchronous file calls, for the places that cannot wait for an Effect: the
// host's event log (each event is on disk before it is published, in one
// synchronous step), its log file (written from `stream.write` overrides and
// `uncaughtException` handlers) and its cleanup in `process.on("exit")`.
// `FileSystem` is asynchronous only.
// oxlint-disable-next-line effecttsgo/node-builtin-import
export {
  closeSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync
} from "node:fs"

// The user's home directory (where Claude Code keeps its transcripts) and the
// system's temporary directory. Effect has no service for either; `Config`
// could read `$HOME` and `$TMPDIR`, but not what Node falls back to when they
// are unset (the password database, the platform default).
// oxlint-disable-next-line effecttsgo/node-builtin-import
export { homedir, tmpdir } from "node:os"

// The Codex hook relay: a unix socket server whose connections are half-closed
// to answer (`socket.end(output)`), and whose close interrupts exactly the
// call that connection started. Effect's `SocketServer` runs one handler per
// connection under the server's own fiber, which does not give those
// semantics without a redesign of the relay.
// oxlint-disable-next-line effecttsgo/node-builtin-import
export { createServer, type Socket } from "node:net"

// Synchronous SHA-256 for deriving fixed-length abstract Unix socket lock names on Linux.
// oxlint-disable-next-line effecttsgo/node-builtin-import
export { createHash } from "node:crypto"

/**
 * The longest unix socket path, in bytes: `sun_path` is 104 bytes on macOS
 * and the BSDs and 108 on Linux, and the path ends with a NUL. Node cuts a
 * longer path short on macOS instead of refusing it, so callers check first.
 */
export const maxSocketPathBytes = process.platform === "linux" ? 107 : 103
