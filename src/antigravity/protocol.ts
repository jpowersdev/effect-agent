/**
 * The subset of the Agent Client Protocol (ACP v1) and Antigravity (`agy acp`)
 * extensions that `AntigravityAgent` uses.
 *
 * ACP speaks newline-delimited JSON-RPC 2.0 over stdio. Every request and
 * notification carries `jsonrpc: "2.0"`; responses carry `id` and either
 * `result` or `error`.
 *
 * @internal
 */
import { Array as Arr, Predicate } from "effect"

export type RequestId = string | number

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue | undefined }

export interface RpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface Message {
  readonly jsonrpc?: "2.0"
  readonly id?: RequestId
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: RpcError
}

export interface Notification {
  readonly jsonrpc?: "2.0"
  readonly method: string
  readonly params?: unknown
}

export interface ServerRequest {
  readonly jsonrpc?: "2.0"
  readonly id: RequestId
  readonly method: string
  readonly params?: unknown
}

export type Incoming = Notification | ServerRequest

// Standard JSON-RPC 2.0 and ACP error codes.
export const INVALID_REQUEST = -32600
export const METHOD_NOT_FOUND = -32601
export const INVALID_PARAMS = -32602
export const INTERNAL_ERROR = -32603
export const AUTH_REQUIRED = -32000
export const RESOURCE_NOT_FOUND = -32002
export const REQUEST_CANCELLED = -32800

export const isResponse = (msg: Message): msg is Message & { readonly id: RequestId } =>
  msg.id !== undefined && msg.method === undefined

export const isServerRequest = (msg: Message): msg is ServerRequest =>
  msg.id !== undefined && msg.method !== undefined

export const isNotification = (msg: Message): msg is Notification =>
  msg.id === undefined && msg.method !== undefined

// ---------------------------------------------------------------------------
// Initialize & Authenticate
// ---------------------------------------------------------------------------

export interface ClientInfo {
  readonly name: string
  readonly title?: string | null
  readonly version: string
}

export interface InitializeParams {
  readonly protocolVersion: number
  readonly clientCapabilities: Readonly<Record<string, unknown>>
  readonly clientInfo: ClientInfo
}

export interface AuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface AgentCapabilities {
  readonly loadSession?: boolean
  readonly promptCapabilities?: {
    readonly image?: boolean
    readonly audio?: boolean
    readonly embeddedContext?: boolean
  }
  readonly sessionCapabilities?: {
    readonly resume?: Readonly<Record<string, unknown>>
    readonly fork?: Readonly<Record<string, unknown>>
    readonly close?: Readonly<Record<string, unknown>>
    readonly load?: Readonly<Record<string, unknown>>
    readonly list?: Readonly<Record<string, unknown>>
    readonly additionalDirectories?: Readonly<Record<string, unknown>>
  }
  readonly mcpCapabilities?: {
    readonly http?: boolean
    readonly sse?: boolean
  }
  readonly auth?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface InitializeResponse {
  readonly protocolVersion: number
  readonly agentCapabilities?: AgentCapabilities
  readonly agentInfo?: {
    readonly name?: string
    readonly title?: string | null
    readonly version?: string
  }
  readonly authMethods?: ReadonlyArray<AuthMethod>
  readonly [key: string]: unknown
}

export interface AuthenticateParams {
  readonly methodId: string
  readonly [key: string]: unknown
}

// ---------------------------------------------------------------------------
// MCP Servers
// ---------------------------------------------------------------------------

export interface AcpEnvVariable {
  readonly name: string
  readonly value: string
}

export interface AcpHttpHeader {
  readonly name: string
  readonly value: string
}

export type AcpMcpServer =
  | {
      readonly name: string
      readonly command: string
      readonly args: ReadonlyArray<string>
      readonly env: ReadonlyArray<AcpEnvVariable>
    }
  | {
      readonly type: "http"
      readonly name: string
      readonly url: string
      readonly headers: ReadonlyArray<AcpHttpHeader>
    }

// ---------------------------------------------------------------------------
// Session setup & config
// ---------------------------------------------------------------------------

export interface SessionMeta {
  readonly antigravity?: {
    readonly systemPrompt?: {
      readonly append?: string
    }
  }
  readonly [key: string]: unknown
}

export interface SessionNewParams {
  readonly cwd: string
  readonly mcpServers: ReadonlyArray<AcpMcpServer>
  readonly additionalDirectories?: ReadonlyArray<string>
  readonly [key: string]: unknown
}

export interface SessionResumeParams {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: ReadonlyArray<AcpMcpServer>
  readonly additionalDirectories?: ReadonlyArray<string>
  readonly [key: string]: unknown
}

export interface SessionLoadParams {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: ReadonlyArray<AcpMcpServer>
}

export interface SessionForkParams {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: ReadonlyArray<AcpMcpServer>
  readonly additionalDirectories?: ReadonlyArray<string>
  readonly [key: string]: unknown
}

export interface SessionCloseParams {
  readonly sessionId: string
}

export interface SessionListParams {
  readonly cwd?: string
  readonly cursor?: string
}

export interface ConfigOptionChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
}

