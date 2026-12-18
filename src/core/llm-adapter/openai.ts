import { createHash } from 'node:crypto'
import { applyThinkingPreference, isThinkingDisabled, isProtectedThinkingParameter } from './thinking.js'
import { requestContextMessages } from './request-context.js'
import { ThinkingTagNormalizer, splitThinkingTagPrefix } from './thinking-tags.js'
import { observeRequest, observeStreamRequest, openAIUsage, openAIUsageSnapshot, openAIUsageFromSnapshot, parseOutputTokenLimitError, prepareRequestContext,
  type OpenAIUsageSnapshot } from './request-attempt.js'
import { mergeRawUsageObservation, rawOpenAIChatUsage } from './cache-diagnostics.js'
import { throwIfAborted } from '../utils/abort.js'
import OpenAI from 'openai'
import type { Headers as SdkHeaders } from 'openai/core'
import { inspectionBody, inspectionPayload } from './data-inspection.js'
import { preserveProviderStreamErrors } from './anthropic-stream-error.js'
import { mergeThoughtSignature, readMessageThoughtSignature, readThoughtSignature, SKIP_THOUGHT_SIGNATURE, thoughtSignatureRoute, toolThoughtSignature } from './thought-signature.js'
import { applyChatExtraParams } from '../model-capabilities/overrides.js'

// OpenAI SDK 4 discards a top-level JSON error code unless it is nested under `error`.
class GatewayOpenAI extends OpenAI {
  protected override makeStatusError(status: number | undefined, payload: object | undefined, message: string | undefined, headers: SdkHeaders | undefined) {
    const id = headers?.['x-request-id'] ?? headers?.['request-id']
    const refusal = inspectionPayload(payload, id) ?? inspectionBody(message, id)
    if (refusal) throw refusal
    return super.makeStatusError(status, payload, message, headers)
  }
}
import http from 'node:http'
import https from 'node:https'
import type { LLMAdapter, LLMResponse, LLMAdapterOptions, EmbedOptions, LLMStreamChunk, RequestAttemptUsage } from './types.js'

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 100 })
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 100 })

// A custom fetch function that injects keep-alive agents
const keepAliveFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
  const parsedUrl = new URL(url.toString())
  const agent = parsedUrl.protocol === 'http:' ? httpAgent : httpsAgent
  const response = await globalThis.fetch(url, { ...init, dispatcher: undefined, ...{ agent } } as any)
  return preserveProviderStreamErrors(response, 'openai', init?.signal)
}
import type { Message, Tool } from '../agent-context/index.js'
import { estimateTokens } from '../utils/tokens.js'
import { repairJson } from '../utils/json.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageDimensionsDescription, imageToolPayload, imageVersionDescription } from '../utils/multimodal-context.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
import { normalizeWriteFileArgs } from '../../shared/write-file-args.js'

/**
 * Normalize a base URL for use with the OpenAI SDK.
 * The OpenAI SDK appends `/chat/completions` to the baseURL, so the URL
 * should end with `/v1` (or a versioned path) for the official API. This
 * function:
 *   1. Strips trailing slashes
 *   2. Strips known SDK-appended suffixes like `/chat/completions`,
 *      `/embeddings`, `/completions`, `/models` etc. so users can paste
 *      a full endpoint URL and it still works.
 *
 * ⚠️ 不再强制追加 `/v1`：很多第三方代理/中转站（one-api、new-api、各类
 * OpenAI-compatible 网关）提供的 baseUrl 本身就是完整可用的路由（可能没有
 * `/v1` 段，甚至不是标准路径）。SDK 会直接在其后拼接 `/chat/completions`，
 * 因此用户填什么地址就用什么地址，避免强制补 `/v1` 导致 404 无法接入。
 *
 * Examples:
 *   https://api.example.com/v1                     → https://api.example.com/v1  (unchanged)
 *   https://api.example.com/v1/                    → https://api.example.com/v1  (trailing slash removed)
 *   https://api.example.com/v1/chat/completions    → https://api.example.com/v1  (suffix stripped)
 *   https://api.example.com/api/v1                 → https://api.example.com/api/v1 (unchanged)
 *   https://api.example.com/v1/embeddings          → https://api.example.com/v1  (suffix stripped)
 *   https://api.example.com                        → https://api.example.com  (left as-is, no forced /v1)
 *   https://proxy.example.com/proxy               → https://proxy.example.com/proxy (left as-is)
 */
function normalizeBaseURL(url: string | undefined): string | undefined {
  if (!url) return url
  // Remove trailing slash
  let trimmed = url.replace(/\/+$/, '')
  // Strip known OpenAI SDK endpoint suffixes that users may accidentally include.
  // Order matters: check longest patterns first.
  const sdkSuffixes = [
    '/chat/completions',
    '/completions',
    '/embeddings',
    '/models',
    '/images/generations',
    '/audio/transcriptions',
    '/audio/translations',
  ]
  for (const suffix of sdkSuffixes) {
    if (trimmed.endsWith(suffix)) {
      trimmed = trimmed.slice(0, -suffix.length)
      break
    }
  }
  // Remove any trailing slash left after stripping
  return trimmed.replace(/\/+$/, '')
}

/**
 * Convert Message[] to OpenAI format with orphan-filtering:
 * - Collect all valid tool_call IDs emitted by assistant messages
 * - Drop any tool-result messages whose tool_call_id has no matching assistant tool_call
 * This prevents "unexpected tool_use_id" errors from Claude-via-OpenAI-proxy adapters.
 */
/**
 * thinking-mode 占位文本：部分网关（如网易 AIGW deepseek-v4-pro）要求带 tool_calls
 * 的 assistant 消息在回传时必须包含【非空】reasoning_content，否则返回
 * 400 "The reasoning_content in the thinking mode must be passed back to the API."
 * 历史消息缺失 / 空值时用此占位补齐，保证多轮工具调用不被网关拒绝。
 */
const THINKING_PLACEHOLDER = '(reasoning omitted)'

/**
 * @description 计算 assistant 消息回传时应使用的 reasoning_content。
 *   仅在 thinking mode（ensureReasoning=true）下兜底为非空占位。
 * @param raw 原始 reasoningContent（可能为 undefined / 空串）
 * @param ensureReasoning 是否强制保证非空（thinking mode 开启时为 true）
 * @returns 需要回传的字段对象（不需要回传时为空对象）
 */
function buildReasoningField(
  raw: unknown,
  ensureReasoning: boolean,
): { reasoning_content?: string } {
  const text = typeof raw === 'string' ? raw : raw != null ? String(raw) : ''
  if (text.trim()) return { reasoning_content: text }
  if (ensureReasoning) return { reasoning_content: THINKING_PLACEHOLDER }
  return {}
}

/**
 * @description 判断当前请求是否启用了 thinking mode。
 *   依据 thinkingConfig 或 responseThinkingField 是否存在。
 */
function isThinkingMode(options?: LLMAdapterOptions): boolean {
  return !isThinkingDisabled(options) && !!(options?.thinkingConfig || options?.responseThinkingField)
}

/**
 * @description 判断指定模型是否【不支持】自定义 temperature 参数。
 *   OpenAI 推理系（o1 / o3 / o4 / gpt-5 及其变体）只接受默认 temperature，
 *   显式传入会返回 400 "Unsupported parameter: 'temperature' is not supported with this model."
 *   命中时调用方应从请求体中省略 temperature。
 * @param model 实际请求的模型 ID
 */
function modelRejectsTemperature(model?: string): boolean {
  if (!model) return false
  return /^(o1|o3|o4|gpt-5)([.\-]|$)/i.test(model) || /(^|[\/-])(o1|o3|o4|gpt-5)([.\-]|$)/i.test(model)
}

