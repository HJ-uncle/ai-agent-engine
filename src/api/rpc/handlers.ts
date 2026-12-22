import type { FastifyInstance } from 'fastify'
import { INSTANCE_TOKEN_HEADER } from '../../auth/instance-token.js'
import { commandJobs as defaultCommandJobs, type CommandJobManager } from '../../core/command-jobs/index.js'
import type { CommandJobScope } from '../../core/command-jobs/types.js'
import {
  mcpElicitationBroker as defaultElicitationBroker,
  type McpElicitationBroker,
} from '../../tools/mcp/elicitation-broker.js'
import type { RpcNotificationHub, RpcNotificationTarget } from './notifications.js'
import {
  RPC_ERROR_CODES,
  RpcError,
  type ChatStreamCancelParams,
  type CommandJobCancelParams,
  type CommandJobStdinParams,
  type CommandJobSubscribeParams,
  type CommandJobUnsubscribeParams,
  type EngineHealthResult,
  type EngineRequestEncoding,
  type EngineRequestParams,
  type EngineRequestResult,
  type McpElicitationRespondParams,
} from './protocol.js'

function defaultGetInstanceToken(): string {
  return process.env.AETHER_INSTANCE_TOKEN?.trim() ?? ''
}

export interface RpcHandlerContext {
  fastify: FastifyInstance
  instanceId: string
  getClientCount: () => number
  notificationHub: RpcNotificationHub
  elicitationBroker?: McpElicitationBroker
  commandJobs?: CommandJobManager
  getInstanceToken?: () => string
}

function asRecord(value: unknown, methodName: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, `${methodName} expects an object params payload`)
  }
  return value as Record<string, unknown>
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, `Missing or invalid "${fieldName}"`)
  }
  return value
}

/**
 * Reject SSE/long-lived streaming routes over unary `engine.request` RPC.
 */
export function isStreamingRoute(method: string, rawPath: string): boolean {
  const pathname = rawPath.split('?')[0]!.replace(/\/+$/, '') || '/'
  const normalized = pathname.startsWith('/api/v1/')
    ? pathname.slice('/api/v1'.length)
    : pathname === '/api/v1'
      ? '/'
      : pathname
  const upperMethod = method.toUpperCase()

  if (normalized === '/chat' && (upperMethod === 'POST' || upperMethod === 'GET')) {
    return true
  }
  if (normalized === '/chat/stream') {
    return true
  }
  if (/^\/command-jobs\/[^/]+\/stream$/.test(normalized)) {
    return true
  }
  if (normalized === '/events' || normalized === '/events/stream') {
    return true
  }
  return false
}

function buildInjectUrl(
  rawPath: string,
  query?: EngineRequestParams['query'],
): string {
  if (!query || Object.keys(query).length === 0) return rawPath

  const [pathname, existingSearch] = rawPath.split('?', 2)
  const searchParams = new URLSearchParams(existingSearch ?? '')
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        searchParams.append(key, String(item))
      }
    } else {
      searchParams.set(key, String(value))
    }
  }
  const qs = searchParams.toString()
  return qs ? `${pathname}?${qs}` : pathname!
}

function normalizeResponseHeaders(
  headers: Record<string, string | number | string[] | undefined>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    out[key.toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value)
  }
  return out
}

function isTextContentType(contentType: string): boolean {
  if (!contentType) return true
  if (contentType.startsWith('text/')) return true
  if (contentType.includes('xml')) return true
  if (contentType.includes('javascript')) return true
  if (contentType.includes('x-www-form-urlencoded')) return true
  return false
}

function decodeInjectBody(
  rawPayload: Buffer,
  bodyText: string,
  contentType: string,
  requestedEncoding?: EngineRequestEncoding | 'auto',
): { body: unknown; encoding: EngineRequestEncoding } {
  const mode = requestedEncoding ?? 'auto'
  if (mode === 'base64') {
    return { body: rawPayload.toString('base64'), encoding: 'base64' }
  }
  if (mode === 'text') {
    return { body: bodyText, encoding: 'text' }
  }
  if (mode === 'json') {
    if (rawPayload.length === 0) return { body: null, encoding: 'json' }
    try {
      return { body: JSON.parse(bodyText), encoding: 'json' }
    } catch {
      return { body: bodyText, encoding: 'text' }
    }
  }

  // auto mode based on content-type
  const lowerCt = contentType.toLowerCase()
  if (lowerCt.includes('application/json') || lowerCt.includes('+json')) {
    if (rawPayload.length === 0) return { body: null, encoding: 'json' }
    try {
      return { body: JSON.parse(bodyText), encoding: 'json' }
    } catch {
      return { body: bodyText, encoding: 'text' }
    }
  }
  if (rawPayload.length === 0 || isTextContentType(lowerCt)) {
    return { body: bodyText, encoding: 'text' }
  }
  return { body: rawPayload.toString('base64'), encoding: 'base64' }
}

