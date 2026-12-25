import type { LLMAdapter, LLMResponse, LLMAdapterOptions, LLMStreamChunk, RetryOptions, FallbackConfig } from './types.js'
import type { Message } from '../agent-context/index.js'

import { abortableDelay, isAbortError, throwIfAborted } from '../utils/abort.js'
import { estimateRequestInput } from '../agent-loop/finalization.js'
import { calibrateInputTokens } from '../agent-loop/token-calibration.js'
import { enrichEmptyBodyHttpError } from './empty-http-error.js'
import { APIConnectionError as AnthropicConnectionError } from '@anthropic-ai/sdk'
import { APIConnectionError as OpenAIConnectionError } from 'openai'

// Azure proxies can wrap a stream error in a generic HTTP 500 or a nested SDK error.
// This classifies the interruption only; delivery and tool state govern replay separately.
function azureChunkKind(value: { message?: unknown; error?: { message?: unknown } }): 'capacity' | 'transient' | 'terminal' | undefined {
  for (const message of [value.message, value.error?.message]) {
    if (typeof message !== 'string') continue
    const code = /\bazureai_error_chunk\s+code:\s*([\w.-]+)/i.exec(message)?.[1]?.toLowerCase()
    if (!code) continue
    if (code === 'capacity_exceeded' || code === 'no_capacity') return 'capacity'
    return /^(?:server_error|internal_error|internal_server_error|service_unavailable|timeout|timeout_error|rate_limit_exceeded|upstream_error|upstream_stream_error|model_overloaded)$/.test(code) ? 'transient' : 'terminal'
  }
}

export function isRetryable(error: unknown): boolean {
  if (isAbortError(error)) return false
  if (!error || typeof error !== 'object') return false
  const value = error as { status?: number; statusCode?: number; httpStatus?: number; retryable?: boolean; code?: string; message?: string }
  if (value.retryable === false) return false
  const kind = azureChunkKind(value)
  if (kind === 'terminal') return false
  if (error instanceof AnthropicConnectionError || error instanceof OpenAIConnectionError) return true
  const status = value.status ?? value.statusCode ?? value.httpStatus
  if (status !== undefined) return status === 408 || status === 429 || status >= 500 && status <= 599
  return kind !== undefined || value.retryable === true || /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE)$/.test(value.code ?? '') || /timeout|network|fetch failed|socket hang up|other side closed|terminated|rate limit|overload|upstream[_ ](?:stream[_ ])?error|upstream request failed|error decoding response body/i.test(value.message ?? '')
}

/**
 * Identifies upstream or local context-window overflow errors that can be
 * recovered by compacting conversation history. Explicitly excludes output
 * parameter errors, HTTP 413 payload limits, auth/rate/server errors, and
 * content inspection refusals to avoid false-positive compaction loops.
 */
export function isContextOverflowError(error: unknown): boolean {
  if (isAbortError(error) || !error || typeof error !== 'object') return false
  const value = error as {
    status?: number
    statusCode?: number
    httpStatus?: number
    code?: unknown
    providerErrorCode?: unknown
    param?: unknown
    message?: unknown
    error?: { code?: unknown; param?: unknown; message?: unknown }
  }
  const status = value.status ?? value.statusCode ?? value.httpStatus
  // P0: Exclude non-context HTTP statuses and content-inspection refusals.
  if (status !== undefined && status !== 400) return false
  const codes = [value.code, value.providerErrorCode, value.error?.code]
    .filter((c): c is string => typeof c === 'string')
  if (codes.some(c => /^(?:DATA_INSPECTION_FAILED|DataInspectionFailed)$/i.test(c))) return false

  const messages = [value.message, value.error?.message]
    .filter((m): m is string => typeof m === 'string')
  const combinedMessage = messages.join(' ')
  if (/\b(?:max_tokens|max_completion_tokens|max_output_tokens|output[_ ]tokens?)\b/i.test(combinedMessage)) {
    return false
  }

  // P1: Exact engine/provider context-overflow error codes.
  if (codes.some(c => /^(?:CONTEXT_WINDOW_EXCEEDED|context_length_exceeded|model_context_window_exceeded)$/i.test(c))) {
    return true
  }
  const param = typeof value.param === 'string' ? value.param : typeof value.error?.param === 'string' ? value.error.param : ''
  if (codes.some(c => /^string_above_max_length$/i.test(c)) && /^(?:messages|input)\b/i.test(param)) {
    return true
  }

  // P2: High-confidence provider phrases (only for HTTP 400 or status-less BadRequest errors).
  return /maximum context length is \d+ tokens|resulted in \d+ tokens|reduce the length of the messages|prompt is too long:\s*\d+\s*tokens|exceeds the context window|input token count.*exceeds the maximum|exceeds the maximum number of tokens allowed|context[_ ]window[_ ]exceeded|context[_ ]length[_ ]exceeded|(?<!output )(?<!completion )token limit exceeded/i.test(combinedMessage)
}