export interface ConfigOptionGroup {
  readonly group: string
  readonly name: string
  readonly options: ReadonlyArray<ConfigOptionChoice>
}

export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly category?: string
  readonly type: string
  readonly currentValue?: string | boolean
  readonly options?: ReadonlyArray<ConfigOptionChoice | ConfigOptionGroup>
}

export interface AvailableModel {
  readonly modelId: string
  readonly name: string
  readonly description?: string
}

export interface ModelState {
  readonly availableModels: ReadonlyArray<AvailableModel>
  readonly currentModelId?: string
}

export interface ModeState {
  readonly currentModeId: string
  readonly availableModes: ReadonlyArray<{ readonly id: string; readonly name: string; readonly description?: string }>
}

export interface SessionConfigResponse {
  readonly models?: ModelState | null
  readonly modes?: ModeState | null
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
  readonly [key: string]: unknown
}

export interface SessionOpenResponse extends SessionConfigResponse {
  readonly sessionId: string
}

export interface SessionResumeResponse extends SessionConfigResponse {
  readonly sessionId?: string | null
}

export interface SessionListItem {
  readonly sessionId: string
  readonly cwd?: string
  readonly title?: string | null
  readonly updatedAt?: string | null
}

export interface SessionListResponse {
  readonly sessions: ReadonlyArray<SessionListItem>
  readonly nextCursor?: string | null
  readonly [key: string]: unknown
}

export interface SetConfigOptionParams {
  readonly sessionId: string
  readonly configId: string
  readonly value: string | boolean
}

export interface SetConfigOptionResponse {
  readonly configOptions?: ReadonlyArray<ConfigOption>
}

export interface SetModelParams {
  readonly sessionId: string
  readonly modelId: string
}

export interface SetModeParams {
  readonly sessionId: string
  readonly modeId: string
}

// ---------------------------------------------------------------------------
// Prompting & Cancellation
// ---------------------------------------------------------------------------

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource"; readonly resource: { readonly uri: string; readonly text?: string; readonly mimeType?: string } }
  | { readonly type: string; readonly [key: string]: unknown }