async function resolveCommandJobScope(
  jobs: CommandJobManager,
  jobId: string,
  sessionId?: string,
  tenantId?: string,
): Promise<CommandJobScope> {
  const resolvedTenant = tenantId?.trim() || 'default'
  if (sessionId && sessionId.trim().length > 0) {
    return { tenantId: resolvedTenant, sessionId: sessionId.trim() }
  }
  const active = await jobs.listActiveForTenant(resolvedTenant)
  const found = active.find(item => item.jobId === jobId)
  if (!found) {
    throw new RpcError(RPC_ERROR_CODES.NOT_FOUND, `Command job not found: ${jobId}`)
  }
  return {
    tenantId: resolvedTenant,
    sessionId: found.sessionId,
    ...(found.workspaceRoot ? { workspaceRoot: found.workspaceRoot } : {}),
  }
}

async function handleEngineHealth(ctx: RpcHandlerContext): Promise<EngineHealthResult> {
  return {
    status: 'ok',
    instanceId: ctx.instanceId,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    rpc: {
      clients: ctx.getClientCount(),
    },
  }
}

async function handleEngineRequest(
  rawParams: unknown,
  ctx: RpcHandlerContext,
): Promise<EngineRequestResult> {
  const params = asRecord(rawParams, 'engine.request') as unknown as EngineRequestParams
  const method = requireNonEmptyString(params.method, 'method').toUpperCase()
  const rawPath = requireNonEmptyString(params.path, 'path')

  if (!rawPath.startsWith('/')) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'engine.request "path" must start with "/"')
  }

  if (isStreamingRoute(method, rawPath)) {
    throw new RpcError(
      RPC_ERROR_CODES.STREAMING_ROUTE_NOT_ALLOWED,
      `Streaming Route Not Allowed: ${method} ${rawPath}`,
    )
  }

  const url = buildInjectUrl(rawPath, params.query)
  const headers: Record<string, string> = {}
  if (params.headers && typeof params.headers === 'object') {
    for (const [k, v] of Object.entries(params.headers)) {
      if (v !== undefined && v !== null) {
        headers[k.toLowerCase()] = String(v)
      }
    }
  }

  const instanceToken = (ctx.getInstanceToken ?? defaultGetInstanceToken)()
  if (instanceToken && !headers[INSTANCE_TOKEN_HEADER]) {
    headers[INSTANCE_TOKEN_HEADER] = instanceToken
  }

  let payload: string | Buffer | Record<string, unknown> | undefined
  if (params.body !== undefined) {
    if (typeof params.body === 'string' || Buffer.isBuffer(params.body)) {
      payload = params.body
    } else {
      if (!headers['content-type']) {
        headers['content-type'] = 'application/json'
      }
      payload = JSON.stringify(params.body)
    }
  }

  const res = await ctx.fastify.inject({
    method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS',
    url,
    headers,
    ...(payload !== undefined ? { payload } : {}),
  })

  const normalizedHeaders = normalizeResponseHeaders(res.headers)
  const ctHeader = normalizedHeaders['content-type']
  const contentType = Array.isArray(ctHeader) ? ctHeader[0] ?? '' : ctHeader ?? ''
  const decoded = decodeInjectBody(res.rawPayload, res.body, contentType, params.responseEncoding)

  return {
    status: res.statusCode,
    headers: normalizedHeaders,
    body: decoded.body,
    encoding: decoded.encoding,
  }
}

