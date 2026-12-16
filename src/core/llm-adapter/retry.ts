import type { LLMAdapter, LLMResponse, LLMAdapterOptions, LLMStreamChunk, RetryOptions, FallbackConfig } from './types.js'
import type { Message } from '../agent-context/index.js'

import { abortableDelay, isAbortError, throwIfAborted } from '../utils/abort.js'
import { estimateRequestInput } from '../agent-loop/finalization.js'
import { enrichEmptyBodyHttpError } from './empty-http-error.js'
import { APIConnectionError as AnthropicConnectionError } from '@anthropic-ai/sdk'
import { APIConnectionError as OpenAIConnectionError } from 'openai'

export function isRetryable(error: unknown): boolean {
  if (isAbortError(error)) return false
  if (!error || typeof error !== 'object') return false
  const value = error as { status?: number; statusCode?: number; httpStatus?: number; retryable?: boolean; code?: string; message?: string }
  if (value.retryable === false) return false
  if (error instanceof AnthropicConnectionError || error instanceof OpenAIConnectionError) return true
  const status = value.status ?? value.statusCode ?? value.httpStatus
  if (status !== undefined) return status === 408 || status === 429 || status >= 500 && status <= 599
  return value.retryable === true || /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)$/.test(value.code ?? '') || /timeout|network|fetch failed|socket hang up|terminated|rate limit|overload|upstream[_ ]stream[_ ]error|error decoding response body/i.test(value.message ?? '')
}

function getDelay(attempt: number, options: RetryOptions): number {
  const delay = options.baseDelayMs * Math.pow(2, attempt)
  return Math.min(delay, options.maxDelayMs)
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
  return [value.code, value.providerErrorCode, value.error?.code].some(code => typeof code === 'string' && /^(?:capacity_exceeded|no_capacity)$/i.test(code))
    || [value.message, value.error?.message].some(text => typeof text === 'string' && /\b(?:capacity_exceeded|no_capacity|model capacity is unavailable)\b/i.test(text))
}

// One attempt counter for both policies: a gateway reporting a different failure
// on each request must not multiply the retry budget or switch models mid-retry.
function nextRetry(error: unknown, attempt: number, options: RetryOptions) {
  if (isCapacityError(error)) {
    const retry = capacityRetries[attempt]
    if (retry && attempt < options.maxRetries) return retry
    const message = error instanceof Error ? error.message : 'Model capacity is unavailable.'
    throw Object.assign(new Error(message, { cause: error }), { code: 'CAPACITY_RETRIES_EXHAUSTED', retryable: false })
  }
  if (attempt >= options.maxRetries || !isRetryable(error)) throw error
  return { attempt: undefined, delay: getDelay(attempt, options) }
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000 },
  signal?: AbortSignal,
): Promise<T> {
  let lastError: unknown

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    throwIfAborted(signal)
    try {
      return await fn()
    } catch (err) {
      lastError = err
      throwIfAborted(signal)
      await abortableDelay(nextRetry(err, attempt, options).delay, signal)
    }
  }

  throw lastError
}

export class RetryingAdapter implements LLMAdapter {
  constructor(
    private readonly inner: LLMAdapter,
    private readonly retryOptions: RetryOptions = {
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
    for (let attempt = 0; attempt <= this.retryOptions.maxRetries; attempt++) {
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
          retry = nextRetry(error, attempt, this.retryOptions)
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
    if (Number.isFinite(contextWindow)) {
      const input = Math.max(options?.requestInputTokenEstimate ?? 0,
        estimateRequestInput(messages, options?.systemPrompt, options?.tools ?? [], options?.requestContext))
      if (options?.unboundedOutput) maxTokens = Math.min(maxTokens ?? Infinity, Math.max(1, Math.floor(contextWindow - input)))
      const requested = input + (maxTokens ?? 4096)
      if (requested > contextWindow) throw Object.assign(new Error(
        `Model ${adapter.model} context window ${contextWindow} cannot fit estimated input and output reserve ${requested}`,
      ), { code: 'CONTEXT_WINDOW_EXCEEDED', retryable: false, model: adapter.model, contextWindow, requested })
    }
    return { ...options, model: adapter.model, ...(Number.isFinite(contextWindow) ? { contextWindow } : {}),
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
