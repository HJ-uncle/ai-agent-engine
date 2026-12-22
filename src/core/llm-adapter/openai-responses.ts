import OpenAI from 'openai'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import type { Response as ResponsesResponse, ResponseCreateParamsNonStreaming, ResponseCreateParamsStreaming, ResponseInputImage, ResponseInputItem, ResponseInputText, ResponseStreamEvent } from 'openai/resources/responses/responses'
import type { Fetch } from 'openai/core'
import { _iterSSEMessages } from 'openai/streaming'
import { getDefaultSecurityMode, setSecurityMode } from '../../security/policy-engine.js'
import { requestContextMessages } from './request-context.js'
import { observeRequest, observeStreamRequest, openAIUsage, openAIUsageSnapshot, openAIUsageFromSnapshot, parseOutputTokenLimitError, prepareRequestContext, type OpenAIUsageSnapshot } from './request-attempt.js'
import { mergeRawUsageObservation, rawOpenAIResponsesUsage } from './cache-diagnostics.js'
import { preserveProviderStreamErrors } from './anthropic-stream-error.js'
import { DataInspectionError, inspectionPayload } from './data-inspection.js'
import { isAbortError } from '../utils/abort.js'
import { resolveWireReasoningEffort, type ReasoningEffortCatalog } from './thinking.js'
import { estimateTokens } from '../utils/tokens.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageDimensionsDescription, imageToolPayload, imageVersionDescription } from '../utils/multimodal-context.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
import { applyChatExtraParams } from '../model-capabilities/overrides.js'
import { redactGatewayApiKey } from '../model-gateways/contract.js'
import type { Message, ProviderReasoningReplay, ResponsesReasoningItem } from '../agent-context/index.js'
import type { LLMAdapter, LLMAdapterOptions, LLMResponse, LLMStreamChunk } from './types.js'

import { guardedHttp } from '../../security/guarded-http.js'
export function responsesBaseUrl(value: string | undefined): string | undefined {
  if (!value) return value
  const trimmed = value.replace(/\/+$/, '')
  const url = new URL(trimmed)
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) throw new Error('Responses gateway URL must be an HTTP(S) API prefix without credentials, query or fragment.')
  // A gateway may use an unprefixed root. A leading slash in a relative URL
  // would silently discard its tenant/application prefix in the SDK.
  const urlString = url.toString().replace(/\/$/, '')
  return `${urlString}/`
}

type ImagePolicy = 'include' | 'omit' | 'reject'
type InputPart = ResponseInputText | ResponseInputImage
const inputText = (text: string): ResponseInputText => ({ type: 'input_text', text })
const omittedImage = 'Image pixels were not sent: vision is disabled for the selected model.'

function inputImage(url: string | undefined, detail?: string): ResponseInputImage {
  if (typeof url !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(url)) throw new Error('Responses gateway currently accepts only inline PNG, JPEG, WebP or GIF images.')
  return { type: 'input_image', image_url: url, detail: detail === 'low' || detail === 'high' ? detail : 'auto' }
}

function contentParts(content: Message['content'], policy: ImagePolicy): InputPart[] {
  if (typeof content === 'string') return [inputText(content)]
  const parts: InputPart[] = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') parts.push(inputText(part.text))
    else if (part?.type === 'image_url' || part?.type === 'image') {
      if (policy === 'reject') throw new Error('当前对话模型不支持直接看图，请选择支持图片输入的模型或移除本次图片。')
      if (policy === 'omit') { parts.push(inputText(omittedImage)); continue }
      const source = part.source
      const url = part.image_url?.url ?? (source?.type === 'base64' && typeof source.data === 'string'
        ? `data:${source.media_type ?? 'image/png'};base64,${source.data}` : source?.url)
      parts.push(inputImage(url, part.image_url?.detail))
    }
  }
  return parts
}

function toolOutput(content: Message['content'], supportsVision: boolean): string | InputPart[] {
  let parts: InputPart[]
  if (typeof content === 'string') {
    const image = imageToolPayload(content)
    if (!image) {
      // An invalid native-image envelope must not fall back to sending its raw base64 as prose.
      if (content.trimStart().startsWith('{') && content.includes('"dataUrl"')) {
        try {
          const candidate = JSON.parse(content)
          if (typeof candidate?.dataUrl === 'string' && candidate.dataUrl.startsWith('data:image/')) return 'Image pixels were not sent: the native image payload is invalid or exceeds the byte limit.'
        } catch { /* ordinary output may quote an example containing dataUrl */ }
      }
      return content
    }
    const path = typeof image.path === 'string' ? image.path : typeof image.filename === 'string' ? image.filename : ''
    const description = typeof image.description === 'string' ? image.description.slice(0, 1024) : ''
    const evidence = [path ? `[Image evidence: ${path}]` : '', description, imageDimensionsDescription(image).trim(),
      imageVersionDescription(image.fileVersion).trim(), browserSnapshotImageText(image)].filter(Boolean).join('\n')
    parts = evidence ? [inputText(evidence)] : []
    parts.push(supportsVision ? inputImage(image.dataUrl) : inputText(omittedImage))
  } else {
    parts = contentParts(content, supportsVision ? 'include' : 'omit')
  }
  // Text-only gateways also commonly require a string for function_call_output.
  if (parts.every((part): part is ResponseInputText => part.type === 'input_text')) return parts.map(part => part.text).join('\n')
  return parts
}

export interface ResponsesReplayOptions {
  /** Normalized route key (`baseUrl|model`); only replay items matching this route. */
  replayRoute?: string
  /** Disable opaque reasoning item replay when the route rejected reasoning inputs. */
  replayReasoning?: boolean
}

