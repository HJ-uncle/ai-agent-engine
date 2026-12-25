import { inspectionFailure } from './data-inspection.js'
import { randomUUID } from 'node:crypto'
import {
  beginCacheDiagnosticAttempt,
  finishCacheDiagnosticAttempt,
  type CacheDiagnosticsWireInput,
} from './cache-diagnostics.js'
import { requestDispatchDiagnostic } from './dispatch-diagnostics.js'
import type { LLMAdapterOptions, RawUsageObservation, RequestAttemptUsage } from './types.js'
import { isAbortError, throwIfAborted } from '../utils/abort.js'
import { estimateProviderRequestInput } from '../utils/multimodal-context.js'
import { calibrateInputTokens } from '../agent-loop/token-calibration.js'
import { fitOutputCap } from '../context-budget.js'

export interface ObserveCacheDiagnostics<T> {
  wire: CacheDiagnosticsWireInput
  getRawUsage?: (value: T, previous?: RawUsageObservation) => RawUsageObservation | undefined
}

function responsesInputToObservationMessages(input: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(input)) {
    return [{ role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input ?? '') }]
  }
  return input.map((item): Record<string, unknown> => {
    if (!item || typeof item !== 'object') return { role: 'user', content: JSON.stringify(item ?? '') }
    const record = item as Record<string, unknown>
    if (record.type === 'function_call_output') {
      return { role: 'tool', tool_call_id: record.call_id, content: record.output }
    }
    if (typeof record.role === 'string') {
      return { role: record.role, content: record.content }
    }
    return { ...record, content: null }
  })
}

function finalWireObservation(request: { model?: unknown; messages?: unknown; tools?: unknown; system?: unknown; input?: unknown; instructions?: unknown }) {
  if (!('input' in request) && !('instructions' in request)) return request
  // Preserve structured Responses input items so multimodal image blocks
  // (input_image) are priced by image-token allowance instead of raw base64 text.
  return { model: request.model, tools: request.tools, system: request.instructions,
    messages: responsesInputToObservationMessages(request.input) }
}

/** Use the same final wire estimate for admission, output capacity and observation. */
export function prepareRequestContext(options: LLMAdapterOptions | undefined,
  request: { model?: unknown; messages?: unknown; tools?: unknown; system?: unknown; input?: unknown; instructions?: unknown }, wireMaxTokens?: number): LLMAdapterOptions {
  const resolvedModel = String(request.model ?? options?.model ?? '')
  const rawWireEstimate = estimateProviderRequestInput(finalWireObservation(request))
  const wireEstimate = calibrateInputTokens(rawWireEstimate, options?.inputCalibration, resolvedModel)
  const requestInputTokenEstimate = Math.max(options?.requestInputTokenEstimate ?? 0, wireEstimate)
  const contextWindow = options?.contextWindow
  const result = { ...options, model: resolvedModel, requestInputTokenEstimate,
    requestDispatchDiagnostic: requestDispatchDiagnostic(finalWireObservation(request), options?.requestStage, options?.requestContext) }
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    const remaining = Math.floor(contextWindow - requestInputTokenEstimate)
    if (remaining < 1) throw Object.assign(new Error('Provider request input exceeds its configured context window'),
      { code: 'CONTEXT_WINDOW_EXCEEDED', retryable: false, contextWindow, requestInputTokenEstimate })
    const requestedMaxTokens = Number.isFinite(wireMaxTokens) && wireMaxTokens! > 0
      ? Math.floor(wireMaxTokens!)
      : undefined
    result.maxTokens = fitOutputCap({
      contextWindow,
      estimatedInputTokens: requestInputTokenEstimate,
      requestedMaxTokens,
    }).maxTokens
  }
  return result
}