async function handleChatStreamCancel(
  rawParams: unknown,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  const params = (rawParams === undefined ? {} : asRecord(rawParams, 'chat.stream.cancel')) as ChatStreamCancelParams
  const body: Record<string, unknown> = {}
  if (typeof params.sessionId === 'string' && params.sessionId.trim().length > 0) {
    body.sessionId = params.sessionId.trim()
  }
  if (typeof params.runId === 'string' && params.runId.trim().length > 0) {
    body.runId = params.runId.trim()
  }
  if (typeof params.reason === 'string' && params.reason.trim().length > 0) {
    body.reason = params.reason.trim()
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  const instanceToken = (ctx.getInstanceToken ?? defaultGetInstanceToken)()
  if (instanceToken) {
    headers[INSTANCE_TOKEN_HEADER] = instanceToken
  }

  const res = await ctx.fastify.inject({
    method: 'POST',
    url: '/api/v1/chat/cancel',
    headers,
    payload: JSON.stringify(body),
  })

  let parsed: unknown = res.body
  try {
    parsed = res.body ? JSON.parse(res.body) : {}
  } catch {
    // keep raw string
  }

  if (res.statusCode >= 400) {
    throw new RpcError(
      res.statusCode === 400 ? RPC_ERROR_CODES.INVALID_PARAMS : RPC_ERROR_CODES.INTERNAL_ERROR,
      `chat.stream.cancel failed with HTTP ${res.statusCode}`,
      parsed,
    )
  }
  return parsed
}

async function handleMcpElicitationRespond(
  rawParams: unknown,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  const params = asRecord(rawParams, 'mcp.elicitation.respond') as unknown as McpElicitationRespondParams
  const requestId = requireNonEmptyString(params.requestId, 'requestId')
  const action = params.action
  if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
    throw new RpcError(
      RPC_ERROR_CODES.INVALID_PARAMS,
      'mcp.elicitation.respond "action" must be "accept", "decline", or "cancel"',
    )
  }

  const broker = ctx.elicitationBroker ?? defaultElicitationBroker
  return broker.respond(
    requestId,
    {
      tenantId: params.tenantId?.trim() || 'default',
      ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
    },
    {
      action,
      ...(params.content !== undefined ? { content: params.content } : {}),
    },
  )
}

async function handleCommandJobStdin(
  rawParams: unknown,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  const params = asRecord(rawParams, 'command.job.stdin') as unknown as CommandJobStdinParams
  const jobId = requireNonEmptyString(params.jobId, 'jobId')
  const jobs = ctx.commandJobs ?? defaultCommandJobs
  const scope = await resolveCommandJobScope(jobs, jobId, params.sessionId, params.tenantId)

  const hasResize = typeof params.cols === 'number' && typeof params.rows === 'number'
  if (hasResize) {
    await jobs.resize(jobId, params.cols!, params.rows!, scope)
  }

  const hasData = typeof params.data === 'string' && params.data.length > 0
  const shouldWrite = hasData || params.closeStdin === true || !hasResize
  if (shouldWrite) {
    const result = await jobs.writeStdin(scope, jobId, params.data ?? '', {
      closeStdin: params.closeStdin,
    })
    return { ok: true, ...result }
  }

  return { ok: true, jobId, resized: true, cols: params.cols, rows: params.rows }
}

async function handleCommandJobCancel(
  rawParams: unknown,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  const params = asRecord(rawParams, 'command.job.cancel') as unknown as CommandJobCancelParams
  const jobId = requireNonEmptyString(params.jobId, 'jobId')
  const jobs = ctx.commandJobs ?? defaultCommandJobs
  const scope = await resolveCommandJobScope(jobs, jobId, params.sessionId, params.tenantId)
  const job = await jobs.cancel(scope, jobId, params.reason ?? 'Cancelled via RPC')
  return { ok: true, job }
}

async function handleCommandJobSubscribe(
  rawParams: unknown,
  client: RpcNotificationTarget,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  const params = asRecord(rawParams, 'command.job.subscribe') as unknown as CommandJobSubscribeParams
  const jobId = requireNonEmptyString(params.jobId, 'jobId')
  return ctx.notificationHub.subscribeCommandJob(client, jobId, {
    sessionId: params.sessionId,
    tenantId: params.tenantId,
  })
}

async function handleCommandJobUnsubscribe(
  rawParams: unknown,
  client: RpcNotificationTarget,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  const params = asRecord(rawParams, 'command.job.unsubscribe') as unknown as CommandJobUnsubscribeParams
  const jobId = requireNonEmptyString(params.jobId, 'jobId')
  return ctx.notificationHub.unsubscribeCommandJob(client.id, jobId)
}

export async function dispatchRpcMethod(
  method: string,
  params: unknown,
  client: RpcNotificationTarget,
  ctx: RpcHandlerContext,
): Promise<unknown> {
  switch (method) {
    case 'engine.health':
      return handleEngineHealth(ctx)
    case 'engine.request':
      return handleEngineRequest(params, ctx)
    case 'chat.stream.cancel':
      return handleChatStreamCancel(params, ctx)
    case 'mcp.elicitation.respond':
      return handleMcpElicitationRespond(params, ctx)
    case 'command.job.stdin':
      return handleCommandJobStdin(params, ctx)
    case 'command.job.cancel':
      return handleCommandJobCancel(params, ctx)
    case 'command.job.subscribe':
      return handleCommandJobSubscribe(params, client, ctx)
    case 'command.job.unsubscribe':
      return handleCommandJobUnsubscribe(params, client, ctx)
    default:
      throw new RpcError(RPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`)
  }
}