/**
 * @description 判断指定模型是否使用 max_completion_tokens 取代 max_tokens。
 *   与 modelRejectsTemperature 同源（OpenAI 推理系），二者约束一致。
 * @param model 实际请求的模型 ID
 */
function modelUsesMaxCompletionTokens(model?: string): boolean {
  return modelRejectsTemperature(model) || modelRequiresPositiveMaxCompletionTokens(model)
}

/**
 * DeepSeek V4 网关即使调用方不设输出上限，也要求请求体带一个合法的
 * max_completion_tokens。这个值是网关协议的最大值，不是引擎给 Code
 * 模式施加的任务上限；Code 模式仍然通过 unboundedOutput 保持无固定预算。
 */
const DEEPSEEK_V4_MAX_COMPLETION_TOKENS = 393_216

function modelRequiresPositiveMaxCompletionTokens(model?: string): boolean {
  return /(?:^|[\/-])deepseek-v4(?:\.\d+)?-(?:flash|pro)(?:$|[\/-])/i.test(model ?? '')
}

function normalizeTokenLimit(value: number | undefined, fallback?: number): number | undefined {
  if (value == null || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

/**
 * @description 按模型能力组装通用采样参数（temperature / max_tokens）。
 *   推理系模型省略 temperature，并将 max_tokens 改写为 max_completion_tokens。
 * @param model 实际请求的模型 ID
 * @param temperature 调用方期望的 temperature（可能为 undefined）
 * @param maxTokens 调用方期望的 max_tokens（可能为 undefined）
 */
function buildSamplingParams(
  model: string | undefined,
  temperature: number | undefined,
  maxTokens: number | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!modelRejectsTemperature(model) && temperature != null) {
    out.temperature = temperature
  }
  const normalizedMaxTokens = normalizeTokenLimit(maxTokens)
  if (normalizedMaxTokens != null) {
    if (modelUsesMaxCompletionTokens(model)) out.max_completion_tokens = normalizedMaxTokens
    else out.max_tokens = normalizedMaxTokens
  } else if (modelRequiresPositiveMaxCompletionTokens(model)) {
    // The gateway requires a positive field. Do not derive it from the
    // caller's estimated remaining context: estimates include serialization
    // overhead and can turn a normal request into values such as 400, which
    // becomes an accidental completion cap. Context admission/compaction is
    // handled by the agent loop; this is only the provider wire limit.
    out.max_completion_tokens = DEEPSEEK_V4_MAX_COMPLETION_TOKENS
  }
  return out
}

const MAX_REJECTED_PARAM_ROUTES = 256
const rejectedParamsByRoute = new Map<string, Set<string>>()

function routeCacheKey(baseURL: string | undefined, model: string): string {
  return `${normalizeBaseURL(baseURL) ?? ''}|${model}`
}

function getRejectedParams(baseURL: string | undefined, model: string): ReadonlySet<string> | undefined {
  return rejectedParamsByRoute.get(routeCacheKey(baseURL, model))
}

function rememberRejectedParam(baseURL: string | undefined, model: string, param: string): void {
  const key = routeCacheKey(baseURL, model)
  let set = rejectedParamsByRoute.get(key)
  if (!set) {
    if (rejectedParamsByRoute.size >= MAX_REJECTED_PARAM_ROUTES) {
      const oldest = rejectedParamsByRoute.keys().next().value
      if (oldest !== undefined) rejectedParamsByRoute.delete(oldest)
    }
    set = new Set<string>()
    rejectedParamsByRoute.set(key, set)
  }
  set.add(param)
}

function derivePromptCacheKey(options: LLMAdapterOptions | undefined): string | undefined {
  const tc = options?.telemetryContext
  if (!tc) return undefined
  const anchor = tc.sessionId ?? tc.rootRunId
  if (!anchor) return undefined
  const bucket = tc.actor === 'subagent' && tc.subagentRunId
    ? `subagent|${tc.subagentRunId}|${anchor}`
    : `${tc.actor ?? 'default'}|${anchor}`
  return `aether-${createHash('sha256').update(bucket).digest('hex').slice(0, 32)}`
}

function stripCachedRejectedParams(
  params: Record<string, unknown>,
  baseURL: string | undefined,
  options?: LLMAdapterOptions,
): void {
  const rejected = getRejectedParams(baseURL, String(params.model ?? ''))
  if (!rejected?.size) return
  for (const name of rejected) {
    if (name === 'model' || name === 'messages' || isProtectedThinkingParameter(name, options)) continue
    delete params[name]
  }
}

/**
 * @description 从供应商 400/422 错误信息中识别「不支持的参数名」，用于自动剔除后重试。
 *   兼容多种网关措辞：
 *     - "Unsupported parameter: 'temperature' is not supported with this model."
 *     - "'top_p' is not supported with this model"
 *     - "Unknown parameter: 'frequency_penalty'."
 *     - "Extra inputs are not permitted ... prompt_cache_key"
 *   仅当能定位到 params 中真实存在的字段时才返回，避免误删。
 * @param message 供应商返回的错误文本
 * @param params 当前请求参数（用于校验字段确实存在）
 * @returns 可剔除的参数名；无法识别时返回 null
 */
function detectUnsupportedParam(message: string, params: Record<string, unknown>): string | null {
  if (!message) return null
  if (typeof params.reasoning_effort === 'string' && params.reasoning_effort.trim()) {
    const isUnknownParamError = /\b(?:unknown|unrecognized)\s+(?:parameter|field|request argument)\b/i.test(message)
    const isEffortValueError =
      /\b(?:unsupported|invalid)\s+value\b|must be one of|supported values|valid values|expected one of|not a valid\b/i.test(message)
      || (message.toLowerCase().includes(params.reasoning_effort.toLowerCase()) && /\b(?:reasoning_effort|effort|reasoning)\b/i.test(message))
    if (!isUnknownParamError && isEffortValueError && /\b(?:reasoning_effort|effort|reasoning)\b/i.test(message)) {
      return null
    }
  }
  const resolveParamKey = (candidate: string | undefined): string | null => {
    if (!candidate) return null
    if (Object.prototype.hasOwnProperty.call(params, candidate)) return candidate
    const root = candidate.split('.')[0]
    if (root && Object.prototype.hasOwnProperty.call(params, root)) return root
    return null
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
    const resolved = resolveParamKey(m?.[1])
    if (resolved) return resolved
  }
  if (/stream_options|include_usage/i.test(message) && Object.prototype.hasOwnProperty.call(params, 'stream_options')) {
    return 'stream_options'
  }
  if (/prompt_cache_key/i.test(message) && Object.prototype.hasOwnProperty.call(params, 'prompt_cache_key')) {
    return 'prompt_cache_key'
  }
  if (/prompt_cache_retention/i.test(message) && Object.prototype.hasOwnProperty.call(params, 'prompt_cache_retention')) {
    return 'prompt_cache_retention'
  }
  return null
}

/**
 * @description 包裹 chat.completions.create 调用，遇到「不支持的参数」类 400 时
 *   自动剔除该参数并重试，直至无可剔除参数或成功。不依赖模型名硬编码，
 *   覆盖各网关对 temperature / top_p / penalty 等参数的差异化限制。
 *   注意：reasoning_content 缺失类 400（"must be passed back"）无法靠删参解决，
 *   detectUnsupportedParam 不会命中，会原样抛出由上层处理。
 * @param client OpenAI SDK 实例
 * @param params 请求参数（会按需克隆删字段）
 * @param requestOptions create 的第二参（signal 等）
 */
function clampOpenAIOutputTokenParams(
  current: Record<string, unknown>,
  error: unknown,
): { next: Record<string, unknown>; limit: number } | undefined {
  const sent = typeof current.max_completion_tokens === 'number'
    ? current.max_completion_tokens
    : typeof current.max_tokens === 'number'
      ? current.max_tokens
      : undefined
  const limit = parseOutputTokenLimitError(error, sent)
  if (limit === undefined) return undefined
  const next = { ...current }
  if ('max_completion_tokens' in next) next.max_completion_tokens = limit
  if ('max_tokens' in next) next.max_tokens = limit
  if (!('max_completion_tokens' in next) && !('max_tokens' in next)) {
    const field = modelUsesMaxCompletionTokens(String(next.model ?? '')) ? 'max_completion_tokens' : 'max_tokens'
    next[field] = limit
  }
  return { next, limit }
}

function openAIChatCompleteDiagnostics<T>(client: OpenAI, current: Record<string, unknown>, provider: string) {
  return {
    wire: {
      protocol: 'openai-chat' as const,
      provider,
      model: String(current.model),
      baseUrl: (client as { baseURL?: string }).baseURL,
      stream: false,
      wireParams: current,
    },
    getRawUsage: (value: T) => {
      const response = value as { usage?: Record<string, unknown> | null; model?: string; id?: string }
      return rawOpenAIChatUsage(response?.usage, {
        responseModel: response?.model,
        providerRequestId: response?.id,
      })
    },
  }
}

function openAIChatStreamDiagnostics(client: OpenAI, current: Record<string, unknown>, provider: string) {
  return {
    wire: {
      protocol: 'openai-chat' as const,
      provider,
      model: String(current.model),
      baseUrl: (client as { baseURL?: string }).baseURL,
      stream: true,
      wireParams: current,
    },
    getRawUsage: (chunk: OpenAI.Chat.ChatCompletionChunk, previous: ReturnType<typeof rawOpenAIChatUsage> | undefined) =>
      mergeRawUsageObservation(
        previous,
        rawOpenAIChatUsage(chunk.usage as Record<string, unknown> | null | undefined, {
          responseModel: chunk.model,
          providerRequestId: chunk.id,
        }),
      ),
  }
}

async function createWithParamFallback<T>(
  client: OpenAI,
  params: Record<string, unknown>,
  requestOptions: { signal?: AbortSignal },
  options?: LLMAdapterOptions,
  provider = 'openai',
): Promise<T> {
  let current = { ...params }
  let currentOptions = options
  const dropped = new Set<string>()
  let clampedOutputTokens = false
  // 最多重试参数个数次，防御性上限避免死循环
  for (let attempt = 0; attempt < 8; attempt++) {
    throwIfAborted(requestOptions.signal)
    try {
      return await observeRequest(
        () => client.chat.completions.create(current as any, requestOptions) as unknown as Promise<T>,
        currentOptions,
        provider,
        String(current.model),
        value => openAIUsage((value as { usage?: unknown }).usage),
        openAIChatCompleteDiagnostics<T>(client, current, provider),
      )
    } catch (error: any) {
      throwIfAborted(requestOptions.signal)
      if (!clampedOutputTokens) {
        const clamped = clampOpenAIOutputTokenParams(current, error)
        if (clamped) {
          clampedOutputTokens = true
          current = clamped.next
          currentOptions = currentOptions ? { ...currentOptions, maxTokens: clamped.limit } : currentOptions
          continue
        }
      }
      const status = error?.status ?? error?.response?.status
      if (status !== 400 && status !== 422) throw error
      const msg: string =
        error?.error?.message ?? error?.response?.data?.error?.message ?? error?.message ?? ''
      const bad = detectUnsupportedParam(msg, current)
      if (!bad || dropped.has(bad) || isProtectedThinkingParameter(bad, options)) throw error
      dropped.add(bad)
      rememberRejectedParam((client as { baseURL?: string }).baseURL, String(current.model), bad)
      const next = { ...current }
      delete next[bad]
      current = next
    }
  }
  // 兜底：再尝试一次（理论不可达）
  return await observeRequest(
    () => client.chat.completions.create(current as any, requestOptions) as unknown as Promise<T>,
    currentOptions,
    provider,
    String(current.model),
    value => openAIUsage((value as { usage?: unknown }).usage),
    openAIChatCompleteDiagnostics<T>(client, current, provider),
  )
}

function streamUsageObserver(): (chunk: OpenAI.Chat.ChatCompletionChunk) => RequestAttemptUsage | undefined {
  let snapshot: OpenAIUsageSnapshot | undefined
  return chunk => {
    // Keep sparse wire counters separately from ledger defaults so later
    // fragments can complete an initially unknown total without fake zeros.
    snapshot = openAIUsageSnapshot(chunk.usage, snapshot)
    return openAIUsageFromSnapshot(snapshot)
  }
}

/** Retry unsupported request parameters only before the SSE connection opens. */
async function streamWithParamFallback(
  client: OpenAI,
  params: Record<string, unknown>,
  requestOptions: { signal?: AbortSignal },
  options?: LLMAdapterOptions,
  provider = 'openai',
): Promise<AsyncIterable<OpenAI.Chat.ChatCompletionChunk>> {
  let current = { ...params }
  let currentOptions = options
  const dropped = new Set<string>()
  let clampedOutputTokens = false
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await observeStreamRequest(
        () => client.chat.completions.create(
          current as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming, requestOptions,
        ),
        currentOptions,
        provider,
        String(current.model),
        streamUsageObserver(),
        chunk => chunk.choices?.some(choice => Boolean(choice.finish_reason)) ?? false,
        openAIChatStreamDiagnostics(client, current, provider),
      )
    } catch (error: any) {
      throwIfAborted(requestOptions.signal)
      if (!clampedOutputTokens) {
        const clamped = clampOpenAIOutputTokenParams(current, error)
        if (clamped) {
          clampedOutputTokens = true
          current = clamped.next
          currentOptions = currentOptions ? { ...currentOptions, maxTokens: clamped.limit } : currentOptions
          continue
        }
      }
      const status = error?.status ?? error?.response?.status
      if (status !== 400 && status !== 422) throw error
      const msg: string =
        error?.error?.message ?? error?.response?.data?.error?.message ?? error?.message ?? ''
      const bad = detectUnsupportedParam(msg, current)
      if (!bad || dropped.has(bad) || isProtectedThinkingParameter(bad, options)) throw error
      dropped.add(bad)
      rememberRejectedParam((client as { baseURL?: string }).baseURL, String(current.model), bad)
      const next = { ...current }
      delete next[bad]
      current = next
    }
  }
  return await observeStreamRequest(
    () => client.chat.completions.create(
      current as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming, requestOptions,
    ),
    currentOptions,
    provider,
    String(current.model),
    streamUsageObserver(),
    chunk => chunk.choices?.some(choice => Boolean(choice.finish_reason)) ?? false,
    openAIChatStreamDiagnostics(client, current, provider),
  )
}

