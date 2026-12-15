/**
 * A local stand-in for the Gemini Developer API (`GOOGLE_GEMINI_BASE_URL`), for
 * driving the real `agy acp` with no account and no tokens. Each main-loop
 * request (carrying `run_command` in its tool declarations) takes the next
 * scripted function call (then a plain "done") and is kept, so a test can read
 * the tools the model was offered and the contents it was sent. Helper requests
 * (title generation, etc.) get a minimal answer.
 */
import { Effect, Schema, type Scope } from "effect"
import { createServer, type ServerResponse } from "node:http"
import { portOf } from "./port.ts"

export interface FunctionCall {
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

export interface GeminiRequest {
  readonly tools: ReadonlyArray<string>
  readonly contents: ReadonlyArray<unknown>
}

export interface MockGemini {
  readonly requests: Array<GeminiRequest>
  /** Function calls for the next main-loop requests. */
  readonly script: Array<FunctionCall>
  readonly baseUrl: string
}

const RequestBody = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        functionDeclarations: Schema.Array(Schema.Struct({ name: Schema.String })).pipe(Schema.optional)
      })
    ).pipe(Schema.optional),
    contents: Schema.Array(Schema.Unknown).pipe(Schema.optional)
  })
)

const sse = (res: ServerResponse, parts: ReadonlyArray<unknown>) => {
  res.writeHead(200, { "content-type": "text/event-stream" })
  res.end(
    `data: ${
      JSON.stringify({
        candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
      })
    }\n\n`
  )
}

export const make: Effect.Effect<MockGemini, never, Scope.Scope> = Effect.acquireRelease(
  Effect.callback<{ readonly mock: MockGemini; readonly close: () => void }>((resume) => {
    const requests: Array<GeminiRequest> = []
    const script: Array<FunctionCall> = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        const parsed = body === "" ? {} : Schema.decodeSync(RequestBody)(body)
        const tools = (parsed.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name))
        if (!tools.includes("run_command")) {
          return sse(res, [{ text: "ok" }])
        }
        requests.push({ tools, contents: parsed.contents ?? [] })
        const next = script.shift()
        if (next !== undefined) {
          return sse(res, [{ functionCall: { name: next.name, args: next.args } }])
        }
        return sse(res, [{ text: "done" }])
      })
    })
    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed({
        mock: { requests, script, baseUrl: `http://127.0.0.1:${portOf(server)}` },
        close: () => {
          server.close()
          server.closeAllConnections()
        }
      }))
    })
  }),
  ({ close }) => Effect.sync(close)
).pipe(Effect.map(({ mock }) => mock))