type Outcome = 'succeeded' | 'failed' | 'cancelled'
async function begin(
  options: LLMAdapterOptions | undefined,
  provider: string,
  model: string,
  wire?: CacheDiagnosticsWireInput,
) {
  throwIfAborted(options?.signal)
  const identity = { requestAttemptId: randomUUID(), provider, model }
  const cacheDiagnostic = beginCacheDiagnosticAttempt(identity.requestAttemptId, options, wire)
  await options?.onRequestAttempt?.({ type: 'start', ...identity,
    ...(options?.requestDispatchDiagnostic ? { dispatchDiagnostic: options.requestDispatchDiagnostic } : {}),
    estimatedInputTokens: options?.requestInputTokenEstimate, maxOutputTokens: options?.maxTokens })
  return async (outcome: Outcome, usage?: RequestAttemptUsage, rawUsage?: RawUsageObservation) => {
    finishCacheDiagnosticAttempt(cacheDiagnostic, outcome, usage, rawUsage)
    await options?.onRequestAttempt?.({ type: 'finish', ...identity, outcome, ...(usage ? { usage } : {}) })
  }
}

export async function observeRequest<T>(
  request: () => Promise<T>, options: LLMAdapterOptions | undefined, provider: string, model: string,
  getUsage: (value: T) => RequestAttemptUsage | undefined,
  cacheDiagnostics?: ObserveCacheDiagnostics<T>,
): Promise<T> {
  const finish = await begin(options, provider, model, cacheDiagnostics?.wire)
  let outcome: Outcome = 'failed'
  let usage: RequestAttemptUsage | undefined
  let rawUsage: RawUsageObservation | undefined
  try {
    throwIfAborted(options?.signal)
    const result = await request()
    usage = getUsage(result)
    if (cacheDiagnostics?.getRawUsage) rawUsage = cacheDiagnostics.getRawUsage(result, rawUsage)
    throwIfAborted(options?.signal)
    outcome = 'succeeded'
    return result
  } catch (error) {
    if (isAbortError(error, options?.signal)) outcome = 'cancelled'
    throw inspectionFailure(error) ?? error
  } finally { await finish(outcome, usage, rawUsage) }
}

export async function observeStreamRequest<T>(
  request: () => Promise<AsyncIterable<T>>, options: LLMAdapterOptions | undefined, provider: string, model: string,
  getUsage: (value: T, previous?: RequestAttemptUsage) => RequestAttemptUsage | undefined,
  isTerminal?: (value: T) => boolean,
  cacheDiagnostics?: ObserveCacheDiagnostics<T>,
): Promise<AsyncIterable<T>> {
  const finish = await begin(options, provider, model, cacheDiagnostics?.wire)
  let stream: AsyncIterable<T>
  try { throwIfAborted(options?.signal); stream = await request() }
  catch (error) { await finish(isAbortError(error, options?.signal) ? 'cancelled' : 'failed'); throw inspectionFailure(error) ?? error }
  return (async function* () {
    let outcome: Outcome = 'cancelled'
    let usage: RequestAttemptUsage | undefined
    let rawUsage: RawUsageObservation | undefined
    let completed = !isTerminal
    try {
      for await (const value of stream) {
        usage = getUsage(value, usage) ?? usage
        if (cacheDiagnostics?.getRawUsage) rawUsage = cacheDiagnostics.getRawUsage(value, rawUsage) ?? rawUsage
        completed ||= isTerminal?.(value) === true
        throwIfAborted(options?.signal)
        yield value
      }
      throwIfAborted(options?.signal)
      if (!completed) throw Object.assign(new Error('Upstream stream ended before a terminal completion marker'), {
        code: 'INCOMPLETE_STREAM', retryable: true,
      })
      outcome = 'succeeded'
    } catch (error) { outcome = isAbortError(error, options?.signal) ? 'cancelled' : 'failed'; throw inspectionFailure(error) ?? error }
    finally { await finish(outcome, usage, rawUsage) }
  })()
}

/** A sparse wire snapshot cannot accept a ledger whose missing fields were defaulted. */
export type OpenAIUsageSnapshot = Partial<Omit<RequestAttemptUsage, 'unknown'>> & { unknown?: never }