function messagesToOpenAI(
  messages: Message[],
  supportsVision: boolean = true,
  ensureReasoning: boolean = false,
  preserveThoughtSignatures = false,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  messages = messages.map(message => ({ ...message, content: modelMessageContent(message) }))
  // First pass: collect all valid tool_call IDs (with non-empty id & name)
  // AND collect all tool result IDs from tool messages
  const validToolCallIds = new Set<string>()
  const validToolResultIds = new Set<string>()

  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCall) {
      const id = msg.toolCall.id || ''
      const name = msg.toolCall.name || ''
      if (id && name) {
        validToolCallIds.add(id)
      }
    }
    if (msg.role === 'tool' && msg.toolCallId) {
      validToolResultIds.add(msg.toolCallId)
    }
  }

  // Second pass: convert, dropping orphaned tool results AND orphaned tool calls
  const result: OpenAI.Chat.ChatCompletionMessageParam[] = []
  // 将消息内容转换为纯文本（不支持多模态的模型）
  function contentToString(content: any): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      const texts: string[] = []
      for (const part of content) {
        // null guard：第三方 API 返回的历史消息 content 数组可能含 null/undefined 元素
        if (part == null) continue
        if (part.type === 'text') texts.push(part.text ?? '')
        else if (part.type === 'image_url') texts.push('[Image]')
        // workspace_image/workspace_file 已在消息入口处自动处理，此处仅作为历史消息兼容
      }
      return texts.filter(Boolean).join('\n')
    }
    return String(content ?? '')
  }

  // 将消息内容转换为 OpenAI 多模态数组（支持 image_url）
  function contentToMultimodal(content: any, supportsVision: boolean = true): string | OpenAI.Chat.ChatCompletionContentPart[] {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return String(content ?? '')
    const parts: OpenAI.Chat.ChatCompletionContentPart[] = []

    for (const part of content) {
      // null guard：第三方 API 返回的历史消息 content 数组可能含 null/undefined 元素
      if (part == null) continue
      if (part.type === 'text') {
        parts.push({ type: 'text', text: part.text ?? '' })
      } else if (part.type === 'image_url') {
        // 只有支持视觉的模型才保留 image_url，否则转换为文本描述
        if (supportsVision) {
          parts.push({ type: 'image_url', image_url: { url: part.image_url?.url ?? '' } })
        } else {
          parts.push({ type: 'text', text: '[Image]' })
        }
      }
      // workspace_image/workspace_file 已在消息入口处自动处理
      // 'file' type (legacy with full content): skip，避免 base64/大文本污染上下文
    }

    if (parts.length === 0) return ''
    return parts.length === 1 && parts[0].type === 'text'
      ? (parts[0] as OpenAI.Chat.ChatCompletionContentPartText).text
      : parts
  }
  
  const signedCallIds = new Set<string>()
  for (const msg of messages) {
    if (preserveThoughtSignatures && msg.role === 'assistant' && msg.toolCall && toolThoughtSignature(msg)) signedCallIds.add(msg.toolCall.id)
  }
  const pendingSignedCalls: Message[] = []
  // The gateway signs once per turn, so a signature identifies the assistant message
  // it belongs to. A call carrying a different signature is a later iteration: appending
  // it to the buffered message would grow an already-sent prefix and void its cache.
  const pendingSignature = (): string | undefined => {
    const first = pendingSignedCalls.find(msg => msg.role === 'assistant' && msg.toolCall)
    return first ? toolThoughtSignature(first) : undefined
  }
  const emitToolResult = (msg: Message): void => {
    const previous = result.length
    convertMessage({ ...msg, role: 'tool' })
    pendingSignedCalls.push(...result.splice(previous).map((item): Message => ({ role: 'tool', content: (item as {content?: string}).content ?? '', toolCallId: (item as {tool_call_id?: string}).tool_call_id })))
  }
  const flushSignedCalls = (): void => {
    const first = pendingSignedCalls[0]
    if (!first?.toolCall || !preserveThoughtSignatures) return
    const calls = pendingSignedCalls.filter(msg => msg.role === 'assistant' && msg.toolCall)
    const results = pendingSignedCalls.filter(msg => msg.role === 'tool')
    result.push({
      role: 'assistant',
      content: contentToString(first.content ?? null),
      ...buildReasoningField(first.reasoningContent, ensureReasoning),
      tool_calls: calls.map(msg => ({
        id: msg.toolCall!.id,
        type: 'function',
        function: { name: msg.toolCall!.name, arguments: JSON.stringify(msg.toolCall!.args) },
        extra_content: { google: { thought_signature: toolThoughtSignature(msg) ?? SKIP_THOUGHT_SIGNATURE } },
      })),
    } as OpenAI.Chat.ChatCompletionMessageParam)
    for (const msg of results) {
      if (msg.role === 'tool') result.push({ role: 'tool', tool_call_id: msg.toolCallId!, content: contentToString(msg.content) })
      else result.push({ role: 'user', content: (msg as Message).content } as OpenAI.Chat.ChatCompletionMessageParam)
    }
    pendingSignedCalls.length = 0
  }
  const convertMessage = (msg: Message): void => {
    if (msg.role === 'tool') {
      const tcId = msg.toolCallId ?? ''
      // Drop orphaned tool results (no matching assistant tool_call)
      if (tcId && !validToolCallIds.has(tcId)) {
        return
      }

      const rawToolContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)

      // Only attempt to parse JSON if it actually looks like JSON (starts with { or [)
      // This prevents thousands of fake warnings for normal plain text tool outputs like "Directory is empty"
      const trimmedRaw = rawToolContent.trim()
      let imageInjected = false

      if (trimmedRaw.startsWith('{') || trimmedRaw.startsWith('[')) {
        try {
          const parsed = JSON.parse(rawToolContent)
          if (imageToolPayload(rawToolContent)) {
            const browserText = browserSnapshotImageText(parsed)
            // 先正常返回 tool result（不含 base64，太大）
            result.push({
              role: 'tool',
              tool_call_id: tcId,
              content: `Image "${parsed.filename ?? 'image'}" (${parsed.mimeType ?? ''}, ${parsed.size ?? 0} bytes) loaded.${imageDimensionsDescription(parsed)}${imageVersionDescription(parsed.fileVersion)}${browserText ? '\n' + browserText : ''}${supportsVision ? '' : '\nImage pixels were not sent: vision is disabled for the selected model.'}`,
            })
            // 再注入 user 消息让 AI 真正看到图片（视觉理解）
            // 明确标注文件名，避免多图场景下 LLM 混淆
            // 只有支持视觉的模型才注入 image_url，否则用纯文本描述
            if (supportsVision) {
              const injectedMsg = {
                role: 'user' as const,
                content: [
                  { type: 'text', text: `Here is the image file "${parsed.filename ?? 'image'}" you just read:${typeof parsed.description === 'string' ? '\n' + parsed.description.slice(0, 1024) : ''}` },
                  { type: 'image_url', image_url: { url: parsed.dataUrl } },
                ] as OpenAI.Chat.ChatCompletionContentPart[],
              }
              result.push(injectedMsg)
            }
            imageInjected = true
          } else if (parsed?.dataUrlStripped) {
            // dataUrl was stripped before saving to history (too large); just emit a summary
            const payloadOmitted = parsed.hasDataUrl === false
            result.push({
              role: 'tool',
              tool_call_id: tcId,
              content: payloadOmitted
                ? `Image "${parsed.filename ?? 'image'}" (${parsed.mimeType ?? ''}, ${parsed.size ?? 0} bytes) was read, but its image payload was omitted from context. Use OCR or a smaller image if pixel-level inspection is needed.`
                : `Image "${parsed.filename ?? 'image'}" (${parsed.mimeType ?? ''}, ${parsed.size ?? 0} bytes) has no retained image payload. Prior delivery is unverified; read it again for pixel-level inspection.`,
            })
            imageInjected = true
          } else if (typeof parsed?.dataUrl === 'string') {
            result.push({ role: 'tool', tool_call_id: tcId, content: 'Image pixels were not sent: the native image payload is invalid or exceeds the byte limit.' })
            imageInjected = true

          }
        } catch {
          // Ordinary files can contain dataUrl examples. Malformed JSON or a
          // display prefix is text, never evidence that a picture was viewed.
        }
      }

      if (!imageInjected) {
        result.push({
          role: 'tool',
          tool_call_id: tcId,
          content: contentToString(msg.content),
        })
      }
      return
    }
    if (preserveThoughtSignatures && (signedCallIds.has(msg.toolCall?.id ?? '')
      || (pendingSignedCalls.length > 0 && msg.role === 'assistant' && msg.toolCall))) {
      if (msg.role === 'assistant' && msg.toolCall && validToolResultIds.has(msg.toolCall.id)) {
        const current = pendingSignature()
        const incoming = toolThoughtSignature(msg)
        // An unsigned sibling belongs to the batch already buffered; only two
        // differing signatures prove the call came from a later iteration.
        if (!current || !incoming || current === incoming) {
          pendingSignedCalls.push(msg)
          return
        }
        flushSignedCalls()
        pendingSignedCalls.push(msg)
        return
      }
      flushSignedCalls()
    } else flushSignedCalls()
    if (msg.role === 'assistant' && msg.toolCall) {
      const id = msg.toolCall.id || ''
      const name = msg.toolCall.name || ''
      
      // If the tool call is broken OR it has no matching tool result,
      // emit it as plain assistant text to avoid OpenAI 400 error.
      if (!id || !name || !validToolResultIds.has(id)) {
        let fallbackContent = contentToString(msg.content || '')
        // Optionally append the tool call intent to content so context isn't fully lost
        if (name && !fallbackContent.includes(name)) {
           const argsStr = JSON.stringify(msg.toolCall.args || {})
           fallbackContent += `\n[Intended to call tool: ${name} with args: ${argsStr}, but was interrupted]`
        }
        result.push({
          role: 'assistant',
          content: fallbackContent || '(no content)',
          ...((msg as any).reasoningContent != null ? { reasoning_content: (msg as any).reasoningContent } : {})
        })
        return
      }
      result.push({
        role: 'assistant',
        content: contentToString(msg.content ?? null),
        ...buildReasoningField((msg as any).reasoningContent, ensureReasoning),
        tool_calls: [{
          id,
          type: 'function',
          function: {
            name,
            arguments: JSON.stringify(msg.toolCall.args),
          },
          ...(preserveThoughtSignatures ? { extra_content: { google: {
            thought_signature: toolThoughtSignature(msg) ?? SKIP_THOUGHT_SIGNATURE,
          } } } : {}),
        }],
      })
      return
    }
    if (preserveThoughtSignatures && (signedCallIds.has(msg.toolCall?.id ?? '')
      || (pendingSignedCalls.length > 0 && msg.role === 'assistant' && msg.toolCall))) {
      if (msg.role === 'assistant' && msg.toolCall && validToolResultIds.has(msg.toolCall.id)) {
        const current = pendingSignature()
        const incoming = toolThoughtSignature(msg)
        // An unsigned sibling belongs to the batch already buffered; only two
        // differing signatures prove the call came from a later iteration.
        if (!current || !incoming || current === incoming) {
          pendingSignedCalls.push(msg)
          return
        }
        flushSignedCalls()
        pendingSignedCalls.push(msg)
        return
      }
      flushSignedCalls()
    } else flushSignedCalls()

    // user/assistant/system 消息：支持多模态数组（image_url / workspace_image）
    const finalContent = contentToMultimodal(msg.content, supportsVision)
    if (msg.role === 'assistant') {
      result.push({
        role: 'assistant' as const,
        content: finalContent as any,
        ...((msg as any).reasoningContent != null ? { reasoning_content: (msg as any).reasoningContent } : {})
      })
    } else if (msg.role === 'user') {
      result.push({
        role: 'user' as const,
        content: finalContent as string | OpenAI.Chat.ChatCompletionContentPart[],
      })
    } else {
      result.push({
        role: 'system' as const,
        content: finalContent as string,
      })
    }
  }
  for (const msg of messages) {
    if (preserveThoughtSignatures && msg.role === 'tool' && pendingSignedCalls.length) {
      emitToolResult(msg)
      continue
    }
    convertMessage(msg)
  }
  flushSignedCalls()
  return result
}