function normalizeReplayReasoningItem(item: unknown): ResponsesReasoningItem | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const record = item as { type?: unknown; id?: unknown; summary?: unknown; content?: unknown; encrypted_content?: unknown }
  if (record.type !== 'reasoning') return null
  const encryptedContent = typeof record.encrypted_content === 'string' && record.encrypted_content
    ? record.encrypted_content
    : undefined
  const content: NonNullable<ResponsesReasoningItem['content']> = []
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'reasoning_text' && typeof (part as { text?: unknown }).text === 'string' && (part as { text: string }).text.length > 0) {
        content.push({ type: 'reasoning_text', text: (part as { text: string }).text })
      }
    }
  }
  if (!encryptedContent && content.length === 0) return null
  const summary: ResponsesReasoningItem['summary'] = []
  if (Array.isArray(record.summary)) {
    for (const part of record.summary) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'summary_text' && typeof (part as { text?: unknown }).text === 'string') {
        summary.push({ type: 'summary_text', text: (part as { text: string }).text })
      }
    }
  }
  const id = typeof record.id === 'string' && record.id.trim() ? record.id : undefined
  return {
    type: 'reasoning',
    ...(id ? { id } : {}),
    summary,
    ...(content.length ? { content } : {}),
    ...(encryptedContent ? { encrypted_content: encryptedContent } : {}),
  }
}

function extractResponseReasoningItems(response: unknown): ResponsesReasoningItem[] {
  if (!response || typeof response !== 'object') return []
  const output = (response as { output?: unknown }).output
  if (!Array.isArray(output)) return []
  const items: ResponsesReasoningItem[] = []
  for (const raw of output) {
    const item = normalizeReplayReasoningItem(raw)
    if (item) items.push(item)
  }
  return items
}

function buildProviderReasoningReplay(route: string | undefined, items: ResponsesReasoningItem[]): ProviderReasoningReplay | undefined {
  if (!route || !items.length) return undefined
  return { protocol: 'openai-responses', route, items }
}

export function messagesToResponses(
  messages: Message[],
  supportsVision = true,
  requestContext?: string,
  systemPrompt?: string,
  replayOptions?: ResponsesReplayOptions,
): ResponseInputItem[] {
  const result: ResponseInputItem[] = []
  if (systemPrompt) {
    result.push({ role: 'system', content: [inputText(systemPrompt)] })
  }
  const input = requestContextMessages(messages, requestContext)
  // A deferred or cancelled invocation may have no durable tool result. Responses
  // rejects both that dangling call and an output whose call was never replayed.
  const calls = new Map<string, Array<{ call: number; output?: number }>>()
  for (const [index, message] of input.entries()) {
    if (message.role === 'assistant' && message.toolCall) {
      const entries = calls.get(message.toolCall.id) ?? []
      entries.push({ call: index })
      calls.set(message.toolCall.id, entries)
    } else if (message.role === 'tool' && message.toolCallId) {
      const call = calls.get(message.toolCallId)?.find(item => item.output === undefined)
      if (call) call.output = index
    }
  }
  // Runtime context is an appended user-role message, but never the user's current turn.
  const currentUser = supportsVision ? -1 : messages.reduce((last, message, i) => message.role === 'user' ? i : last, -1)
  const allowReasoningReplay = replayOptions?.replayReasoning !== false && Boolean(replayOptions?.replayRoute)
  for (const [index, message] of input.entries()) {
    if (message.role === 'tool') {
      if (!message.toolCallId) continue
      const call = calls.get(message.toolCallId)?.find(item => item.output === index)
      if (!call) continue
      const output = toolOutput(modelMessageContent(message), supportsVision)
      result.push({ type: 'function_call_output', call_id: message.toolCallId, output } as ResponseInputItem)
      continue
    }
    if (message.role === 'user' || message.role === 'system') {
      const policy = supportsVision ? 'include' : index === currentUser ? 'reject' : 'omit'
      result.push({ role: message.role, content: contentParts(modelMessageContent(message), policy) })
      continue
    }
    if (message.role === 'assistant') {
      const call = message.toolCall
      const hasPairedCall = Boolean(call && calls.get(call.id)?.find(item => item.call === index)?.output !== undefined)
      const content = modelMessageContent(message)
      const hasText = typeof content === 'string' && Boolean(content.trim())
      // Replay opaque reasoning items (e.g. encrypted_content) only to the
      // originating Responses route & model, and only when the assistant turn
      // emits a paired call or visible text.
      if (
        allowReasoningReplay
        && (hasPairedCall || hasText)
        && message.providerReasoning?.protocol === 'openai-responses'
        && message.providerReasoning.route === replayOptions?.replayRoute
      ) {
        for (const rawItem of message.providerReasoning.items) {
          const item = normalizeReplayReasoningItem(rawItem)
          if (item) result.push(item as unknown as ResponseInputItem)
        }
      }
      if (call && hasPairedCall) {
        const item = { type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) }
        result.push(item as ResponseInputItem)
      }
      if (hasText) result.push({ role: 'assistant', content: [{ type: 'output_text', text: content }] } as ResponseInputItem)
    }
  }
  return result
}

export function responsesUsage(value: unknown, previous?: OpenAIUsageSnapshot): OpenAIUsageSnapshot | undefined {
  const usage = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  if (!usage) return previous
  const base = openAIUsageSnapshot({ prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens }, previous)
  if (!base) return undefined
  const input = usage.input_tokens_details as Record<string, unknown> | undefined
  const output = usage.output_tokens_details as Record<string, unknown> | undefined
  const cache = typeof input?.cached_tokens === 'number' && Number.isFinite(input.cached_tokens) && input.cached_tokens >= 0 ? input.cached_tokens : undefined
  const reasoning = typeof output?.reasoning_tokens === 'number' && Number.isFinite(output.reasoning_tokens) && output.reasoning_tokens >= 0 ? output.reasoning_tokens : undefined
  return { ...base,
    ...(cache !== undefined ? { cacheHitTokens: cache, ...(base.promptTokens !== undefined ? { cacheMissTokens: Math.max(0, base.promptTokens - cache) } : {}) } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}) }
}

function extractMessageText(item: unknown): string {
  if (!item || typeof item !== 'object') return ''
  const record = item as { type?: unknown; content?: unknown }
  if (record.type !== 'message' || !Array.isArray(record.content)) return ''
  let text = ''
  for (const part of record.content) {
    if (!part || typeof part !== 'object') continue
    const entry = part as { type?: unknown; text?: unknown }
    if ((entry.type === 'output_text' || entry.type === 'text') && typeof entry.text === 'string') {
      text += entry.text
    }
  }
  return text
}

