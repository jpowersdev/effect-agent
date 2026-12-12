/**
 * A local stand-in for the Responses API, for driving a real `codex app-server`
 * with no account and no tokens. Each request takes the next scripted item
 * (then a plain "done" message) and is kept, so a test can read the tools the
 * model was offered and the input it was sent.
 */
import { Effect, Schema, Scope } from "effect"
import { createServer } from "node:http"
import { portOf } from "./port.ts"

/** A tool call or message, as the API streams it. */
export type ResponseItem = Readonly<Record<string, unknown>>

export const functionCall = (
  name: string,
  args: unknown,
  options: { readonly callId?: string; readonly namespace?: string } = {}
): ResponseItem => ({
  type: "function_call",
  id: "fc1",
  call_id: options.callId ?? "call_1",
  name,
  ...(options.namespace !== undefined && { namespace: options.namespace }),
  arguments: JSON.stringify(args)
})

/** A final assistant message. */
export const message = (text: string): ResponseItem => ({
  type: "message",
  role: "assistant",
  id: "m_scripted",
  content: [{ type: "output_text", text }]
})

export const applyPatch = (input: string): ResponseItem => ({
  type: "custom_tool_call",
  id: "ct1",
  call_id: "call_1",
  name: "apply_patch",
  input
})

/** A tool as a request offers it: one tool, or a namespace of them. */
const Tool = Schema.Struct({
  name: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  tools: Schema.Array(Schema.Struct({ name: Schema.optional(Schema.String) })).pipe(Schema.optional)
})
type Tool = typeof Tool.Type
const Tools = Schema.Array(Tool)

/** What the mock reads of a request's body. */
const RequestBody = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.optional(Tools),
    input: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).pipe(Schema.optional),
    text: Schema.optional(Schema.Unknown)
  })
)

const MessageContent = Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))

const toolNames = (tool: Tool): ReadonlyArray<string> =>
  tool.tools !== undefined ? tool.tools.map((t) => `${tool.name}/${t.name}`) : [tool.name ?? tool.type ?? "?"]

export interface ModelRequest {
  /** `namespace/name` for a tool in a namespace. */
  readonly tools: ReadonlyArray<string>
  readonly input: ReadonlyArray<Record<string, unknown>>
  /** The request's `text`: where an output schema goes (`text.format`). */
  readonly text: unknown
}

export interface MockResponses {
  readonly requests: Array<ModelRequest>
  /** Items for the next requests. */
  readonly script: Array<ResponseItem>
  /** `-c` flags that point app-server at this server. */
  readonly args: ReadonlyArray<string>
}

const sse = (events: ReadonlyArray<{ readonly type: string }>) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")

const usage = {
  input_tokens: 1,
  output_tokens: 1,
  total_tokens: 2,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 0 }
}

/** The tool outputs sent to the model so far. */
export const toolOutputs = (mock: MockResponses): ReadonlyArray<string> =>
  mock.requests
    .at(-1)!
    .input.filter((item) => typeof item.type === "string" && item.type.endsWith("call_output"))
    .map((item) => (typeof item.output === "string" ? item.output : JSON.stringify(item.output)))

export const make: Effect.Effect<MockResponses, never, Scope.Scope> = Effect.acquireRelease(
  Effect.callback<{ readonly mock: MockResponses; readonly close: () => void }>((resume) => {
    const requests: Array<ModelRequest> = []
    const script: Array<ResponseItem> = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        if (req.url?.includes("/responses") !== true) {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(`{"models":[]}`)
          return
        }
        const parsed = Schema.decodeSync(RequestBody)(body)
        // A model whose catalog entry sets `use_responses_lite` is sent its tools in the input instead.
        const additional = (parsed.input ?? []).flatMap((
          item
        ) => (item.type === "additional_tools" ? Schema.decodeUnknownSync(Tools)(item.tools) : []))
        requests.push({
          tools: [...(parsed.tools ?? []), ...additional].flatMap(toolNames),
          input: parsed.input ?? [],
          text: parsed.text
        })
        const id = `r${requests.length}`
        const item = script.shift() ??
          {
            type: "message",
            role: "assistant",
            id: `m${requests.length}`,
            content: [{ type: "output_text", text: "done" }]
          }
        res.writeHead(200, { "content-type": "text/event-stream" })
        // A message is written in pieces before it is done, as a model writes: a session that streams reports each.
        const text = item.type === "message"
          ? Schema.decodeUnknownSync(MessageContent)(item.content)[0]?.text ?? ""
          : ""
        const half = Math.ceil(text.length / 2)
        const writing = text === ""
          ? []
          : [
            { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
            ...[text.slice(0, half), text.slice(half)].map((delta) => ({
              type: "response.output_text.delta",
              item_id: item.id,
              output_index: 0,
              content_index: 0,
              delta
            }))
          ]
        res.end(
          sse([
            { type: "response.created", response: { id } } as { type: string },
            ...writing,
            { type: "response.output_item.done", item } as { type: string },
            { type: "response.completed", response: { id, usage } } as { type: string }
          ])
        )
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const port = portOf(server)
      const args = [
        "-c",
        `model_provider="mock"`,
        "-c",
        `model_providers.mock={name="mock",base_url="http://127.0.0.1:${port}/v1",wire_api="responses"}`
      ]
      resume(Effect.succeed({ mock: { requests, script, args }, close: () => void server.close() }))
    })
  }),
  ({ close }) => Effect.sync(close)
).pipe(Effect.map(({ mock }) => mock))