function isEmptyOpenAIContent(content: unknown): boolean {
  if (content == null) return true
  if (typeof content === 'string') return content.trim().length === 0
  if (Array.isArray(content)) return content.length === 0
  return false
}

/**
 * Vertex AI (Gemini) requires every message to contain at least one non-empty `parts` entry.
 * Drop empty assistant/system messages that carry no `tool_calls`, and fill empty user/tool
 * messages with a minimal placeholder so an interrupted turn can never poison subsequent requests.
 */
export function sanitizeGeminiMessages(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const sanitized: OpenAI.Chat.ChatCompletionMessageParam[] = []
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      const hasToolCalls = Array.isArray((msg as any).tool_calls) && (msg as any).tool_calls.length > 0
      if (!hasToolCalls && isEmptyOpenAIContent(msg.content)) continue
      sanitized.push(msg)
    } else if (msg.role === 'system') {
      if (isEmptyOpenAIContent(msg.content)) continue
      sanitized.push(msg)
    } else if (msg.role === 'user') {
      if (isEmptyOpenAIContent(msg.content)) {
        sanitized.push({ ...msg, content: '(empty)' })
      } else {
        sanitized.push(msg)
      }
    } else if (msg.role === 'tool') {
      if (isEmptyOpenAIContent(msg.content)) {
        sanitized.push({ ...msg, content: '(empty)' })
      } else {
        sanitized.push(msg)
      }
    } else {
      sanitized.push(msg)
    }
  }
  return sanitized
}