function extractResponseOutputText(response: unknown): string {
  if (!response || typeof response !== 'object') return ''
  const record = response as { output_text?: unknown; output?: unknown }
  if (typeof record.output_text === 'string' && record.output_text.length > 0) return record.output_text
  if (!Array.isArray(record.output)) return ''
  return record.output.map(extractMessageText).join('')
}

function extractResponseReasoningText(response: unknown): string {
  if (!response || typeof response !== 'object') return ''
  const output = (response as { output?: unknown }).output
  if (!Array.isArray(output)) return ''
  let text = ''
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    const record = item as { type?: unknown; summary?: unknown }
    if (record.type !== 'reasoning' || !Array.isArray(record.summary)) continue
    for (const part of record.summary) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'summary_text' && typeof (part as { text?: unknown }).text === 'string') {
        text += (part as { text: string }).text
      }
    }
  }
  return text
}

export function responseToLLM(response: ResponsesResponse, replayRoute?: string): LLMResponse {
  const finishReason = response.status === 'incomplete' || response.incomplete_details?.reason === 'max_output_tokens' ? 'length' : response.status === 'completed' ? 'stop' : 'error'
  const toolCalls: NonNullable<LLMResponse['toolCalls']> = []
  for (const item of response.output ?? []) {
    if (item.type !== 'function_call') continue
    if (finishReason === 'length') throw Object.assign(new Error('Responses tool arguments were truncated; no tool was executed.'), { code: 'INCOMPLETE_TOOL_CALL', retryable: false })
    const args = JSON.parse(item.arguments) as unknown
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Responses function call arguments must be a JSON object.')
    toolCalls.push({ id: item.call_id, name: item.name, args: args as Record<string, unknown> })
  }
  const usage = openAIUsageFromSnapshot(responsesUsage(response.usage))
  const reasoning = extractResponseReasoningText(response) || undefined
  const providerReasoning = buildProviderReasoningReplay(replayRoute, extractResponseReasoningItems(response))
  return { content: extractResponseOutputText(response), reasoningContent: reasoning,
    ...(providerReasoning ? { providerReasoning } : {}),
    ...(toolCalls.length ? { toolCalls, finishReason: 'tool_calls' } : { finishReason }),
    ...(usage ?? { promptTokens: 0, completionTokens: 0 }), model: response.model,
    // Only shared usage observation reads this; the wire response never reaches
    // history, logs or the renderer.
    ...(response.usage ? { usage: response.usage } : {}) } as LLMResponse & { usage?: unknown }
}

function privateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (ip.startsWith('::ffff:')) return privateAddress(ip.slice(7))
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || /^fe[89ab]/.test(ip)) return true
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || a === 127 || a === 0 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127
}

async function assertPrivatePlaintext(url: URL): Promise<void> {
  if (url.protocol !== 'http:') return
  const addresses = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true, verbatim: true })
  if (!addresses.length || addresses.some(item => !privateAddress(item.address))) throw new Error('Responses 明文网关只允许回环或私有网络地址，请改用 HTTPS。')
}

function sanitizeGatewayErrorDetail(value: unknown, apiKey: string | undefined, maxLength = 500): string | undefined {
  if (typeof value !== 'string') return undefined
  const collapsed = redactGatewayApiKey(value, apiKey)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*['"]?[^\s'",;}{]+/gi, '[redacted]')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!collapsed) return undefined
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 3)}...` : collapsed
}

const RETRYABLE_RESPONSES_GATEWAY_CODES = new Set([
  'upstream_error',
  'upstream_stream_error',
  'server_error',
  'internal_error',
  'overloaded_error',
  'rate_limit_exceeded',
  'service_unavailable',
  'bad_gateway',
  'gateway_timeout',
])

function extractGatewayErrorDetailText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (Array.isArray(value)) {
    const parts = value
      .map(item => extractGatewayErrorDetailText(item))
      .filter((item): item is string => Boolean(item))
    return parts.length ? parts.join('; ') : undefined
  }
  if (value && typeof value === 'object') {
    const record = value as { message?: unknown; msg?: unknown; detail?: unknown }
    return extractGatewayErrorDetailText(record.message ?? record.msg ?? record.detail)
  }
  return undefined
}

// OpenAI SDK's makeStatusError only inspects top-level `error`; third-party
// gateways (e.g. FastAPI/proxy layers) often return `{"detail": "..."}` on 4xx,
// causing the SDK to collapse the message into `400 status code (no body)`.
function normalizeGatewayErrorBody(body: string): string {
  const trimmed = body.trim()
  if (!trimmed.startsWith('{')) return body
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body
    if (parsed.error !== undefined) return body
    const detailText = extractGatewayErrorDetailText(parsed.detail ?? parsed.message)
    if (!detailText) return body
    return JSON.stringify({
      ...parsed,
      error: { message: detailText },
    })
  } catch {
    return body
  }
}

function buildResponsesGatewayError(errorLike: unknown, fallback: string, apiKey?: string): Error {
  const record = errorLike && typeof errorLike === 'object' ? errorLike as { code?: unknown; message?: unknown; type?: unknown; detail?: unknown } : undefined
  const code = sanitizeGatewayErrorDetail(record?.code ?? record?.type, apiKey, 80)
  const message = sanitizeGatewayErrorDetail(record?.message ?? extractGatewayErrorDetailText(record?.detail), apiKey)
  const text = code && message
    ? `Responses gateway failed (${code}): ${message}`
    : message
      ? `Responses gateway failed: ${message}`
      : code
        ? `Responses gateway failed (${code}).`
        : fallback
  const retryable = Boolean(
    (code && RETRYABLE_RESPONSES_GATEWAY_CODES.has(code.toLowerCase()))
    || (message && /upstream[_ ](?:stream[_ ])?error|upstream request failed|error decoding response body/i.test(message)),
  )
  return Object.assign(
    new Error(text),
    code ? { providerErrorCode: code } : {},
    retryable ? { retryable: true } : {},
  )
}

function parseResponsesJson<T>(text: string, errorMessage: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new SyntaxError(errorMessage)
  }
}

async function* readResponsesEvents(
  response: Awaited<ReturnType<Fetch>>, controller: AbortController, apiKey?: string,
): AsyncGenerator<ResponseStreamEvent> {
  try {
    for await (const frame of _iterSSEMessages(response, controller)) {
      if (frame.data.startsWith('[DONE]')) return
      const payload = parseResponsesJson<{ type?: string; error?: unknown } | null>(frame.data, 'Responses gateway sent an invalid JSON event.')
      if (frame.event === 'error' || payload?.error) {
        const requestId = response.headers.get('request-id') ?? response.headers.get('x-request-id')
        throw inspectionPayload(payload, requestId) ?? buildResponsesGatewayError(payload?.error ?? payload, 'Responses gateway reported an error event.', apiKey)
      }
      if (!payload || typeof payload.type !== 'string' || (frame.event && !/^(?:response|transcript)\./.test(frame.event))) continue
      const event = payload as ResponseStreamEvent
      if (event.type === 'response.failed') {
        throw buildResponsesGatewayError(event.response?.error, 'Responses gateway reported a failed response.', apiKey)
      }
      if (event.type === 'error') {
        throw buildResponsesGatewayError(event, 'Responses gateway reported an error event.', apiKey)
      }
      yield event
    }
  } finally {
    controller.abort()
  }
}

function redactResponsesFailure(error: unknown, apiKey?: string): unknown {
  if (typeof error === 'string') return redactGatewayApiKey(error, apiKey)
  if (!(error instanceof Error)) return error
  if (error instanceof DataInspectionError && error.providerRequestId &&
    redactGatewayApiKey(error.providerRequestId, apiKey) !== error.providerRequestId) {
    return new DataInspectionError(error.direction)
  }
  const message = redactGatewayApiKey(error.message, apiKey)
  if (error instanceof OpenAI.APIConnectionError) {
    if (!(error.cause instanceof Error)) return message === error.message ? error : new OpenAI.APIConnectionError({ message })
    const cause = redactGatewayApiKey(error.cause.message, apiKey)
    return cause === error.cause.message && message === error.message ? error : new OpenAI.APIConnectionError({ message, cause: new Error(cause) })
  }
  if (error instanceof OpenAI.APIError) {
    return Object.assign(new Error(message), { name: error.name, status: error.status,
      code: typeof error.code === 'string' ? redactGatewayApiKey(error.code, apiKey) : undefined })
  }
  return message === error.message ? error : Object.assign(new Error(message), { name: error.name })
}

const MAX_REJECTED_RESPONSES_ROUTES = 256
const SYSTEM_IN_INPUT_FALLBACK = '__system_in_input__'
const REASONING_IN_INPUT_FALLBACK = '__reasoning_in_input__'
const REASONING_SUMMARY_FALLBACK = '__reasoning_summary__'
const REASONING_OFF_FALLBACK = '__reasoning_off__'
const REASONING_INCLUDE_FALLBACK = '__reasoning_include__'
const rejectedResponsesParamsByRoute = new Map<string, Set<string>>()

export function clearRejectedResponsesParamsForTests(): void {
  rejectedResponsesParamsByRoute.clear()
}

function responsesRouteKey(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}|${model}`
}

