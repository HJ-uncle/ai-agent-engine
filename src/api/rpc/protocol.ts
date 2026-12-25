export const RPC_PROTOCOL_VERSION = 1 as const

export const RPC_CAPABILITIES = [
  'engine.health',
  'engine.request',
  'chat.stream.cancel',
  'mcp.elicitation.respond',
  'command.job.stdin',
  'command.job.cancel',
  'command.job.subscribe',
  'notifications',
] as const

export type RpcCapability = (typeof RPC_CAPABILITIES)[number]

export const RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FRAME_TOO_LARGE: -32002,
  STREAMING_ROUTE_NOT_ALLOWED: -32003,
  NOT_FOUND: -32004,
} as const

export type JsonRpcId = string | number | null

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: unknown
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  error: JsonRpcErrorObject
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

export interface JsonRpcNotification<TParams = unknown> {
  jsonrpc: '2.0'
  method: string
  params: TParams
}

export class RpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.data = data
  }
}

export type RpcClientRole = 'control' | 'stream'

export interface RpcAuthenticateParams {
  token: string
  role?: RpcClientRole
  subscriptions?: string[]
}

export interface RpcAuthenticateResult {
  ok: true
  protocolVersion: typeof RPC_PROTOCOL_VERSION
  instanceId: string
  capabilities: RpcCapability[]
}

export interface EngineHealthResult {
  status: 'ok'
  instanceId: string
  uptime: number
  timestamp: string
  rpc: {
    clients: number
  }
}

export type EngineRequestEncoding = 'json' | 'text' | 'base64'

export interface EngineRequestParams {
  method: string
  path: string
  query?: Record<string, string | number | boolean | Array<string | number | boolean>>
  headers?: Record<string, string>
  body?: unknown
  responseEncoding?: EngineRequestEncoding | 'auto'
}

export interface EngineRequestResult {
  status: number
  headers: Record<string, string | string[]>
  body: unknown
  encoding: EngineRequestEncoding
}

export interface ChatStreamCancelParams {
  sessionId?: string
  runId?: string
  reason?: string
}

export interface McpElicitationRespondParams {
  requestId: string
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, unknown>
  sessionId?: string
  tenantId?: string
}

export interface CommandJobStdinParams {
  jobId: string
  data?: string
  closeStdin?: boolean
  cols?: number
  rows?: number
  sessionId?: string
  tenantId?: string
}

export interface CommandJobCancelParams {
  jobId: string
  reason?: string
  sessionId?: string
  tenantId?: string
}

export interface CommandJobSubscribeParams {
  jobId: string
  sessionId?: string
  tenantId?: string
}

export interface CommandJobUnsubscribeParams {
  jobId: string
}

export interface SubagentLifecycleNotification {
  runId: string
  parentSessionId?: string
  childSessionId?: string
  status: string
  phase?: string
  error?: string
  timestamp: number
}

export interface McpElicitationRequestNotification {
  requestId: string
  serverId: string
  serverName: string
  sessionId: string
  toolCallId?: string
  message: string
  requestedSchema?: Record<string, unknown>
  expiresAt: number
}

export interface McpServerEventNotification {
  serverId: string
  serverName?: string
  sessionId?: string
  event: unknown
  timestamp: number
}

export interface CommandOutputDeltaNotification {
  jobId: string
  sessionId?: string
  stream: 'stdout' | 'stderr' | 'pty'
  chunk: string
  offset: number
  eof?: boolean
  exitCode?: number | null
}

export interface CronRunUpdatedNotification {
  runId: string
  jobId: string
  jobName: string
  status: string
  triggerKind: 'scheduled' | 'manual'
  sessionId: string
  rootRunId?: string
  archivedAt?: number | null
  updatedAt: number
}

export interface CronNotificationCreatedNotification {
  notification: {
    id: string
    tenantId: string
    runId: string
    eventKey: string
    payload: {
      jobId: string
      jobName: string
      status: string
      sessionId: string
      rootRunId?: string
      requestId?: string
    }
    createdAt: number
    readAt?: number
  }
  unreadCount: number
}

export type RpcNotificationMethod =
  | 'subagent.lifecycle'
  | 'mcp.elicitation.request'
  | 'mcp.server.event'
  | 'command.output.delta'
  | 'cron.run.updated'
  | 'cron.notification.created'

export function createSuccessResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

export function createErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

export function createNotification<TParams>(
  method: RpcNotificationMethod,
  params: TParams,
): JsonRpcNotification<TParams> {
  return {
    jsonrpc: '2.0',
    method,
    params,
  }
}