function isGeminiModel(model: string): boolean {
  return /gemini/i.test(model)
}

/**
 * Vertex AI (Gemini) rejects functionDeclaration schemas that combine
 * `anyOf` / `oneOf` / `not` alongside `type` or `properties` on the same node.
 * Strip those sibling combinators while preserving all property definitions
 * and descriptions; leave standalone union schemas (e.g. `{ anyOf: [...] }`) intact.
 */
export function sanitizeGeminiToolSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiToolSchema)

  const record = schema as Record<string, unknown>
  const hasStructuredFields = 'type' in record || 'properties' in record
  const next: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(record)) {
    if (hasStructuredFields && (key === 'anyOf' || key === 'oneOf' || key === 'not')) {
      continue
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {}
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeGeminiToolSchema(propSchema)
      }
      next[key] = props
    } else if (key === 'items' || key === 'additionalProperties') {
      next[key] = typeof value === 'object' && value !== null ? sanitizeGeminiToolSchema(value) : value
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      next[key] = value.map(sanitizeGeminiToolSchema)
    } else {
      next[key] = value
    }
  }
  return next
}

function toolToOpenAI(tool: Tool, geminiCompatible = false): OpenAI.Chat.ChatCompletionTool {
  const parameters = geminiCompatible
    ? (sanitizeGeminiToolSchema(tool.parameters) as Record<string, unknown>)
    : (tool.parameters as Record<string, unknown>)
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters,
    },
  }
}

// ─── Qwen/vLLM fallback: parse <tool_call> XML from text content ─────────────
// Some OpenAI-compatible endpoints (Qwen, vLLM) emit tool calls as text blocks
// instead of structured tool_calls JSON. This parser handles that case.
interface ParsedToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

function normalizeParsedToolArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== 'write_file') return args
  const normalized = normalizeWriteFileArgs(args)
  return normalized.ok ? { path: normalized.args.path,
    ...(normalized.args.copyFrom ? { copyFrom: normalized.args.copyFrom } : { data: normalized.args.data }),
    ...(normalized.args.expectedHash === undefined ? {} : { expectedHash: normalized.args.expectedHash }),
    ...(normalized.args.createOnly === undefined ? {} : { createOnly: normalized.args.createOnly }),
    ...(normalized.args.trailingNewline === undefined ? {} : { trailingNewline: normalized.args.trailingNewline }) } : args
}

// Parameter-key → tool-name heuristics for when the model emits <function=> with empty name
const PARAM_TO_TOOL_HEURISTICS: Array<{ keys: string[]; tool: string }> = [
  { keys: ['command'],              tool: 'run_skill_script' },
  { keys: ['key', 'value'],         tool: 'remember' },
  { keys: ['key'],                  tool: 'recall' },
  { keys: ['path', 'data'],         tool: 'write_file' },
  { keys: ['path', 'content'],      tool: 'write_file' }, // legacy XML emitters
  { keys: ['path', 'copyFrom'],     tool: 'write_file' },
  { keys: ['path'],                 tool: 'smart_read' },
  { keys: ['query'],                tool: 'search_memory' },
  { keys: ['name'],                 tool: 'get_skill' },
]