function getRejectedResponsesParams(baseUrl: string, model: string): ReadonlySet<string> | undefined {
  return rejectedResponsesParamsByRoute.get(responsesRouteKey(baseUrl, model))
}

function rememberRejectedResponsesParam(baseUrl: string, model: string, param: string): void {
  const key = responsesRouteKey(baseUrl, model)
  let set = rejectedResponsesParamsByRoute.get(key)
  if (!set) {
    if (rejectedResponsesParamsByRoute.size >= MAX_REJECTED_RESPONSES_ROUTES) {
      const oldest = rejectedResponsesParamsByRoute.keys().next().value
      if (oldest !== undefined) rejectedResponsesParamsByRoute.delete(oldest)
    }
    set = new Set<string>()
    rejectedResponsesParamsByRoute.set(key, set)
  }
  set.add(param)
}

function deriveResponsesPromptCacheKey(options: LLMAdapterOptions | undefined): string | undefined {
  const tc = options?.telemetryContext
  if (!tc) return undefined
  const anchor = tc.sessionId ?? tc.rootRunId
  if (!anchor) return undefined
  const bucket = tc.actor === 'subagent' && tc.subagentRunId
    ? `subagent|${tc.subagentRunId}|${anchor}`
    : `${tc.actor ?? 'default'}|${anchor}`
  return `aether-${createHash('sha256').update(bucket).digest('hex').slice(0, 32)}`
}