export interface PromptParams {
  readonly sessionId: string
  readonly prompt: ReadonlyArray<ContentBlock>
  readonly messageId?: string
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | (string & {})

export interface AcpUsage {
  readonly inputTokens?: number | null
  readonly outputTokens?: number | null
  readonly thoughtTokens?: number | null
  readonly reasoningTokens?: number | null
  readonly cachedReadTokens?: number | null
  readonly cachedInputTokens?: number | null
  readonly cachedWriteTokens?: number | null
  readonly totalTokens?: number | null
}

export interface AcpCost {
  readonly amount: number
  readonly currency: string
}

export interface PromptResponse {
  readonly stopReason: StopReason
  readonly usage?: AcpUsage | null
  readonly userMessageId?: string | null
  readonly [key: string]: unknown
}

export interface CancelParams {
  readonly sessionId: string
}

// ---------------------------------------------------------------------------
// Tool calls & session/update notifications
// ---------------------------------------------------------------------------

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed" | (string & {})

export interface ToolCallLocation {
  readonly path: string
  readonly line?: number | null
}

export type ToolCallContent =
  | { readonly type: "content"; readonly content: ContentBlock }
  | { readonly type: "diff"; readonly path: string; readonly oldText?: string | null; readonly newText: string }
  | { readonly type: "terminal"; readonly terminalId: string }
  | { readonly type: string; readonly [key: string]: unknown }

export interface MessageChunkUpdate {
  readonly sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk"
  readonly messageId?: string | null
  readonly content: ContentBlock
}

export interface ToolCallUpdateBase {
  readonly toolCallId: string
  readonly name?: string | null
  readonly title?: string | null
  readonly kind?: string | null
  readonly status?: ToolCallStatus | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly content?: ReadonlyArray<ToolCallContent> | null
  readonly locations?: ReadonlyArray<ToolCallLocation> | null
  readonly [key: string]: unknown
}

export interface ToolCallStartUpdate extends ToolCallUpdateBase {
  readonly sessionUpdate: "tool_call"
}

export interface ToolCallChangeUpdate extends ToolCallUpdateBase {
  readonly sessionUpdate: "tool_call_update"
}

export interface UsageUpdateNotification {
  readonly sessionUpdate: "usage_update"
  readonly used?: number | null
  readonly size?: number | null
  readonly cost?: AcpCost | null
  readonly cumulativeUsage?: AcpUsage | null
}

export interface TokenUsageNotification {
  readonly sessionUpdate: "token_usage"
  readonly usage?: AcpUsage | null
  readonly inputTokens?: number | null
  readonly outputTokens?: number | null
  readonly thoughtTokens?: number | null
  readonly reasoningTokens?: number | null
  readonly cachedReadTokens?: number | null
  readonly cachedInputTokens?: number | null
}

export interface CompactionUpdateNotification {
  readonly sessionUpdate: "compaction_update"
  readonly compactionId?: string
  readonly status?: string
  readonly trigger?: "auto" | "manual" | null
}

export interface GenericSessionUpdate {
  readonly sessionUpdate: string
  readonly [key: string]: unknown
}

export type KnownSessionUpdate =
  | MessageChunkUpdate
  | ToolCallStartUpdate
  | ToolCallChangeUpdate
  | UsageUpdateNotification
  | TokenUsageNotification
  | CompactionUpdateNotification

export type SessionUpdate = KnownSessionUpdate | GenericSessionUpdate

const knownSessionUpdates: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "usage_update",
  "token_usage",
  "compaction_update",
])

export const isKnownUpdate = (update: SessionUpdate): update is KnownSessionUpdate => {
  if (!knownSessionUpdates.has(update.sessionUpdate)) return false
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    return typeof update["toolCallId"] === "string" && update["toolCallId"] !== ""
  }
  if (
    update.sessionUpdate === "user_message_chunk" ||
    update.sessionUpdate === "agent_message_chunk" ||
    update.sessionUpdate === "agent_thought_chunk"
  ) {
    const content = update["content"]
    return Predicate.isObject(content) && !Arr.isArray(content) && typeof content["type"] === "string"
  }
  return true
}

export interface SessionUpdateParams {
  readonly sessionId: string
  readonly update: SessionUpdate
}

// ---------------------------------------------------------------------------
// Server-to-client requests
// ---------------------------------------------------------------------------

export interface PermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | (string & {})
}