function inferToolName(args: Record<string, unknown>): string {
  const paramKeys = Object.keys(args)
  for (const { keys, tool } of PARAM_TO_TOOL_HEURISTICS) {
    if (keys.every((k) => paramKeys.includes(k))) return tool
  }
  // No params → list_skills
  if (paramKeys.length === 0) return 'list_skills'
  return ''
}

export function parseXmlToolCalls(content: string): ParsedToolCall[] {
  const results: ParsedToolCall[] = []
  const blockRe = /<tool_call>([\s\S]*?)<\/tool_call>/g
  let blockMatch: RegExpExecArray | null

  while ((blockMatch = blockRe.exec(content)) !== null) {
    const block = blockMatch[1]

    // ① Try JSON format: {"name":"...","arguments":{...}}
    try {
      const json = JSON.parse(block.trim()) as { name?: string; arguments?: Record<string, unknown> }
      if (json.name) {
        const args = json.arguments ?? {}
        results.push({
          id: `call_${Date.now()}_${results.length}`,
          name: json.name,
          args: normalizeParsedToolArgs(json.name, args),
        })
        continue
      }
    } catch { /* not JSON */ }

    // ② XML format: <function=toolName> or <function=> (empty name)
    const fnMatch = /<function=([^>]*)>([\s\S]*?)<\/function>/.exec(block)
    if (fnMatch) {
      const rawName = fnMatch[1].trim()
      const body = fnMatch[2]
      const args: Record<string, unknown> = {}

      const paramRe = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/g
      let paramMatch: RegExpExecArray | null
      while ((paramMatch = paramRe.exec(body)) !== null) {
        const key = paramMatch[1].trim()
        const val = paramMatch[2].trim()
        try { args[key] = JSON.parse(val) } catch { args[key] = val }
      }

      // Use explicit name, or infer from parameters when name is empty
      const name = rawName || inferToolName(args)
      if (name) {
        // Older Qwen/vLLM XML templates call the write payload `content`.
        // Normalize it before it reaches the generic tool registry so the
        // fallback has the same contract as structured tool calls.
        results.push({ id: `call_${Date.now()}_${results.length}`, name, args: normalizeParsedToolArgs(name, args) })
      }
    }
  }

  return results
}

/** Strip <tool_call>...</tool_call> blocks from content */
function stripToolCallBlocks(content: string): string {
  return content.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').trim()
}

/** 占位符：当 apiKey 未配置时传给 SDK，避免构造函数提前抛出。真正调用 API 前会做业务校验。 */
const OPENAI_KEY_PLACEHOLDER = '__NOT_SET__'

export class OpenAIAdapter implements LLMAdapter {
  readonly provider: string = 'openai'
  readonly supportsVision: boolean
  private client: OpenAI
  /** 真实有效的 apiKey（不含占位符），用于调用前校验 */
  private readonly resolvedApiKey: string | undefined
  /** 仅使用自定义请求头鉴权（不发送 Authorization: Bearer） */
  private readonly headersOnlyAuth: boolean
  private readonly thoughtSignatureRoute: string | undefined

  constructor(readonly model: string = 'gpt-4o-mini', apiKey?: string, baseURL?: string, supportsVision?: boolean, defaultHeaders?: Record<string, string>) {
    const rawBaseURL = baseURL || process.env.OPENAI_BASE_URL
    const hasCustomHeaders = Boolean(defaultHeaders && Object.keys(defaultHeaders).length > 0)
    const hasTokenAuth = Boolean(defaultHeaders && Object.keys(defaultHeaders).some(k => k.toLowerCase() === 'x-access-token'))
    this.headersOnlyAuth = !apiKey && hasCustomHeaders
    this.resolvedApiKey = this.headersOnlyAuth ? undefined : (apiKey || process.env.OPENAI_API_KEY || undefined)
    this.thoughtSignatureRoute = thoughtSignatureRoute(this.provider, model, rawBaseURL)

    const stripDefaultAuth = hasTokenAuth || this.headersOnlyAuth
    this.client = new GatewayOpenAI({
      apiKey: this.resolvedApiKey ?? OPENAI_KEY_PLACEHOLDER,
      maxRetries: 0,
      baseURL: normalizeBaseURL(rawBaseURL),
      ...(stripDefaultAuth ? {
        fetch: (async (url: any, init?: any) => {
          const headers = new Headers(init?.headers)
          headers.delete('Authorization')
          for (const [k, v] of Object.entries(defaultHeaders!)) {
            headers.set(k, v)
          }
          return keepAliveFetch(url as RequestInfo | URL, { ...init, headers })
        }) as any
      } : {
        fetch: keepAliveFetch as any,
        ...(defaultHeaders && Object.keys(defaultHeaders).length ? { defaultHeaders } : {})
      })
    })
    this.supportsVision = supportsVision ?? this.detectVisionSupport(rawBaseURL)
  }

  /** 在调用 LLM API 之前检查 apiKey 是否已配置，未配置则抛出可读错误 */
  private assertApiKey(): void {
    if (!this.resolvedApiKey && !this.headersOnlyAuth) {
      throw new Error(
        '当前模型没有可用的 API Key。请在模型设置中检查该模型的 API Key，或联系管理员在 system_config 中设置 OPENAI_API_KEY。OpenAI 兼容模型也使用此设置。'
      )
    }
  }