export interface DualTrackRetryOptions extends RetryOptions {
  maxConnectionRetries?: number
  connectionBaseDelayMs?: number
  connectionMaxDelayMs?: number
  maxRetryAfterMs?: number
}

const DEFAULT_MAX_CONNECTION_RETRIES = 5
const DEFAULT_CONNECTION_BASE_DELAY_MS = 5000
const DEFAULT_CONNECTION_MAX_DELAY_MS = 60_000
const DEFAULT_MAX_RETRY_AFTER_MS = 120_000

/**
 * Classifies transport-level disconnects and stream drops onto the dedicated
 * connection retry track (5s -> 60s exponential backoff, independent of normal
 * HTTP 429/5xx retries).
 */
export function isConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || isAbortError(error)) return false
  const value = error as { retryable?: boolean; code?: unknown; message?: unknown }
  if (value.retryable === false) return false
  if (typeof value.code === 'string' && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE)$/.test(value.code)) {
    return true
  }
  return typeof value.message === 'string'
    && /socket hang up|other side closed|fetch failed|network|terminated|upstream[_ ]stream[_ ]error|error decoding response body/i.test(value.message)
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get(k: string): string | null }).get(name)
    return typeof val === 'string' ? val : undefined
  }
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v
  }
  return undefined
}

/**
 * Extracts a server-provided Retry-After delay in milliseconds, supporting both
 * numeric delta-seconds and HTTP-date formats, clamped to `maxRetryAfterMs`.
 */
export function extractRetryAfterMs(error: unknown, now = Date.now(), maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const value = error as {
    retryAfterMs?: unknown
    retryAfter?: unknown
    headers?: unknown
    response?: { headers?: unknown }
  }
  if (typeof value.retryAfterMs === 'number' && Number.isFinite(value.retryAfterMs) && value.retryAfterMs >= 0) {
    return Math.min(Math.floor(value.retryAfterMs), maxRetryAfterMs)
  }
  const raw = typeof value.retryAfter === 'string' || typeof value.retryAfter === 'number'
    ? String(value.retryAfter)
    : readHeaderValue(value.headers, 'retry-after') ?? readHeaderValue(value.response?.headers, 'retry-after')
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000)
    return Number.isFinite(ms) ? Math.min(Math.max(0, ms), maxRetryAfterMs) : undefined
  }
  const parsedDate = Date.parse(trimmed)
  if (!Number.isNaN(parsedDate)) {
    return Math.min(Math.max(0, parsedDate - now), maxRetryAfterMs)
  }
  return undefined
}

function getDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const delay = baseDelayMs * Math.pow(2, attempt)
  return Math.min(delay, maxDelayMs)
}

interface RetryTrackState {
  generalAttempts: number
  connectionAttempts: number
}

const capacityRetries = [
  { attempt: 1, delay: 2000 },
  { attempt: 2, delay: 5000 },
  { attempt: 3, delay: 10000 },
] as const

function isCapacityError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || isAbortError(error)) return false
  const value = error as { retryable?: boolean; code?: unknown; providerErrorCode?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } }
  if (value.retryable === false) return false
  const kind = azureChunkKind(value)
  if (kind) return kind === 'capacity'
  return [value.code, value.providerErrorCode, value.error?.code].some(code => typeof code === 'string' && /^(?:capacity_exceeded|no_capacity)$/i.test(code))
    || [value.message, value.error?.message].some(text => typeof text === 'string' && /\b(?:capacity_exceeded|no_capacity|model capacity is unavailable)\b/i.test(text))
}