/** Preserve absent fields for streaming consumers; absence is not an explicit zero. */
export function openAIUsageSnapshot(value: unknown, previous?: OpenAIUsageSnapshot): OpenAIUsageSnapshot | undefined {
  if (!value || typeof value !== 'object') return previous
  const usage = value as Record<string, unknown>
  const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
  const input = number(usage.prompt_tokens) ?? number(usage.input_tokens)
  const output = number(usage.completion_tokens) ?? number(usage.output_tokens)
  if (input === undefined && output === undefined && !previous) return undefined
  // Stream usage is a cumulative snapshot. Some compatible endpoints patch
  // only one field, so missing fields retain their prior value; explicit zero
  // remains zero. Never add snapshots together or add cache hits to input.
  const promptTokens = input ?? previous?.promptTokens
  const completionTokens = output ?? previous?.completionTokens
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined
  const completionDetails = usage.completion_tokens_details as Record<string, unknown> | undefined
  const reportedCacheHit = number(usage.prompt_cache_hit_tokens) ?? number(usage.cache_hit_tokens)
    ?? number(details?.cached_tokens)
  const cacheHitTokens = reportedCacheHit ?? previous?.cacheHitTokens
  const cacheMissTokens = number(usage.prompt_cache_miss_tokens)
    ?? (input === undefined && reportedCacheHit === undefined ? previous?.cacheMissTokens : undefined)
    ?? (cacheHitTokens !== undefined && promptTokens !== undefined ? Math.max(0, promptTokens - cacheHitTokens) : previous?.cacheMissTokens)
  const reasoningTokens = number(completionDetails?.reasoning_tokens) ?? number(usage.reasoning_tokens) ?? previous?.reasoningTokens
  return { ...(promptTokens !== undefined ? {promptTokens} : {}), ...(completionTokens !== undefined ? {completionTokens} : {}),
    ...(cacheHitTokens !== undefined ? {cacheHitTokens} : {}), ...(cacheMissTokens !== undefined ? {cacheMissTokens} : {}),
    ...(reasoningTokens !== undefined ? {reasoningTokens} : {}) }
}

/** Convert only after accumulating sparse wire snapshots, never before. */
export function openAIUsageFromSnapshot(snapshot: OpenAIUsageSnapshot | undefined): RequestAttemptUsage | undefined {
  return snapshot ? { ...snapshot, promptTokens: snapshot.promptTokens ?? 0, completionTokens: snapshot.completionTokens ?? 0,
    ...(snapshot.promptTokens === undefined || snapshot.completionTokens === undefined ? { unknown: true } : {}) } : undefined
}

/** Parse a single non-streaming provider usage object. */
export function openAIUsage(value: unknown): RequestAttemptUsage | undefined {
  return openAIUsageFromSnapshot(openAIUsageSnapshot(value))
}

function collectErrorText(error: unknown): { status?: number; text: string } {
  if (typeof error === 'string') return { text: error }
  if (!error || typeof error !== 'object') return { text: '' }
  const record = error as {
    status?: unknown
    statusCode?: unknown
    message?: unknown
    error?: { message?: unknown }
    response?: { status?: unknown; data?: { error?: { message?: unknown } } }
  }
  const rawStatus = record.status ?? record.statusCode ?? record.response?.status
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? rawStatus : undefined
  const parts = [record.error?.message, record.response?.data?.error?.message, record.message]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  return { status, text: parts.join('\n') }
}

/**
 * Extract an upstream-advertised output-token ceiling when a gateway rejects
 * max_tokens / max_output_tokens as exceeding the model's maximum output limit.
 * Never matches combined input+output context-window errors.
 */