  private detectVisionSupport(baseURL?: string): boolean {
    const url = (baseURL || process.env.OPENAI_BASE_URL || '').toLowerCase()
    const modelLower = this.model.toLowerCase()
    if (url.includes('anthropic')) return false
    if (url.includes('ollama')) return false
    // Qwen 视觉支持由 QwenAdapter 通过 TEXT_ONLY_MODEL_PATTERNS 精确控制，此处不再拦截
    
    // 如果是已知支持视觉的模型前缀，直接返回 true，无视域名黑名单
    if (modelLower.startsWith('gpt-4o') || modelLower.startsWith('gpt-4-turbo') || modelLower.includes('vision')) return true
    if (modelLower.includes('k2.5')) return true // Kimi k2.5 默认支持视觉

    if (url.includes('moonshot')) return false
    if (url.includes('zhipu')) return false
    if (url.includes('deepseek')) return false
    if (modelLower.includes('deepseek')) return false
    return true
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    this.assertApiKey()
    options = applyThinkingPreference(options, this.provider, options?.model ?? this.model, this.client.baseURL)
    const preserveThoughtSignatures = Boolean(this.thoughtSignatureRoute && thoughtSignatureRoute(this.provider, options?.model ?? this.model, this.client.baseURL) === this.thoughtSignatureRoute)
    const rawMessages = messagesToOpenAI(requestContextMessages(messages, options?.requestContext), this.supportsVision, isThinkingMode(options), preserveThoughtSignatures)
    const oaiMessages = isGeminiModel(options?.model ?? this.model) ? sanitizeGeminiMessages(rawMessages) : rawMessages
    if (options?.systemPrompt) {
      oaiMessages.unshift({ role: 'system', content: options.systemPrompt })
    }

    // ── DeepSeek Chat Prefix Completion (β) ────────────────────────────────
    // 在最后一条 assistant 上加 prefix:true，引导模型从指定文本开始续写
    if (options?.prefix) {
      oaiMessages.push({
        role: 'assistant',
        content: options.prefix,
        // @ts-expect-error DeepSeek 私有字段
        prefix: true,
      })
    }

    const params: any = {
      model: options?.model ?? this.model,
      messages: oaiMessages,
      ...buildSamplingParams(options?.model ?? this.model, options?.temperature, options?.maxTokens),
    }

    if (options?.reasoningEffort && /(?:^|[\/_-])(o1|o3|o4|gpt-5|gpt-6)(?:[.\-]|$)|-codex(?:[.\-]|$)/i.test(options?.model ?? this.model)) {
      params.reasoning_effort = options.reasoningEffort
    }

    // ── DeepSeek JSON Mode（OpenAI 也兼容此协议） ──────────────────────────
    if (options?.responseFormat === 'json') {
      params.response_format = { type: 'json_object' }
    }

    if (options?.thinkingConfig) {
      Object.assign(params, options.thinkingConfig)
    }

    if (options?.tools && options.tools.length > 0) {
      const geminiCompatible = isGeminiModel(String(params.model))
      params.tools = options.tools.map(tool => toolToOpenAI(tool, geminiCompatible))
      params.tool_choice = 'auto'
    }
    applyChatExtraParams(params, options?.extraParams)
    if (this.provider === 'openai' && params.prompt_cache_key === undefined) {
      const cacheKey = derivePromptCacheKey(options)
      if (cacheKey) params.prompt_cache_key = cacheKey
    }
    stripCachedRejectedParams(params, (this.client as { baseURL?: string }).baseURL, options)
    const requestContext = prepareRequestContext(options, params, params.max_completion_tokens ?? params.max_tokens)
    if (options?.contextWindow && Number.isFinite(options.contextWindow)) {
      const field = 'max_completion_tokens' in params || modelUsesMaxCompletionTokens(String(params.model))
        ? 'max_completion_tokens' : 'max_tokens'
      params[field] = requestContext.maxTokens
      if (field === 'max_completion_tokens' && 'max_tokens' in params) params.max_tokens = requestContext.maxTokens
    }
    const response = await createWithParamFallback<OpenAI.Chat.ChatCompletion>(
      this.client,
      params,
      { signal: options?.signal }, requestContext, this.provider,
    )
    const choice = response.choices[0]
    const message = choice.message

    // Primary: structured tool_calls from API
    const messageSignature = preserveThoughtSignatures ? readMessageThoughtSignature(message) : undefined
    let toolCalls = message.tool_calls?.map((tc) => {
      const signature = readThoughtSignature(tc) ?? messageSignature
      return {
        id: tc.id,
        name: tc.function.name,
        args: JSON.parse(repairJson(tc.function.arguments)) as Record<string, unknown>,
        ...(signature ? { thoughtSignature: signature } : {}),
      }
    })

    // Fallback: Qwen/vLLM may embed tool calls as <tool_call> XML in content
    const normalizedText = splitThinkingTagPrefix(message.content ?? '')
    const rawContent = normalizedText.content
    if ((!toolCalls || toolCalls.length === 0) && rawContent.includes('<tool_call>')) {
      const xmlCalls = parseXmlToolCalls(rawContent)
      if (xmlCalls.length > 0) {
        toolCalls = xmlCalls
      }
    }

    // Strip <tool_call> blocks from visible content
    const cleanContent = toolCalls && toolCalls.length > 0
      ? stripToolCallBlocks(rawContent)
      : rawContent

    const providerReasoning = options?.responseThinkingField
      ? (message as any)[options.responseThinkingField] 
      : (message as any).reasoning_content
    const reasoningContent = (typeof providerReasoning === 'string' ? providerReasoning : '') + (normalizedText.reasoningContent ?? '') || undefined

    // 处理缓存token：在 OpenAI / DeepSeek 协议中，usage.prompt_tokens 已经是总输入 token 数
    //（包含了命中缓存的部分）。之前的代码错误地又加了一次 cached_tokens 导致重复计算。
    const usage = openAIUsage(response.usage)

    return {
      content: cleanContent,
      reasoningContent,
      toolCalls,
      ...(usage ?? { promptTokens: 0, completionTokens: 0 }),
      finishReason: (choice.finish_reason === 'tool_calls' || (toolCalls && toolCalls.length > 0)
        ? 'tool_calls'
        : choice.finish_reason === 'length' ? 'length' : 'stop'),
      model: response.model,
    }
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    this.assertApiKey()
    options = applyThinkingPreference(options, this.provider, options?.model ?? this.model, this.client.baseURL)
    const preserveThoughtSignatures = Boolean(this.thoughtSignatureRoute && thoughtSignatureRoute(this.provider, options?.model ?? this.model, this.client.baseURL) === this.thoughtSignatureRoute)
    const rawMessages = messagesToOpenAI(requestContextMessages(messages, options?.requestContext), this.supportsVision, isThinkingMode(options), preserveThoughtSignatures)
    const oaiMessages = isGeminiModel(options?.model ?? this.model) ? sanitizeGeminiMessages(rawMessages) : rawMessages
    if (options?.systemPrompt) {
      oaiMessages.unshift({ role: 'system', content: options.systemPrompt })
    }

    // ── DeepSeek Chat Prefix Completion (β) ────────────────────────────────
    if (options?.prefix) {
      oaiMessages.push({
        role: 'assistant',
        content: options.prefix,
        // @ts-expect-error DeepSeek 私有字段
        prefix: true,
      })
    }

    const params: any = {
      model: options?.model ?? this.model,
      messages: oaiMessages,
      stream: true,
      ...buildSamplingParams(options?.model ?? this.model, options?.temperature, options?.maxTokens),
    }

    if (options?.reasoningEffort && /(?:^|[\/_-])(o1|o3|o4|gpt-5|gpt-6)(?:[.\-]|$)|-codex(?:[.\-]|$)/i.test(options?.model ?? this.model)) {
      params.reasoning_effort = options.reasoningEffort
    }

    // stream_options.include_usage：DeepSeek/OpenAI 官方端点及大多数兼容网关支持，
    // 部分第三方 SaaS 代理不支持此字段。
    // 检测逻辑：
    //   1. 显式传 includeStreamUsage=false → 跳过
    //   2. 显式传 includeStreamUsage=true → 强制开启（若网关返回 400/422 由参数回退剔除并按路由缓存）
    //   3. 未显式声明时，仅跳过已知不支持的第三方 SaaS 域名；企业网关（api-gw/gateway/proxy）默认开启并依赖 400/422 回退
    const resolvedBaseURL = (this.client as any).baseURL as string | undefined
    const isKnownIncompatibleProxy = resolvedBaseURL
      ? /groq\.com|together\.ai|fireworks\.ai|perplexity\.ai|novita\.ai|api\.302\.ai/i.test(resolvedBaseURL)
      : false

    if (options?.includeStreamUsage === true || (options?.includeStreamUsage !== false && !isKnownIncompatibleProxy)) {
      params.stream_options = { include_usage: true }
    }

    // DeepSeek JSON Mode
    if (options?.responseFormat === 'json') {
      params.response_format = { type: 'json_object' }
    }

    if (options?.thinkingConfig) {
      Object.assign(params, options.thinkingConfig)
    }

    if (options?.tools && options.tools.length > 0) {
      const geminiCompatible = isGeminiModel(String(params.model))
      params.tools = options.tools.map(tool => toolToOpenAI(tool, geminiCompatible))
      params.tool_choice = 'auto'
    }
    applyChatExtraParams(params, options?.extraParams)
    if (this.provider === 'openai' && params.prompt_cache_key === undefined) {
      const cacheKey = derivePromptCacheKey(options)
      if (cacheKey) params.prompt_cache_key = cacheKey
    }
    stripCachedRejectedParams(params, (this.client as { baseURL?: string }).baseURL, options)
    const requestContext = prepareRequestContext(options, params, params.max_completion_tokens ?? params.max_tokens)
    if (options?.contextWindow && Number.isFinite(options.contextWindow)) {
      const field = 'max_completion_tokens' in params || modelUsesMaxCompletionTokens(String(params.model))
        ? 'max_completion_tokens' : 'max_tokens'
      params[field] = requestContext.maxTokens
      if (field === 'max_completion_tokens' && 'max_tokens' in params) params.max_tokens = requestContext.maxTokens
    }

    // 使用原生 chat.completions.create({ stream: true }) 代替 beta.chat.completions.stream。
    // beta stream helper 内部会把 SSE chunk 解析为类型化 event 对象，第三方 GPT 兼容 API
    // 返回不标准的 chunk（缺少 object 字段或 choices 结构异常）时，SDK 内部尝试读取
    // undefined 对象的 .type 字段导致崩溃（"Cannot read properties of undefined (reading 'type')"）。
    // 原生 API 只做基础 JSON parse，由我们自己处理 delta，兼容性最佳。
    // 注意：将 params 断言为 ChatCompletionCreateParamsStreaming 以触发流式重载，
    // 返回值为 Stream<ChatCompletionChunk>，实现了 AsyncIterable<ChatCompletionChunk>。
    let manualUsage: OpenAIUsageSnapshot | undefined
    let manualModel: string | undefined = undefined
    let streamFinishReason: LLMStreamChunk['finishReason']
    const thinkingTags = new ThinkingTagNormalizer()
    // AIGW delivers the turn's signature once on the delta, possibly before or after
    // the tool_call chunks. Keep it so every call in this turn replays the real value.
    let turnThoughtSignature: string | undefined
    // Calls announced before the signature arrived must be corrected in the same turn,
    // otherwise history stores them unsigned and the next request reshapes that message.
    const signatureBackfill = new Map<number, string>()
    const announcedToolIndices = new Set<number>()
    const signedToolIndices = new Set<number>()

    // Retry/fallback is centralized in wrappers, with a single delivery boundary.
    const stream = await streamWithParamFallback(
      this.client,
      params,
      { signal: options?.signal }, requestContext, this.provider,
    )

    try {
    for await (const chunk of stream) {
        // 1. 提取 usage（部分供应商在最后一个 chunk 的顶层或 usage 字段中返回）
        const reason = chunk.choices?.[0]?.finish_reason
        if (reason) streamFinishReason = reason === 'length' ? 'length' : reason === 'tool_calls' || reason === 'function_call' ? 'tool_calls' : reason === 'stop' ? 'stop' : 'error'
        manualUsage = openAIUsageSnapshot(chunk.usage, manualUsage)

        // 2. 提取 model（用于展示真实调用的模型 ID）
        if ((chunk as any).model) manualModel = (chunk as any).model

        // Usage can arrive before termination. Forward it immediately so a
        // later disconnect retains provider counts instead of local estimates.
        if (chunk.usage && manualUsage) yield {
          ...manualUsage, done: false, model: manualModel ?? String(params.model),
        }

        // 3. 提取 delta 内容
        const delta = chunk.choices?.[0]?.delta
        if (!delta) continue

        if (preserveThoughtSignatures) {
          const signature = readMessageThoughtSignature(delta)
          if (signature && !turnThoughtSignature) {
            turnThoughtSignature = signature
            for (const index of announcedToolIndices) {
              if (!signedToolIndices.has(index)) signatureBackfill.set(index, signature)
            }
          }
          for (const tc of delta.tool_calls ?? []) {
            const index = (tc as { index?: number }).index ?? 0
            announcedToolIndices.add(index)
            if (readThoughtSignature(tc) ?? turnThoughtSignature) signedToolIndices.add(index)
          }
        }

        // 尝试多字段提取推理内容（兼容 reasoning_content / thought / reasoning）
        const rContent = (options?.responseThinkingField ? (delta as any)[options.responseThinkingField] : null) ||
          (delta as any).reasoning_content ||
          (delta as any).thought ||
          (delta as any).reasoning
        const text = thinkingTags.push(typeof delta.content === 'string' ? delta.content : '')
        const reasoningContent = (typeof rContent === 'string' ? rContent : '') + (text.reasoningContent ?? '') || undefined

        const backfilledCalls = signatureBackfill.size
          ? [...signatureBackfill].map(([index, thoughtSignature]) => ({ index, thoughtSignature }))
          : undefined
        if (backfilledCalls) signatureBackfill.clear()

        if (text.content || reasoningContent || delta.tool_calls || backfilledCalls) {
          yield {
            content: text.content,
            reasoningContent,
            toolCalls: backfilledCalls ?? (preserveThoughtSignatures && delta.tool_calls ? delta.tool_calls.map((tc: any) => ({
              id: tc.id,
              // 某些第三方 GPT 兼容 API 返回不完整 chunk，tc.function 可能是 undefined
              name: tc.function?.name,
              args: tc.function?.arguments, // string delta（流式增量字符串）
              index: tc.index ?? 0,
              thoughtSignature: readThoughtSignature(tc) ?? turnThoughtSignature,
            })).filter((tc: any) => tc.name !== undefined || tc.id !== undefined || tc.args !== undefined || tc.thoughtSignature !== undefined) : delta.tool_calls?.map((tc: any) => ({
              id: tc.id,
              name: tc.function?.name,
              args: tc.function?.arguments,
              index: tc.index ?? 0,
            })).filter((tc: any) => tc.name !== undefined || tc.id !== undefined || tc.args !== undefined)),
            done: false,
            model: manualModel ?? String(params.model),
          }
        }
      }
    } catch (error) {
      const remainingText = thinkingTags.finish()
      if (remainingText.content || remainingText.reasoningContent) yield {
        ...remainingText, done: false, model: manualModel ?? String(params.model),
      }
      throw error
    }

    const remainingText = thinkingTags.finish()
    if (remainingText.content || remainingText.reasoningContent) yield {
      ...remainingText, done: false, model: manualModel ?? String(params.model),
    }
    // 原生 stream 没有 finalMessage()，usage 从 chunk 中累积
    yield {
      done: true,
      finishReason: streamFinishReason,
      ...manualUsage,
      model: manualModel ?? String(params.model),
    }
  }