function nextRetry(error: unknown, state: RetryTrackState, options: DualTrackRetryOptions) {
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
  const retryAfterMs = extractRetryAfterMs(error, Date.now(), maxRetryAfterMs)

  if (isCapacityError(error)) {
    const used = state.generalAttempts + state.connectionAttempts
    const retry = capacityRetries[used]
    if (retry && used < options.maxRetries) {
      state.generalAttempts++
      const delay = retryAfterMs !== undefined ? Math.min(maxRetryAfterMs, Math.max(retry.delay, retryAfterMs)) : retry.delay
      return { attempt: retry.attempt, delay }
    }
    const message = error instanceof Error ? error.message : 'Model capacity is unavailable.'
    throw Object.assign(new Error(message, { cause: error }), { code: 'CAPACITY_RETRIES_EXHAUSTED', retryable: false })
  }

  if (!isRetryable(error)) throw error

  if (isConnectionError(error)) {
    const maxConn = options.maxConnectionRetries ?? DEFAULT_MAX_CONNECTION_RETRIES
    if (state.connectionAttempts >= maxConn) throw error
    const baseDelay = getDelay(
      state.connectionAttempts,
      options.connectionBaseDelayMs ?? DEFAULT_CONNECTION_BASE_DELAY_MS,
      options.connectionMaxDelayMs ?? DEFAULT_CONNECTION_MAX_DELAY_MS,
    )
    state.connectionAttempts++
    const delay = retryAfterMs !== undefined ? Math.min(maxRetryAfterMs, Math.max(baseDelay, retryAfterMs)) : baseDelay
    return { attempt: undefined, delay }
  }

  if (state.generalAttempts >= options.maxRetries) throw error
  const baseDelay = getDelay(state.generalAttempts, options.baseDelayMs, options.maxDelayMs)
  state.generalAttempts++
  const delay = retryAfterMs !== undefined ? Math.min(maxRetryAfterMs, Math.max(baseDelay, retryAfterMs)) : baseDelay
  return { attempt: undefined, delay }
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: DualTrackRetryOptions = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000 },
  signal?: AbortSignal,
): Promise<T> {
  const state: RetryTrackState = { generalAttempts: 0, connectionAttempts: 0 }

  while (true) {
    throwIfAborted(signal)
    try {
      return await fn()
    } catch (err) {
      throwIfAborted(signal)
      const retry = nextRetry(err, state, options)
      await abortableDelay(retry.delay, signal)
    }
  }
}

export class RetryingAdapter implements LLMAdapter {
  constructor(
    private readonly inner: LLMAdapter,
    private readonly retryOptions: DualTrackRetryOptions = {
      maxRetries: 3,
      baseDelayMs: 1000,
      maxDelayMs: 30000,
    },
  ) {}

  get provider(): string { return this.inner.provider }
  get model(): string { return this.inner.model }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    try {
      return await withRetry(() => this.inner.complete(messages, options), this.retryOptions, options?.signal)
    } catch (error) {
      throw enrichEmptyBodyHttpError(error, {
        provider: this.provider,
        model: options?.model ?? this.model,
        messages,
        options,
      })
    }
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    let capacityPending = false
    const state: RetryTrackState = { generalAttempts: 0, connectionAttempts: 0 }
    while (true) {
      throwIfAborted(options?.signal)
      let emitted = false
      try {
        for await (const chunk of this.inner.stream(messages, options)) {
          if (capacityPending) {
            capacityPending = false
            yield { done: false, capacityRetry: 0 }
            throwIfAborted(options?.signal)
          }
          // Once a consumer has seen any progress, replay could duplicate content or tool work.
          emitted = true
          yield chunk
        }
        return
      } catch (error) {
        throwIfAborted(options?.signal)
        let retry
        try {
          if (emitted) throw error
          retry = nextRetry(error, state, this.retryOptions)
        } catch (terminalError) {
          throw enrichEmptyBodyHttpError(terminalError, {
            provider: this.provider,
            model: options?.model ?? this.model,
            messages,
            options,
          })
        }
        if (retry.attempt) {
          capacityPending = true
          yield { done: false, capacityRetry: retry.attempt }
        }
        await abortableDelay(retry.delay, options?.signal)
      }
    }
  }

  countTokens(text: string): number {
    return this.inner.countTokens(text)
  }

  get embed(): LLMAdapter['embed'] {
    // Optional capabilities must remain optional through wrappers. Anthropic
    // chat adapters have no embedding endpoint.
    if (!this.inner.embed) return undefined
    return (text, options) => withRetry(() => this.inner.embed!(text, options), this.retryOptions)
  }
}

export class FallbackAdapter implements LLMAdapter {
  private adapters: LLMAdapter[]
  private readonly modelContextWindows: Record<string, number>