export interface RequestPermissionParams {
  readonly sessionId: string
  readonly toolCall?: ToolCallUpdateBase
  readonly options?: ReadonlyArray<PermissionOption>
}

export type RequestPermissionResponse =
  | { readonly outcome: { readonly outcome: "selected"; readonly optionId: string } }
  | { readonly outcome: { readonly outcome: "cancelled" } }

// ---------------------------------------------------------------------------
// Method map
// ---------------------------------------------------------------------------

export interface ClientRequests {
  readonly initialize: { readonly params: InitializeParams; readonly result: InitializeResponse }
  readonly authenticate: { readonly params: AuthenticateParams; readonly result: Readonly<Record<string, unknown>> }
  readonly "session/new": { readonly params: SessionNewParams; readonly result: SessionOpenResponse }
  readonly "session/resume": { readonly params: SessionResumeParams; readonly result: SessionResumeResponse }
  readonly "session/load": { readonly params: SessionLoadParams; readonly result: SessionResumeResponse }
  readonly "session/fork": { readonly params: SessionForkParams; readonly result: SessionOpenResponse }
  readonly "session/close": { readonly params: SessionCloseParams; readonly result: Readonly<Record<string, unknown>> }
  readonly "session/list": { readonly params: SessionListParams; readonly result: SessionListResponse }
  readonly "session/prompt": { readonly params: PromptParams; readonly result: PromptResponse }
  readonly "session/set_config_option": { readonly params: SetConfigOptionParams; readonly result: SetConfigOptionResponse }
  readonly "session/set_model": { readonly params: SetModelParams; readonly result: Readonly<Record<string, unknown>> }
  readonly "session/set_mode": { readonly params: SetModeParams; readonly result: Readonly<Record<string, unknown>> }
}

export type ClientMethod = keyof ClientRequests

export interface ClientNotifications {
  readonly "session/cancel": CancelParams
}

export type ClientNotificationMethod = keyof ClientNotifications

export const ServerRequestMethods = {
  requestPermission: "session/request_permission",
} as const

// ---------------------------------------------------------------------------
// Narrowing helpers
// ---------------------------------------------------------------------------

export const isSessionUpdateNotification = (
  msg: Incoming,
): msg is Notification & { readonly method: "session/update"; readonly params: SessionUpdateParams } =>
  !("id" in msg && msg.id !== undefined) &&
  msg.method === "session/update" &&
  Predicate.isObject(msg.params) &&
  "sessionId" in msg.params &&
  typeof msg.params.sessionId === "string" &&
  "update" in msg.params &&
  Predicate.isObject(msg.params.update) &&
  "sessionUpdate" in msg.params.update &&
  typeof msg.params.update.sessionUpdate === "string"

export const isRequestPermission = (
  req: ServerRequest,
): req is ServerRequest & { readonly method: "session/request_permission"; readonly params: RequestPermissionParams } =>
  req.method === ServerRequestMethods.requestPermission && Predicate.isObject(req.params)

/**
 * Antigravity CLI `agy usage --json` output (v1.5.22+), kept loose so minor
 * field changes across CLI versions still decode cleanly.
 */
export interface UsageSnapshot {
  readonly plan?: string | null
  readonly tier?: string | null
  readonly windows?: ReadonlyArray<{
    readonly window?: string | null
    readonly label?: string | null
    readonly model?: string | null
    readonly modelGroup?: string | null
    readonly usedPercent?: number | null
    readonly remainingPercent?: number | null
    readonly resetsAt?: string | number | null
  }>
  readonly quotas?: ReadonlyArray<{
    readonly group?: string | null
    readonly modelGroup?: string | null
    readonly model?: string | null
    readonly window?: string | null
    readonly label?: string | null
    readonly usedPercent?: number | null
    readonly remainingPercent?: number | null
    readonly remainingFraction?: number | null
    readonly resetsAt?: string | number | null
    readonly resetTime?: string | number | null
  }>
  readonly [key: string]: unknown
}