  async embed(text: string | string[], options?: EmbedOptions): Promise<number[][]> {
    // ── 独立 Embedding 服务配置（可选）────────────────────────────────────
    // 若设置了 EMBEDDING_BASE_URL / EMBEDDING_MODEL / EMBEDDING_API_KEY，
    // 则使用独立的 embedding 服务（很多 OpenAI 兼容网关/本地模型提供专用向量端点）。
    // 未设置时回退到当前 LLM client。
    const embedBaseUrl = process.env.EMBEDDING_BASE_URL
    const embedModel = options?.model || process.env.EMBEDDING_MODEL || 'text-embedding-3-small'
    const embedApiKey = process.env.EMBEDDING_API_KEY || this.resolvedApiKey

    const currentBaseUrl = (this.client as any).baseURL as string | undefined

    // ── 已知不支持 embeddings 的通道（DeepSeek 官方 API 无 /embeddings 端点）────
    // 若未配置独立 embedding 服务，直接返回空数组（调用方按"无向量"处理），
    // 避免每次记忆提取都向不存在的端点发请求导致 404 刷屏。
    if (!embedBaseUrl && currentBaseUrl && /deepseek/i.test(currentBaseUrl)) {
      return []
    }

    const embedClient = embedBaseUrl
      ? new OpenAI({
          apiKey: embedApiKey ?? OPENAI_KEY_PLACEHOLDER,
          baseURL: normalizeBaseURL(embedBaseUrl),
        })
      : this.client

    // 独立 embedding 服务检查自己的 key；否则校验当前 LLM key
    if (embedBaseUrl) {
      if (!embedApiKey) {
        throw new Error(
          'EMBEDDING_API_KEY 未配置。请在 .env 或设置页面配置独立 Embedding 服务的 API Key（或让 EMBEDDING_API_KEY 复用 LLM key）。'
        )
      }
    } else {
      this.assertApiKey()
    }
    const response = await embedClient.embeddings.create({
      model: embedModel,
      input: text,
    })
    return response.data.map(d => d.embedding)
  }

  countTokens(text: string | any[]): number {
    return estimateTokens(text)
  }
}