  constructor(config: FallbackConfig) {
    this.adapters = [config.primary, ...config.fallbacks]
    this.modelContextWindows = config.modelContextWindows ?? {}
  }

  get provider(): string { return this.adapters[0].provider }
  get model(): string { return this.adapters[0].model }

  private selectedOptions(adapter: LLMAdapter, messages: Message[], options?: LLMAdapterOptions): LLMAdapterOptions {
    const knownWindow = this.modelContextWindows[adapter.model]
    const requestedWindow = options?.contextWindow
    const contextWindow = Math.min(Number.isFinite(knownWindow) && knownWindow > 0 ? knownWindow : Infinity,
      typeof requestedWindow === 'number' && Number.isFinite(requestedWindow) && requestedWindow > 0 ? requestedWindow : Infinity)
    let maxTokens = options?.maxTokens
    const switchedCalibratedModel = Boolean(options?.inputCalibration && options.inputCalibration.model !== adapter.model)
    let requestInputTokenEstimate = switchedCalibratedModel ? undefined : options?.requestInputTokenEstimate
    if (Number.isFinite(contextWindow)) {
      const rawEstimate = estimateRequestInput(messages, options?.systemPrompt, options?.tools ?? [], options?.requestContext)
      const wireEstimate = calibrateInputTokens(rawEstimate, switchedCalibratedModel ? undefined : options?.inputCalibration, adapter.model)
      const input = Math.max(requestInputTokenEstimate ?? 0, wireEstimate)
      if (switchedCalibratedModel) requestInputTokenEstimate = input
      if (options?.unboundedOutput) maxTokens = Math.min(maxTokens ?? Infinity, Math.max(1, Math.floor(contextWindow - input)))
      const requested = input + (maxTokens ?? 4096)
      if (requested > contextWindow) throw Object.assign(new Error(
        `Model ${adapter.model} context window ${contextWindow} cannot fit estimated input and output reserve ${requested}`,
      ), { code: 'CONTEXT_WINDOW_EXCEEDED', retryable: false, model: adapter.model, contextWindow, requested })
    }
    return { ...options, model: adapter.model,
      ...(switchedCalibratedModel ? { inputCalibration: undefined, requestInputTokenEstimate } : {}),
      ...(Number.isFinite(contextWindow) ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}) }
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    let lastError: unknown

    for (const adapter of this.adapters) {
      throwIfAborted(options?.signal)
      try {
        const selected = this.selectedOptions(adapter, messages, options)
        const response = await adapter.complete(messages, selected)
        const contextWindow = response.contextWindow ?? selected.contextWindow
        return { ...response, model: response.model ?? adapter.model, ...(contextWindow ? { contextWindow } : {}) }
      } catch (err) {
        if (isAbortError(err, options?.signal) || !isRetryable(err)) throw err
        lastError = err
      }
    }

    throw lastError
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    let lastError: unknown
    for (const adapter of this.adapters) {
      throwIfAborted(options?.signal)
      let delivered = false
      try {
        const selected = this.selectedOptions(adapter, messages, options)
        for await (const chunk of adapter.stream(messages, selected)) {
          // A yielded chunk is already visible to the consumer, including thinking,
          // tool arguments, usage and terminal state. Never replay after that boundary.
          // Backoff progress frames precede any model output and must not lock fallback.
          if (chunk.capacityRetry === undefined) delivered = true
          const contextWindow = chunk.contextWindow ?? selected.contextWindow
          yield { ...chunk, model: chunk.model ?? adapter.model, ...(contextWindow ? { contextWindow } : {}) }
        }
        return
      } catch (error) {
        if (delivered || isAbortError(error, options?.signal) || !isRetryable(error)) throw error
        lastError = error
      }
    }
    throw lastError
  }

  countTokens(text: string): number {
    return this.adapters[0].countTokens(text)
  }

  get embed(): LLMAdapter['embed'] {
    if (!this.adapters.some(adapter => adapter.embed)) return undefined
    return (text, options) => this.embedWithFallback(text, options)
  }

  private async embedWithFallback(text: string | string[], options?: any): Promise<number[][]> {
    let lastError: unknown
    for (const adapter of this.adapters) {
      if (adapter.embed) {
        try {
          return await adapter.embed(text, options)
        } catch (err) {
          lastError = err
          console.warn(`LLM embed adapter ${adapter.provider}/${adapter.model} failed, trying fallback...`)
        }
      }
    }
    throw lastError || new Error('Embed not supported by any fallback adapter')
  }
}
