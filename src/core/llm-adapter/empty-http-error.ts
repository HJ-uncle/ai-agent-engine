import type { Message } from '../agent-context/index.js'
import type { LLMAdapterOptions } from './types.js'

const ALLOWED_RESPONSE_HEADERS = [
  'request-id',
  'x-request-id',
  'x-amzn-requestid',
  'cf-ray',
  'server',
  'via',
  'content-type',
  'content-length',
] as const

const REQUEST_ID_HEADERS = ['request-id', 'x-request-id', 'x-amzn-requestid', 'cf-ray'] as const

const SENSITIVE_VALUE_PATTERN = /\b(?:Bearer\s+\S+|(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{8,}|(?:api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*\S+)/i

export interface EmptyHttpErrorRequestSummary {
  provider?: string
  model?: string
  messageCount: number
  lastRole?: string
  toolCallCount: number
  toolResultCount: number
  hasReasoning: boolean
  hasTools: boolean
}

export interface EmptyHttpErrorContext {
  provider?: string
  model?: string
  messages?: Message[]
  options?: LLMAdapterOptions
}

export interface EmptyHttpErrorMeta {
  providerRequestId?: string
  responseHeaders?: Record<string, string>
  requestSummary?: EmptyHttpErrorRequestSummary
}

type ErrorWithHttpMeta = Error & EmptyHttpErrorMeta & {
  status?: number
  statusCode?: number
  httpStatus?: number
  headers?: unknown
  request_id?: unknown
  requestID?: unknown
  __emptyHttpErrorEnriched?: boolean
}

function sanitizeHeaderValue(raw: unknown, maxLength = 120): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.replace(/[\r\n\t]+/g, ' ').trim()
  if (!trimmed || SENSITIVE_VALUE_PATTERN.test(trimmed)) return undefined
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 3)}...` : trimmed
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(key: string): string | null }).get(name)
    return sanitizeHeaderValue(value)
  }
  const record = headers as Record<string, unknown>
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === target) {
      return sanitizeHeaderValue(Array.isArray(value) ? value[0] : value)
    }
  }
  return undefined
}

function extractSafeResponseHeaders(headers: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  for (const name of ALLOWED_RESPONSE_HEADERS) {
    const value = readHeader(headers, name)
    if (value) result[name] = value
  }
  return result
}

function summarizeRequest(context: EmptyHttpErrorContext): EmptyHttpErrorRequestSummary {
  const messages = context.messages ?? []
  let toolCallCount = 0
  let toolResultCount = 0
  let hasReasoning = false

  for (const msg of messages) {
    if (msg.role === 'tool') toolResultCount += 1
    if (Array.isArray(msg.toolCall) && msg.toolCall.length > 0) {
      toolCallCount += msg.toolCall.length
    } else if (msg.toolCall && typeof msg.toolCall === 'object') {
      toolCallCount += 1
    }
    if (typeof msg.reasoningContent === 'string' && msg.reasoningContent.length > 0) {
      hasReasoning = true
    }
  }

  return {
    ...(context.provider ? { provider: context.provider } : {}),
    ...(context.model ?? context.options?.model ? { model: context.model ?? context.options?.model } : {}),
    messageCount: messages.length,
    ...(messages.length > 0 ? { lastRole: messages[messages.length - 1].role } : {}),
    toolCallCount,
    toolResultCount,
    hasReasoning,
    hasTools: Boolean(context.options?.tools && context.options.tools.length > 0),
  }
}

export function isEmptyBodyHttpError(error: unknown): error is ErrorWithHttpMeta {
  if (!(error instanceof Error)) return false
  const err = error as ErrorWithHttpMeta
  const status = err.status ?? err.statusCode ?? err.httpStatus
  if (typeof status !== 'number' || status < 400 || status > 599) return false
  return /\(no body\)|^status code \d{3}$/i.test(err.message.trim()) || err.message.trim() === `${status} status code (no body)`
}

/**
 * Enrich empty-body 4xx/5xx SDK errors with sanitized response headers,
 * a structural request summary (no prompt/payload content), and request-id.
 * Idempotent: calling multiple times on the same Error instance is safe.
 */
export function enrichEmptyBodyHttpError<T>(error: T, context: EmptyHttpErrorContext): T & EmptyHttpErrorMeta {
  if (!isEmptyBodyHttpError(error) || error.__emptyHttpErrorEnriched) return error as T & EmptyHttpErrorMeta

  const responseHeaders = extractSafeResponseHeaders(error.headers)
  const requestIdFromHeaders = REQUEST_ID_HEADERS
    .map(name => responseHeaders[name])
    .find((value): value is string => Boolean(value))
  const providerRequestId = requestIdFromHeaders
    ?? sanitizeHeaderValue(error.request_id)
    ?? sanitizeHeaderValue(error.requestID)
    ?? sanitizeHeaderValue(error.providerRequestId)

  const requestSummary = summarizeRequest(context)

  error.__emptyHttpErrorEnriched = true
  if (providerRequestId) error.providerRequestId = providerRequestId
  if (Object.keys(responseHeaders).length > 0) error.responseHeaders = responseHeaders
  error.requestSummary = requestSummary

  if (providerRequestId && !error.message.includes(providerRequestId)) {
    error.message = `${error.message} [request-id: ${providerRequestId}]`
  }

  return error as T & EmptyHttpErrorMeta
}