function detectUnsupportedResponsesParam(
  error: unknown,
  params: Record<string, unknown>,
  hasSystemInInput = false,
  hasReasoningInInput = false,
): string | null {
  const err = error as {
    status?: number
    message?: string
    error?: { message?: string; param?: string }
    response?: { status?: number; data?: { error?: { message?: string; param?: string } } }
  } | undefined
  const status = err?.status ?? err?.response?.status
  if (status !== 400 && status !== 422) return null
  const message = err?.error?.message ?? err?.response?.data?.error?.message ?? err?.message ?? ''
  const explicitParam = err?.error?.param ?? err?.response?.data?.error?.param
  if (hasSystemInInput) {
    const requiresInstructions = explicitParam === 'instructions'
      || /\binstructions\b.*(?:required|missing|must be|cannot be empty|expected)/i.test(message)
      || /(?:missing|required|empty).*\binstructions\b/i.test(message)
      || /must use\s+['"`]?instructions['"`]?/i.test(message)
    const rejectsSystemInInput = /\brole\b.*['"`]?system['"`]?.*(?:not supported|not allowed|unsupported|invalid|disallowed|forbidden)/i.test(message)
      || /(?:invalid|unsupported|disallowed).*role.*['"`]?system['"`]?/i.test(message)
      || /\binput\b.*\bsystem\b.*(?:not supported|not allowed|unsupported|invalid|disallowed)/i.test(message)
      || /\bsystem\b.*(?:message|role).*(?:not supported|not allowed|unsupported|invalid|disallowed)/i.test(message)
      || (explicitParam !== undefined && /^input(?:\[0\]|\.0)?(?:\.role)?$/i.test(explicitParam) && /\bsystem\b/i.test(message))
    if (requiresInstructions || rejectsSystemInInput) {
      return SYSTEM_IN_INPUT_FALLBACK
    }
  }
  const hasReasoningInclude = Array.isArray(params.include)
    && params.include.includes('reasoning.encrypted_content')
  if (hasReasoningInclude) {
    const explicitInclude = explicitParam !== undefined && /^include(?:\[|\.)|^include$/i.test(explicitParam)
    const rejectsInclude = explicitInclude
      || (/\binclude\b/i.test(message) && /(?:not supported|not allowed|unsupported|invalid|unknown|unrecognized|disallowed)/i.test(message))
      || (!hasReasoningInInput && /\bencrypted_content\b/i.test(message) && /(?:not supported|not allowed|unsupported|invalid|unknown|unrecognized|disallowed)/i.test(message))
    if (rejectsInclude) {
      return REASONING_INCLUDE_FALLBACK
    }
  }
  if (hasReasoningInInput) {
    const topLevelReasoningExplicit = explicitParam !== undefined
      && (/^reasoning(?:\.|$)/i.test(explicitParam) || /^include(?:\[|\.|$)/i.test(explicitParam))
      && (Object.prototype.hasOwnProperty.call(params, 'reasoning') || Object.prototype.hasOwnProperty.call(params, 'include'))
    if (!topLevelReasoningExplicit) {
      const explicitInputReasoning = explicitParam !== undefined && (
        /\bencrypted_content\b/i.test(explicitParam)
        || (/^input(?:\[\d+\]|\.\d+)?(?:\.(?:type|encrypted_content|summary|id))?$/i.test(explicitParam)
          && /\b(?:reasoning|encrypted_content)\b/i.test(message))
      )
      const rejectsEncryptedContent = /\bencrypted_content\b/i.test(message)
      const rejectsReasoningItem = /\btype\b.*['"`]?reasoning['"`]?.*(?:not supported|not allowed|unsupported|invalid|unknown|unrecognized|disallowed)/i.test(message)
        || /(?:invalid|unsupported|unknown|unrecognized|disallowed).*\b(?:type\s*['"`]?reasoning['"`]?|reasoning\s+(?:item|input|block))/i.test(message)
        || /(?:invalid|unsupported|unknown|unrecognized|disallowed)\s+value[:\s]+['"`]?reasoning['"`]?/i.test(message)
        || /\breasoning\s+(?:item|input|block)s?\b.*(?:not supported|not allowed|unsupported|invalid|unknown|unrecognized|disallowed)/i.test(message)
        || (/\binput\b/i.test(message) && /\breasoning\b/i.test(message)
          && /(?:not supported|not allowed|unsupported|invalid|unknown|unrecognized|disallowed|cannot|failed to decrypt|invalid signature)/i.test(message))
      if (explicitInputReasoning || rejectsEncryptedContent || rejectsReasoningItem) {
        return REASONING_IN_INPUT_FALLBACK
      }
    }
  }
  const reasoningObj = params.reasoning && typeof params.reasoning === 'object' && !Array.isArray(params.reasoning)
    ? params.reasoning as Record<string, unknown>
    : undefined
  if (reasoningObj && Object.prototype.hasOwnProperty.call(reasoningObj, 'summary')) {
    const rejectsReasoningSummary = explicitParam === 'reasoning.summary'
      || /\breasoning\.summary\b/i.test(message)
      || (/\breasoning\b/i.test(message) && /\bsummar(?:y|ies)\b/i.test(message))
      || (/\bsummary\b/i.test(message) && /(?:not supported|not allowed|unsupported|invalid|unknown|unrecognized|disallowed|verified)/i.test(message))
    if (rejectsReasoningSummary) {
      return REASONING_SUMMARY_FALLBACK
    }
  }
  if (reasoningObj && reasoningObj.effort === 'none') {
    const rejectsNoneEffort = (
      (explicitParam === 'reasoning.effort' || explicitParam === 'reasoning')
      && /(?:unsupported|invalid|not supported|not allowed|must be|supported values|expected)/i.test(message)
    ) || (
      /\bnone\b/i.test(message)
      && /(?:unsupported|invalid|not supported|not allowed|must be|supported values|expected)/i.test(message)
      && /\b(?:effort|reasoning|value)\b/i.test(message)
    )
    if (rejectsNoneEffort) {
      return REASONING_OFF_FALLBACK
    }
  }
  if (reasoningObj && typeof reasoningObj.effort === 'string' && reasoningObj.effort !== 'none') {
    // Rejecting a specific reasoning.effort value (e.g. 'xhigh' or a custom tier)
    // must NOT strip/blacklist top-level 'reasoning' for the entire route.
    const isUnknownParamError = /\b(?:unknown|unrecognized)\s+(?:parameter|field|request argument)\b/i.test(message)
    const isEffortValueError =
      /\b(?:unsupported|invalid)\s+value\b|must be one of|supported values|valid values|expected one of|not a valid\b/i.test(message)
      || (message.toLowerCase().includes(reasoningObj.effort.toLowerCase()) && /\b(?:effort|reasoning)\b/i.test(message))
    if (
      (explicitParam === 'reasoning.effort' && !isUnknownParamError)
      || (isEffortValueError && /\b(?:reasoning\.effort|reasoning|effort)\b/i.test(message))
    ) {
      return null
    }
  }
  const resolveKey = (candidate: string | undefined): string | null => {
    if (!candidate) return null
    if (candidate === 'model' || candidate === 'input' || candidate === 'stream') return null
    if (candidate === 'reasoning.effort') return null
    if (Object.prototype.hasOwnProperty.call(params, candidate)) return candidate
    const root = candidate.split('.')[0]
    if (root && root !== 'model' && root !== 'input' && root !== 'stream' && Object.prototype.hasOwnProperty.call(params, root)) {
      return root
    }
    return null
  }
  if (explicitParam && /unsupported|unknown|unrecognized|not allowed|not permitted|not supported/i.test(message)) {
    const resolved = resolveKey(explicitParam)
    if (resolved) return resolved
  }
  const patterns = [
    /unsupported parameter:\s*['"`]?([a-z0-9_.]+)['"`]?/i,
    /unknown (?:parameter|field):\s*['"`]?([a-z0-9_.]+)['"`]?/i,
    /unrecognized (?:request argument|parameter|field)(?:\s+supplied)?:\s*['"`]?([a-z0-9_.]+)['"`]?/i,
    /['"`]([a-z0-9_.]+)['"`]\s+(?:is not supported|is not allowed|not supported|not permitted)/i,
    /parameter\s+['"`]?([a-z0-9_.]+)['"`]?\s+(?:is not supported|is not allowed)/i,
  ]
  for (const re of patterns) {
    const m = message.match(re)
    const resolved = resolveKey(m?.[1])
    if (resolved) return resolved
  }
  if (/prompt_cache_key/i.test(message) && Object.prototype.hasOwnProperty.call(params, 'prompt_cache_key')) {
    return 'prompt_cache_key'
  }
  if (/prompt_cache_retention/i.test(message) && Object.prototype.hasOwnProperty.call(params, 'prompt_cache_retention')) {
    return 'prompt_cache_retention'
  }
  return null
}

export class OpenAIResponsesAdapter implements LLMAdapter {
  readonly provider = 'openai-responses'
  private readonly client: OpenAI
  private readonly securityMode = getDefaultSecurityMode()
  private readonly baseUrl: string
  private readonly headers: Record<string, string>

  constructor(readonly model: string, private readonly apiKey?: string, baseUrl?: string, private readonly supportsVision = false, headers?: Record<string, string>,
    private readonly effortCatalog?: ReasoningEffortCatalog) {
    if (!apiKey) throw new Error('Responses 网关未配置 Bearer 凭据，请在网关设置中补充。')
    const url = responsesBaseUrl(baseUrl)
    if (!url) throw new Error('Responses 网关必须配置明确的 API 前缀。')
    this.baseUrl = url
    this.headers = { Authorization: `Bearer ${apiKey}`, ...headers }
    // An explicitly imported connection follows the operator's default policy.
    setSecurityMode('default', 'model-gateway', this.securityMode)
    this.client = new OpenAI({ apiKey, baseURL: url, maxRetries: 0, defaultHeaders: headers,
      fetch: ((url: unknown, init: RequestInit) => this.transport(new URL(String(url)), init, true)) as unknown as Fetch })
  }

  private transport(url: URL, init: RequestInit, stream: boolean): Promise<Response> {
    // Reasoning models on Responses gateways routinely exceed the generic 30s HTTP
    // tool cap; keep all network/SSRF/byte policies while deferring deadlines to
    // the caller's signal and SDK timeout.
    return assertPrivatePlaintext(url).then(() => guardedHttp(url.href, { tenantId: 'default', sessionId: 'model-gateway' }, 'model-gateway', {
      method: init.method, headers: Object.fromEntries(new Headers(init.headers)), body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal ?? undefined, timeoutMs: 0, overridePolicyTimeout: true, followRedirects: false, stream,
    })).then(async response => {
      if (response.ok) return preserveProviderStreamErrors(response, 'openai', init.signal)
      const headers = new Headers()
      response.headers.forEach((value, name) => headers.set(name, redactGatewayApiKey(value, this.apiKey)))
      headers.delete('content-length')
      const body = response.body ? await response.text().catch(error => error instanceof Error ? error.message : 'Unable to read gateway error') : null
      const normalizedBody = body === null ? null : normalizeGatewayErrorBody(redactGatewayApiKey(body, this.apiKey))
      return new Response(normalizedBody, {
        status: response.status, statusText: redactGatewayApiKey(response.statusText, this.apiKey), headers,
      })
    })
  }

  private request(
    messages: Message[],
    options: LLMAdapterOptions | undefined,
    stream: boolean,
    outputTokenLimitOverride?: number,
    droppedParams?: ReadonlySet<string>,
  ) {
    // Omit max_output_tokens for unbounded turns so third-party Responses proxies
    // forwarding to lower-cap upstream models (e.g. Anthropic 128K output ceilings)
    // do not reject the request before generation starts. Explicit bounds and
    // upstream-reported retry ceilings remain enforced.
    const explicitMaxOutputTokens = outputTokenLimitOverride !== undefined
      ? Math.max(1, Math.floor(outputTokenLimitOverride))
      : !options?.unboundedOutput && options?.maxTokens !== undefined
        ? Math.max(1, Math.floor(options.maxTokens))
        : undefined
    const targetModel = options?.model ?? this.model
    const replayRoute = responsesRouteKey(this.baseUrl, targetModel)
    const rejectsTemperature = /^(o1|o3|o4|gpt-5)([.\-]|$)/i.test(targetModel)
      || /(^|[\/-])(o1|o3|o4|gpt-5)([.\-]|$)/i.test(targetModel)
    const cachedRejected = getRejectedResponsesParams(this.baseUrl, targetModel)
    const useInstructionsFallback = Boolean(
      cachedRejected?.has(SYSTEM_IN_INPUT_FALLBACK) || droppedParams?.has(SYSTEM_IN_INPUT_FALLBACK),
    )
    const replayReasoning = !(
      cachedRejected?.has(REASONING_IN_INPUT_FALLBACK) || droppedParams?.has(REASONING_IN_INPUT_FALLBACK)
    )
    const dropReasoningSummary = Boolean(
      cachedRejected?.has(REASONING_SUMMARY_FALLBACK) || droppedParams?.has(REASONING_SUMMARY_FALLBACK),
    )
    const dropReasoningOff = Boolean(
      cachedRejected?.has(REASONING_OFF_FALLBACK) || droppedParams?.has(REASONING_OFF_FALLBACK),
    )
    const dropReasoningInclude = Boolean(
      cachedRejected?.has(REASONING_INCLUDE_FALLBACK) || droppedParams?.has(REASONING_INCLUDE_FALLBACK),
    )
    // Placing systemPrompt as input[0] (role: 'system') enables KV prefix caching
    // of the system prompt on Responses gateways that do not cache top-level
    // `instructions`. Gateways requiring `instructions` or rejecting input system
    // messages fall back to top-level `instructions` and cache that per route.
    const systemInInput = Boolean(options?.systemPrompt && !useInstructionsFallback)
    const inputItems = messagesToResponses(
      messages,
      this.supportsVision,
      options?.requestContext,
      systemInInput ? options?.systemPrompt : undefined,
      { replayRoute, replayReasoning },
    )
    const reasoningInInput = inputItems.some(item => (item as { type?: unknown })?.type === 'reasoning')
    const reasoningParam = options?.reasoningEffort
      ? {
          effort: resolveWireReasoningEffort(options.reasoningEffort, this.effortCatalog) ?? options.reasoningEffort,
          ...(dropReasoningSummary ? {} : { summary: 'auto' as const }),
        }
      : options?.thinkingEnabled === false && !dropReasoningOff
        ? { effort: 'none' as const }
        : undefined
    const params: Record<string, unknown> & {
      model: string
      input: ResponseInputItem[]
      stream: boolean
      max_output_tokens?: number
    } = {
      model: targetModel,
      input: inputItems,
      ...(options?.systemPrompt && useInstructionsFallback ? { instructions: options.systemPrompt } : {}),
      stream,
      ...(explicitMaxOutputTokens !== undefined ? { max_output_tokens: explicitMaxOutputTokens } : {}),
      ...(options?.temperature !== undefined && !rejectsTemperature ? { temperature: options.temperature } : {}),
      ...(reasoningParam ? { reasoning: reasoningParam } : {}),
      ...(options?.reasoningEffort && !dropReasoningInclude ? { include: ['reasoning.encrypted_content'] } : {}),
      ...(options?.tools?.length ? { tools: options.tools.map(tool => ({ type: 'function' as const, name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })), tool_choice: 'auto' as const } : {}),
    }
    applyChatExtraParams(params, options?.extraParams)
    if (params.prompt_cache_key === undefined) {
      const cacheKey = deriveResponsesPromptCacheKey(options)
      if (cacheKey) params.prompt_cache_key = cacheKey
    }
    if (dropReasoningSummary && params.reasoning && typeof params.reasoning === 'object' && !Array.isArray(params.reasoning)) {
      const { summary: _omitted, ...rest } = params.reasoning as Record<string, unknown>
      if (Object.keys(rest).length) params.reasoning = rest
      else delete params.reasoning
    }
    if (dropReasoningOff && params.reasoning && typeof params.reasoning === 'object' && !Array.isArray(params.reasoning)
      && (params.reasoning as { effort?: unknown }).effort === 'none') {
      delete params.reasoning
    }
    if (dropReasoningInclude && Array.isArray(params.include)) {
      const filtered = params.include.filter(item => item !== 'reasoning.encrypted_content')
      if (filtered.length) params.include = filtered
      else delete params.include
    }
    if (cachedRejected?.size) {
      for (const name of cachedRejected) {
        if (!name.startsWith('__')) delete params[name]
      }
    }
    if (droppedParams?.size) {
      for (const name of droppedParams) {
        if (!name.startsWith('__')) delete params[name]
      }
    }
    // No previous_response_id: the complete local history is authoritative, so
    // a restarted engine does not depend on a remote response store.
    const requestContext = prepareRequestContext(options, params, params.max_output_tokens)
    if (params.max_output_tokens !== undefined && options?.contextWindow && requestContext.maxTokens !== undefined) {
      params.max_output_tokens = requestContext.maxTokens
    }
    return { params, requestContext, systemInInput, reasoningInInput, replayRoute }
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    let outputTokenLimitOverride: number | undefined
    const droppedParams = new Set<string>()
    let clampedOutputTokens = false
    for (let attempt = 0; attempt < 8; attempt++) {
      const { params, requestContext, systemInInput, reasoningInInput, replayRoute } = this.request(messages, options, false, outputTokenLimitOverride, droppedParams)
      let rawResponse: ResponsesResponse | undefined
      try {
        return await observeRequest(async () => {
          const http = await this.client.responses.create(params as ResponseCreateParamsNonStreaming, { signal: options?.signal }).asResponse()
          const response = parseResponsesJson<ResponsesResponse | null>(await http.text(), 'Responses gateway returned invalid JSON.')
          const failure = 'Responses gateway returned an unsuccessful terminal status.'
          if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error(failure)
          if (response.status === 'failed' || response.error) throw buildResponsesGatewayError(response.error, failure, this.apiKey)
          rawResponse = response
          const result = responseToLLM(response, replayRoute)
          if (result.finishReason === 'error') throw new Error(failure)
          return result
        }, requestContext, this.provider, params.model, result => openAIUsageFromSnapshot(responsesUsage(rawResponse?.usage ?? (result as unknown as { usage?: unknown }).usage)), {
          wire: {
            protocol: 'openai-responses',
            provider: this.provider,
            model: params.model,
            baseUrl: this.baseUrl,
            stream: false,
            wireParams: params,
          },
          getRawUsage: () => rawOpenAIResponsesUsage(rawResponse?.usage as Record<string, unknown> | null | undefined, {
            responseModel: rawResponse?.model,
            providerRequestId: rawResponse?.id,
          }),
        })
      } catch (error) {
        if (options?.signal?.aborted || isAbortError(error, options?.signal)) throw redactResponsesFailure(error, this.apiKey)
        if (!clampedOutputTokens) {
          const limit = parseOutputTokenLimitError(error, params.max_output_tokens)
          if (limit !== undefined) {
            clampedOutputTokens = true
            outputTokenLimitOverride = limit
            continue
          }
        }
        const bad = detectUnsupportedResponsesParam(error, params, systemInInput, reasoningInInput)
        if (bad && !droppedParams.has(bad)) {
          droppedParams.add(bad)
          rememberRejectedResponsesParam(this.baseUrl, params.model, bad)
          continue
        }
        throw redactResponsesFailure(error, this.apiKey)
      }
    }
    throw new Error('Responses gateway returned an unsuccessful terminal status.')
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    let outputTokenLimitOverride: number | undefined
    const droppedParams = new Set<string>()
    let clampedOutputTokens = false
    for (let attempt = 0; attempt < 8; attempt++) {
      const { params, requestContext, systemInInput, reasoningInInput, replayRoute } = this.request(messages, options, true, outputTokenLimitOverride, droppedParams)
      let emitted = false
      try {
        const observed = await observeStreamRequest(async () => {
          const controller = new AbortController()
          const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
          const response = await this.client.responses.create(params as ResponseCreateParamsStreaming, { signal }).asResponse()
          return readResponsesEvents(response, controller, this.apiKey)
        },
          requestContext, this.provider, params.model, event => 'response' in event && event.response ? openAIUsageFromSnapshot(responsesUsage(event.response.usage)) : undefined,
          event => ['response.completed', 'response.incomplete'].includes(event.type), {
            wire: {
              protocol: 'openai-responses',
              provider: this.provider,
              model: params.model,
              baseUrl: this.baseUrl,
              stream: true,
              wireParams: params,
            },
            getRawUsage: (event, previous) => {
              if (!('response' in event) || !event.response) return previous
              return mergeRawUsageObservation(
                previous,
                rawOpenAIResponsesUsage(event.response.usage as Record<string, unknown> | null | undefined, {
                  responseModel: event.response.model,
                  providerRequestId: event.response.id,
                }),
              )
            },
          })
        let terminal: 'stop' | 'tool_calls' | 'length' | undefined
        let usage: OpenAIUsageSnapshot | undefined
        let model = params.model
        let streamedText = false
        let streamedReasoning = false
        let doneEventText = ''
        let partDoneText = ''
        let itemDoneText = ''
        let completedText = ''
        let reasoningDoneText = ''
        let completedReasoning = ''
        const doneReasoningItems: ResponsesReasoningItem[] = []
        let completedReasoningItems: ResponsesReasoningItem[] = []
        for await (const event of observed) {
          if (event.type === 'response.output_text.delta') {
            if (event.delta) {
              streamedText = true
              emitted = true
              yield { content: event.delta, done: false }
            }
            continue
          }
          if (event.type === 'response.output_text.done') {
            if (typeof event.text === 'string' && event.text) doneEventText += event.text
            continue
          }
          if (event.type === 'response.content_part.done') {
            const part = event.part as { type?: unknown; text?: unknown } | undefined
            if (part && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string' && part.text) {
              partDoneText += part.text
            }
            continue
          }
          if (event.type === 'response.output_item.done') {
            const text = extractMessageText(event.item)
            if (text) itemDoneText += text
            const reasoningItem = normalizeReplayReasoningItem(event.item)
            if (reasoningItem) doneReasoningItems.push(reasoningItem)
            continue
          }
          const eventType = (event as { type?: string }).type
          if (eventType === 'response.reasoning_summary_text.delta' || eventType === 'response.reasoning_text.delta') {
            const delta = (event as { delta?: unknown }).delta
            if (typeof delta === 'string' && delta) {
              streamedReasoning = true
              emitted = true
              yield { reasoningContent: delta, done: false }
            }
            continue
          }
          if (eventType === 'response.reasoning_summary_text.done' || eventType === 'response.reasoning_text.done') {
            const text = (event as { text?: unknown }).text
            if (typeof text === 'string' && text) reasoningDoneText += text
            continue
          }
          if (event.type === 'response.output_item.added' && event.item.type === 'function_call') {
            // call_id, not item_id, links the subsequent function_call_output.
            emitted = true
            yield { toolCalls: [{ id: event.item.call_id, name: event.item.name, args: '', index: event.output_index }], done: false }
            continue
          }
          if (event.type === 'response.function_call_arguments.delta') {
            emitted = true
            yield { toolCalls: [{ args: event.delta, index: event.output_index }], done: false }
            continue
          }
          if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            terminal = event.type === 'response.incomplete' ? 'length' : 'stop'
            usage = responsesUsage(event.response.usage, usage)
            model = event.response.model ?? model
            if (event.type === 'response.completed') {
              completedText = extractResponseOutputText(event.response)
              completedReasoning = extractResponseReasoningText(event.response)
              completedReasoningItems = extractResponseReasoningItems(event.response)
            }
            continue
          }
        }
        if (!terminal) throw new Error('Responses stream ended without a terminal response.')
        if (terminal === 'length') {
          if (usage && (usage.promptTokens !== undefined || usage.completionTokens !== undefined || usage.cacheHitTokens !== undefined)) {
            emitted = true
            yield { done: false, ...usage, model }
          }
          throw Object.assign(new Error('Responses output was truncated; no further tool execution is allowed.'), { code: 'INCOMPLETE_STREAM', retryable: true })
        }
        // Some third-party Responses proxies omit text deltas and deliver the final
        // text only in done/completed frames; emit it once without duplicating deltas.
        if (!streamedReasoning) {
          const fallbackReasoning = completedReasoning || reasoningDoneText
          if (fallbackReasoning) {
            emitted = true
            yield { reasoningContent: fallbackReasoning, done: false }
          }
        }
        if (!streamedText) {
          const fallbackText = completedText || itemDoneText || partDoneText || doneEventText
          if (fallbackText) {
            emitted = true
            yield { content: fallbackText, done: false }
          }
        }
        const providerReasoning = buildProviderReasoningReplay(
          replayRoute,
          completedReasoningItems.length ? completedReasoningItems : doneReasoningItems,
        )
        yield { done: true, finishReason: terminal, ...usage, model, ...(providerReasoning ? { providerReasoning } : {}) }
        return
      } catch (error) {
        if (options?.signal?.aborted || isAbortError(error, options?.signal)) throw redactResponsesFailure(error, this.apiKey)
        if (!emitted) {
          if (!clampedOutputTokens) {
            const limit = parseOutputTokenLimitError(error, params.max_output_tokens)
            if (limit !== undefined) {
              clampedOutputTokens = true
              outputTokenLimitOverride = limit
              continue
            }
          }
          const bad = detectUnsupportedResponsesParam(error, params, systemInInput, reasoningInInput)
          if (bad && !droppedParams.has(bad)) {
            droppedParams.add(bad)
            rememberRejectedResponsesParam(this.baseUrl, params.model, bad)
            continue
          }
        }
        throw redactResponsesFailure(error, this.apiKey)
      }
    }
  }

  countTokens(text: string): number { return estimateTokens(text) }
}