export function parseOutputTokenLimitError(error: unknown, sentLimit?: number): number | undefined {
  const { status, text } = collectErrorText(error)
  if (status !== undefined && status !== 400 && status !== 422) return undefined
  if (!text) return undefined

  const accept = (value: number, reportedSent?: number): number | undefined => {
    if (!Number.isSafeInteger(value) || value < 1) return undefined
    if (sentLimit !== undefined && Number.isFinite(sentLimit)) {
      if (value >= Math.floor(sentLimit)) return undefined
    } else if (reportedSent !== undefined && value >= reportedSent) {
      return undefined
    }
    return value
  }

  // Direct comparison form, e.g. "max_tokens: 248907 > 128000, which is the maximum allowed number of output tokens"
  const directMatch = /\bmax_(?:output_|completion_)?tokens\b[\s:'"`=]*(\d+)\s*>\s*(\d+)/i.exec(text)
  if (directMatch) {
    return accept(Number(directMatch[2]), Number(directMatch[1]))
  }

  // Exclude combined prompt + completion context-length errors so we never misclassify them as output caps.
  if (/\b(?:context\s+(?:length|window|limit)|input\s+length\s+and\s+max_tokens|tokens?\s*\(\d+\s*in\s+the\s+messages)\b/i.test(text)) {
    return undefined
  }

  if (!/\b(?:max_(?:output_|completion_)?tokens|output\s+tokens)\b/i.test(text)) {
    return undefined
  }

  const ceilingPatterns = [
    /(?:<=|≤|at\s+most|less\s+than\s+or\s+equal\s+to|cannot\s+(?:exceed|be\s+greater\s+than)|must\s+not\s+exceed|supports?\s+at\s+most)\s*(\d+)/i,
    /max(?:imum)?\s+(?:allowed\s+)?(?:number\s+of\s+)?(?:output\s+tokens|value|limit)\s*(?:is|of|:|=)?\s*(\d+)/i,
    /range\s*[\[(]\s*\d+\s*,\s*(\d+)\s*[\])]/i,
  ]
  for (const pattern of ceilingPatterns) {
    const match = pattern.exec(text)
    if (match) {
      const candidate = accept(Number(match[1]))
      if (candidate !== undefined) return candidate
    }
  }
  return undefined
}

export function anthropicUsage(value: unknown, previous?: RequestAttemptUsage): RequestAttemptUsage | undefined {
  if (!value || typeof value !== 'object') return previous
  const u = value as Record<string, unknown>
  const n = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined
  const input = n(u.input_tokens)
  const cacheHitTokens = n(u.cache_read_input_tokens) ?? previous?.cacheHitTokens
  const cacheWriteTokens = n(u.cache_creation_input_tokens) ?? previous?.cacheWriteTokens
  const hasCacheCounters = cacheHitTokens !== undefined || cacheWriteTokens !== undefined
  const cacheMissTokens = input !== undefined && hasCacheCounters
    ? input + (cacheWriteTokens ?? 0)
    : input === undefined ? previous?.cacheMissTokens : undefined
  return {
    // Anthropic input_tokens excludes its cache read/creation tokens, unlike OpenAI prompt_tokens.
    // Uncached input (cacheMissTokens) covers both ordinary input_tokens and cache_creation_input_tokens.
    promptTokens: input !== undefined ? input + (cacheHitTokens ?? 0) + (cacheWriteTokens ?? 0) : previous?.promptTokens ?? 0,
    completionTokens: n(u.output_tokens) ?? previous?.completionTokens ?? 0,
    ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
  }
}

/** Keep raw counters sparse: compatible gateways can correct input/cache at message_delta. */
export type AnthropicUsageSnapshot = Partial<{
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}>

export function anthropicUsageSnapshot(value: unknown, previous?: AnthropicUsageSnapshot): AnthropicUsageSnapshot | undefined {
  if (!value || typeof value !== 'object') return previous
  const raw = value as Record<string, unknown>
  const snapshot = { ...previous }
  let reported = false
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
    const counter = raw[field]
    if (typeof counter === 'number' && Number.isFinite(counter) && counter >= 0) {
      snapshot[field] = counter
      reported = true
    }
  }
  return reported ? snapshot : previous
}

export function anthropicUsageFromSnapshot(snapshot: AnthropicUsageSnapshot | undefined): RequestAttemptUsage | undefined {
  if (!snapshot) return undefined
  const cacheHitTokens = snapshot.cache_read_input_tokens
  const cacheWriteTokens = snapshot.cache_creation_input_tokens
  const hasCacheCounters = cacheHitTokens !== undefined || cacheWriteTokens !== undefined
  // Uncached input includes both ordinary input_tokens and cache_creation_input_tokens;
  // keep cacheWriteTokens separate for write-specific billing and diagnostics.
  const cacheMissTokens = snapshot.input_tokens !== undefined && hasCacheCounters
    ? snapshot.input_tokens + (cacheWriteTokens ?? 0)
    : undefined
  return {
    promptTokens: (snapshot.input_tokens ?? 0) + (cacheHitTokens ?? 0) + (cacheWriteTokens ?? 0),
    completionTokens: snapshot.output_tokens ?? 0,
    ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
    ...(snapshot.input_tokens === undefined || snapshot.output_tokens === undefined ? { unknown: true } : {}) }
}
