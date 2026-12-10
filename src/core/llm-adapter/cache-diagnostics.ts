import { createHmac, randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  LLMAdapterOptions,
  RawCounterObservation,
  RawUsageObservation,
  RequestAttemptUsage,
  RequestDispatchStage,
  RequestTelemetryActor,
  RequestTelemetryContext,
  RequestTelemetryKind,
} from './types.js'

export const CACHE_DIAGNOSTICS_ENV = 'AETHER_CACHE_DIAGNOSTICS_FILE'
export const CACHE_DIAGNOSTICS_SCHEMA_VERSION = 1

const REQUEST_CONTEXT_PREFIX = '[Current runtime context]\n'
const SAFE_SHORT_TOKEN_RE = /^[A-Za-z0-9_.:/-]{1,48}$/
const EPHEMERAL_HMAC_KEY = randomBytes(32)
const MAX_TRACKED_STREAMS = 256
const MAX_TRACKED_LOGICAL_REQUESTS = 1024

export type CacheDiagnosticsProtocol = 'openai-chat' | 'openai-responses' | 'anthropic' | 'ollama'
export type HistoryPrefixStatus = 'initial' | 'identical' | 'appended' | 'rewritten'
export type PrefixInvalidationReason =
  | 'route_changed'
  | 'system_changed'
  | 'tools_changed'
  | 'history_rewritten'
  | 'cache_config_changed'

export interface CacheDiagnosticsWireInput {
  protocol: CacheDiagnosticsProtocol
  provider: string
  model: string
  baseUrl?: string
  stream: boolean
  wireParams: Record<string, unknown>
}

export interface CacheControlLocations {
  topLevel: number
  system: number
  tools: number
  messages: number
}

export interface WireShapeSummary {
  protocol: CacheDiagnosticsProtocol
  provider: string
  model: string
  routeAlias: string
  stream: boolean
  systemPresent: boolean
  systemFingerprint: string | null
  systemCharCount: number
  toolsCount: number
  toolsFingerprint: string | null
  toolNamesFingerprint: string | null
  wireMessageCount: number
  historyBlockCount: number
  historyFingerprint: string | null
  historyBlockFingerprints: string[]
  dynamicTailPresent: boolean
  dynamicTailFingerprint: string | null
  dynamicTailCharCount: number
  assistantPrefixPresent: boolean
  cacheControlCount: number
  cacheControlLocations: CacheControlLocations
  promptCacheKeyPresent: boolean
  promptCacheKeyAlias: string | null
  promptCacheRetention: string | null
  previousResponseIdPresent: boolean
  storeFlag: boolean | null
  thinkingWirePresent: boolean
  reasoningEffort: string | null
  maxOutputTokens: number | null
  cacheConfigFingerprint: string
  wireOptionsFingerprint: string
  prefixFingerprint: string
}

export interface CacheDiagnosticsDiff {
  prevAttemptAlias: string | null
  routeChanged: boolean | null
  systemChanged: boolean | null
  toolsChanged: boolean | null
  toolSetOrOrderChanged: boolean | null
  prevHistoryBlockCount: number | null
  commonHistoryPrefixBlocks: number | null
  firstHistoryDiffIndex: number | null
  historyBlocksAdded: number | null
  historyBlocksRemovedOrChanged: number | null
  historyPrefixStatus: HistoryPrefixStatus
  dynamicTailChanged: boolean | null
  cacheConfigChanged: boolean | null
  wireOptionsChanged: boolean | null
  prefixInvalidatedBy: PrefixInvalidationReason[]
}

export interface CacheDiagnosticsRecord {
  schemaVersion: 1
  recordedAtMs: number
  startedAtMs: number
  durationMs: number
  attemptAlias: string
  logicalRequestAlias: string | null
  retryIndex: number
  isRetry: boolean
  outcome: 'succeeded' | 'failed' | 'cancelled'
  actor: RequestTelemetryActor
  requestKind: RequestTelemetryKind
  requestStage: RequestDispatchStage
  logicalStep: number | null
  rootRunAlias: string | null
  turnAlias: string | null
  sessionAlias: string | null
  subagentRunAlias: string | null
  protocol: CacheDiagnosticsProtocol
  provider: string
  model: string
  responseModel: string | null
  providerRequestAlias: string | null
  routeAlias: string
  stream: boolean
  wire: {
    systemPresent: boolean
    systemFingerprint: string | null
    systemCharCount: number
    toolsCount: number
    toolsFingerprint: string | null
    toolNamesFingerprint: string | null
    wireMessageCount: number
    historyBlockCount: number
    historyFingerprint: string | null
    dynamicTailPresent: boolean
    dynamicTailFingerprint: string | null
    dynamicTailCharCount: number
    assistantPrefixPresent: boolean
    cacheControlCount: number
    cacheControlLocations: CacheControlLocations
    promptCacheKeyPresent: boolean
    promptCacheKeyAlias: string | null
    promptCacheRetention: string | null
    previousResponseIdPresent: boolean
    storeFlag: boolean | null
    thinkingWirePresent: boolean
    reasoningEffort: string | null
    maxOutputTokens: number | null
    prefixFingerprint: string
  }
  diff: CacheDiagnosticsDiff
  usage: {
    estimatedInputTokens: number | null
    inputIncludesCacheRead: boolean
    rawSource: 'provider_reported' | 'missing'
    raw: {
      input: RawCounterObservation
      output: RawCounterObservation
      cacheRead: RawCounterObservation
      cacheWrite: RawCounterObservation
      providerCacheMiss: RawCounterObservation
      reasoning: RawCounterObservation
    } | null
    normalized: {
      present: boolean
      unknown: boolean
      promptTokens: number | null
      completionTokens: number | null
      cacheHitTokens: number | null
      cacheWriteTokens: number | null
      cacheMissTokens: number | null
      reasoningTokens: number | null
    }
  }
}

interface StreamSnapshot {
  attemptAlias: string
  routeAlias: string
  systemFingerprint: string | null
  toolsFingerprint: string | null
  toolNamesFingerprint: string | null
  historyBlockFingerprints: string[]
  dynamicTailFingerprint: string | null
  cacheConfigFingerprint: string
  wireOptionsFingerprint: string
}

export interface PendingCacheDiagnosticAttempt {
  filePath: string
  startedAtMs: number
  attemptAlias: string
  logicalRequestAlias: string | null
  retryIndex: number
  actor: RequestTelemetryActor
  requestKind: RequestTelemetryKind
  requestStage: RequestDispatchStage
  logicalStep: number | null
  rootRunAlias: string | null
  turnAlias: string | null
  sessionAlias: string | null
  subagentRunAlias: string | null
  estimatedInputTokens: number | null
  shape: WireShapeSummary
  diff: CacheDiagnosticsDiff
}

const lastSnapshotByStream = new Map<string, StreamSnapshot>()
const attemptCountByLogicalRequest = new Map<string, number>()

export function isCacheDiagnosticsEnabled(): boolean {
  return getCacheDiagnosticsFilePath() !== null
}

export function getCacheDiagnosticsFilePath(): string | null {
  const raw = process.env[CACHE_DIAGNOSTICS_ENV]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function resetCacheDiagnosticsStateForTests(): void {
  lastSnapshotByStream.clear()
  attemptCountByLogicalRequest.clear()
}

function hmacHex(domain: string, value: string): string {
  return createHmac('sha256', EPHEMERAL_HMAC_KEY)
    .update(domain)
    .update('\0')
    .update(value)
    .digest('hex')
    .slice(0, 16)
}

function aliasOrNull(domain: string, value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? hmacHex(domain, trimmed) : null
}

function safeShortToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return SAFE_SHORT_TOKEN_RE.test(trimmed) ? trimmed : null
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (typeof value !== 'object') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

function normalizeBaseUrlForRoute(baseUrl: string | undefined): string {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return ''
  try {
    const parsed = new URL(baseUrl.trim())
    // Strip userinfo/query/hash before hashing so credentials never affect or leak through the route key.
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    return baseUrl.trim().replace(/[?#].*$/, '').replace(/\/+$/, '')
  }
}

function countCacheControlMarkers(value: unknown): number {
  if (!value || typeof value !== 'object') return 0
  if (Array.isArray(value)) {
    let total = 0
    for (const item of value) total += countCacheControlMarkers(item)
    return total
  }
  const obj = value as Record<string, unknown>
  let total = obj.cache_control !== undefined && obj.cache_control !== null ? 1 : 0
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'cache_control') continue
    total += countCacheControlMarkers(v)
  }
  return total
}

function textLengthOfValue(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + textLengthOfValue(item), 0)
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.text === 'string') return obj.text.length
    if (typeof obj.content === 'string') return obj.content.length
    if (Array.isArray(obj.content)) return textLengthOfValue(obj.content)
  }
  return 0
}

function extractToolNames(tools: unknown[]): string[] {
  return tools.map((tool, index) => {
    if (!tool || typeof tool !== 'object') return `#${index}`
    const obj = tool as Record<string, unknown>
    if (typeof obj.name === 'string') return obj.name
    const fn = obj.function
    if (fn && typeof fn === 'object' && typeof (fn as Record<string, unknown>).name === 'string') {
      return (fn as Record<string, unknown>).name as string
    }
    return `#${index}`
  })
}

function isRequestContextText(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(REQUEST_CONTEXT_PREFIX)
}

function extractTextBlockValue(block: unknown): string | null {
  if (!block || typeof block !== 'object') return null
  const obj = block as Record<string, unknown>
  if ((obj.type === 'text' || obj.type === 'input_text') && typeof obj.text === 'string') {
    return obj.text
  }
  return null
}

function stripCacheControlForFingerprint(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stripCacheControlForFingerprint)
  const obj = value as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(obj)) {
    if (key === 'cache_control') continue
    next[key] = stripCacheControlForFingerprint(entry)
  }
  return next
}

function normalizeHistoryBlockForFingerprint(block: unknown, protocol: CacheDiagnosticsProtocol): unknown {
  const stripped = stripCacheControlForFingerprint(block)
  if (protocol !== 'anthropic' || !stripped || typeof stripped !== 'object' || Array.isArray(stripped)) {
    return stripped
  }
  const msg = stripped as Record<string, unknown>
  // Anthropic's sliding cache breakpoint wraps a plain string user message as
  // [{ type: 'text', text, cache_control }] while it is the tail message, then
  // reverts to a plain string once newer turns follow. Canonicalize single pure
  // text blocks so sliding breakpoints never register as history_rewritten.
  if (Array.isArray(msg.content) && msg.content.length === 1) {
    const only = msg.content[0]
    if (only && typeof only === 'object' && !Array.isArray(only)) {
      const record = only as Record<string, unknown>
      const keys = Object.keys(record)
      if (record.type === 'text' && typeof record.text === 'string' && keys.length === 2) {
        return { ...msg, content: record.text }
      }
    }
  }
  return msg
}

function splitTailFromMessages(
  messages: unknown[],
  protocol: CacheDiagnosticsProtocol,
): {
  historyBlocks: unknown[]
  dynamicTail: unknown | null
  dynamicTailCharCount: number
  assistantPrefixPresent: boolean
} {
  const working = messages.slice()
  let assistantPrefixPresent = false

  if (protocol === 'openai-chat' && working.length > 0) {
    const tail = working[working.length - 1]
    if (tail && typeof tail === 'object') {
      const obj = tail as Record<string, unknown>
      if (obj.role === 'assistant' && obj.prefix === true) {
        assistantPrefixPresent = true
        working.pop()
      }
    }
  }

  let dynamicTail: unknown | null = null
  let dynamicTailCharCount = 0

  if (working.length > 0) {
    const last = working[working.length - 1]
    if (last && typeof last === 'object') {
      const obj = last as Record<string, unknown>
      if (obj.role === 'user') {
        if (isRequestContextText(obj.content)) {
          dynamicTail = obj
          dynamicTailCharCount = obj.content.length
          working.pop()
        } else if (Array.isArray(obj.content) && obj.content.length > 0) {
          const lastBlock = obj.content[obj.content.length - 1]
          const lastText = extractTextBlockValue(lastBlock)
          if (isRequestContextText(lastText)) {
            dynamicTail = lastBlock
            dynamicTailCharCount = lastText.length
            if (obj.content.length === 1) {
              working.pop()
            } else {
              working[working.length - 1] = { ...obj, content: obj.content.slice(0, -1) }
            }
          }
        }
      }
    }
  }

  return {
    historyBlocks: working,
    dynamicTail,
    dynamicTailCharCount,
    assistantPrefixPresent,
  }
}

export function extractWireShapeSummary(input: CacheDiagnosticsWireInput): WireShapeSummary {
  const { protocol, provider, model, baseUrl, stream, wireParams } = input
  const routeAlias = hmacHex('route', `${protocol}|${provider}|${model}|${normalizeBaseUrlForRoute(baseUrl)}`)

  let systemPayload: unknown = null
  let systemCharCount = 0
  let conversationMessages: unknown[] = []
  let wireMessageCount = 0
  let cacheControlSystem = 0
  let cacheControlMessages = 0

  if (protocol === 'anthropic') {
    if (wireParams.system !== undefined && wireParams.system !== null) {
      systemPayload = wireParams.system
      systemCharCount = textLengthOfValue(wireParams.system)
      cacheControlSystem = countCacheControlMarkers(wireParams.system)
    }
    const rawMessages = Array.isArray(wireParams.messages) ? wireParams.messages : []
    wireMessageCount = rawMessages.length
    conversationMessages = rawMessages
    cacheControlMessages = countCacheControlMarkers(rawMessages)
  } else if (protocol === 'openai-responses') {
    const rawInput = Array.isArray(wireParams.input) ? wireParams.input : []
    wireMessageCount = rawInput.length
    const systemParts: unknown[] = []
    if (typeof wireParams.instructions === 'string' && wireParams.instructions.length > 0) {
      systemParts.push({ instructions: wireParams.instructions })
      systemCharCount += wireParams.instructions.length
    }
    const nonSystem: unknown[] = []
    for (const item of rawInput) {
      const role = item && typeof item === 'object' ? (item as Record<string, unknown>).role : undefined
      if (role === 'system' || role === 'developer') {
        systemParts.push(item)
        systemCharCount += textLengthOfValue(item)
      } else {
        nonSystem.push(item)
      }
    }
    if (systemParts.length > 0) systemPayload = systemParts
    conversationMessages = nonSystem
    cacheControlSystem = countCacheControlMarkers(systemParts)
    cacheControlMessages = countCacheControlMarkers(nonSystem)
  } else {
    // openai-chat and ollama
    const rawMessages = Array.isArray(wireParams.messages) ? wireParams.messages : []
    wireMessageCount = rawMessages.length
    const systemParts: unknown[] = []
    const nonSystem: unknown[] = []
    for (const msg of rawMessages) {
      const role = msg && typeof msg === 'object' ? (msg as Record<string, unknown>).role : undefined
      if (role === 'system' || role === 'developer') {
        systemParts.push(msg)
        systemCharCount += textLengthOfValue(msg)
      } else {
        nonSystem.push(msg)
      }
    }
    if (systemParts.length > 0) systemPayload = systemParts
    conversationMessages = nonSystem
    cacheControlSystem = countCacheControlMarkers(systemParts)
    cacheControlMessages = countCacheControlMarkers(nonSystem)
  }

  const rawTools = Array.isArray(wireParams.tools) ? wireParams.tools : []
  const toolsCount = rawTools.length
  const toolsFingerprint = toolsCount > 0 ? hmacHex('tools', canonicalJson(rawTools)) : null
  const toolNamesFingerprint = toolsCount > 0 ? hmacHex('tool-names', canonicalJson(extractToolNames(rawTools))) : null
  const cacheControlTools = countCacheControlMarkers(rawTools)
  const cacheControlTopLevel = wireParams.cache_control !== undefined && wireParams.cache_control !== null ? 1 : 0
  const cacheControlLocations: CacheControlLocations = {
    topLevel: cacheControlTopLevel,
    system: cacheControlSystem,
    tools: cacheControlTools,
    messages: cacheControlMessages,
  }
  const cacheControlCount =
    cacheControlTopLevel + cacheControlSystem + cacheControlTools + cacheControlMessages

  const { historyBlocks, dynamicTail, dynamicTailCharCount, assistantPrefixPresent } =
    splitTailFromMessages(conversationMessages, protocol)

  const systemPresent = systemPayload !== null && systemCharCount > 0
  const systemFingerprint = systemPayload !== null ? hmacHex('system', canonicalJson(systemPayload)) : null
  const historyBlockFingerprints = historyBlocks.map((block) =>
    hmacHex('block', canonicalJson(normalizeHistoryBlockForFingerprint(block, protocol))),
  )
  const historyFingerprint =
    historyBlockFingerprints.length > 0
      ? hmacHex('history', historyBlockFingerprints.join('|'))
      : null
  const dynamicTailPresent = dynamicTail !== null
  const dynamicTailFingerprint =
    dynamicTail !== null ? hmacHex('dynamic-tail', canonicalJson(dynamicTail)) : null

  const promptCacheKeyAlias =
    typeof wireParams.prompt_cache_key === 'string' && wireParams.prompt_cache_key.trim().length > 0
      ? hmacHex('prompt-cache-key', wireParams.prompt_cache_key.trim())
      : null
  const promptCacheKeyPresent = promptCacheKeyAlias !== null
  const promptCacheRetention = safeShortToken(wireParams.prompt_cache_retention)
  const previousResponseIdPresent =
    typeof wireParams.previous_response_id === 'string' && wireParams.previous_response_id.trim().length > 0
  const storeFlag = typeof wireParams.store === 'boolean' ? wireParams.store : null

  const thinkingWirePresent = Boolean(
    wireParams.thinking !== undefined
      || wireParams.reasoning !== undefined
      || wireParams.enable_thinking !== undefined
      || wireParams.reasoning_effort !== undefined,
  )
  const reasoningObj =
    wireParams.reasoning && typeof wireParams.reasoning === 'object'
      ? (wireParams.reasoning as Record<string, unknown>)
      : null
  const reasoningEffort =
    safeShortToken(wireParams.reasoning_effort)
    ?? safeShortToken(reasoningObj?.effort)
    ?? null
  const maxOutputTokens =
    finiteNumberOrNull(wireParams.max_output_tokens)
    ?? finiteNumberOrNull(wireParams.max_completion_tokens)
    ?? finiteNumberOrNull(wireParams.max_tokens)
    ?? (wireParams.options && typeof wireParams.options === 'object'
      ? finiteNumberOrNull((wireParams.options as Record<string, unknown>).num_predict)
      : null)

  const cacheConfigFingerprint = hmacHex(
    'cache-config',
    canonicalJson({
      cacheControlLocations,
      promptCacheKeyAlias,
      promptCacheRetention,
      previousResponseIdPresent,
      storeFlag,
    }),
  )

  const wireOptionsFingerprint = hmacHex(
    'wire-options',
    canonicalJson({
      stream,
      temperature: finiteNumberOrNull(wireParams.temperature),
      maxOutputTokens,
      thinkingWirePresent,
      reasoningEffort,
      toolChoice: wireParams.tool_choice ?? null,
      responseFormat: wireParams.response_format ?? null,
      parallelToolCalls: wireParams.parallel_tool_calls ?? null,
      assistantPrefixPresent,
    }),
  )

  const prefixFingerprint = hmacHex(
    'prefix',
    canonicalJson({
      routeAlias,
      systemFingerprint,
      toolsFingerprint,
      historyFingerprint,
      cacheConfigFingerprint,
    }),
  )

  return {
    protocol,
    provider,
    model,
    routeAlias,
    stream,
    systemPresent,
    systemFingerprint,
    systemCharCount,
    toolsCount,
    toolsFingerprint,
    toolNamesFingerprint,
    wireMessageCount,
    historyBlockCount: historyBlockFingerprints.length,
    historyFingerprint,
    historyBlockFingerprints,
    dynamicTailPresent,
    dynamicTailFingerprint,
    dynamicTailCharCount,
    assistantPrefixPresent,
    cacheControlCount,
    cacheControlLocations,
    promptCacheKeyPresent,
    promptCacheKeyAlias,
    promptCacheRetention,
    previousResponseIdPresent,
    storeFlag,
    thinkingWirePresent,
    reasoningEffort,
    maxOutputTokens,
    cacheConfigFingerprint,
    wireOptionsFingerprint,
    prefixFingerprint,
  }
}

function resolveActor(telemetry: RequestTelemetryContext | undefined): RequestTelemetryActor {
  if (telemetry?.actor) return telemetry.actor
  if (telemetry?.subagentRunId) return 'subagent'
  return 'unknown'
}

function resolveRequestKind(
  telemetry: RequestTelemetryContext | undefined,
  requestStage: RequestDispatchStage,
): RequestTelemetryKind {
  if (telemetry?.requestKind) return telemetry.requestKind
  if (requestStage === 'normal' || requestStage === 'finalization') return requestStage
  return 'unknown'
}

function computeStreamBucketKey(
  telemetry: RequestTelemetryContext | undefined,
  actor: RequestTelemetryActor,
): string {
  const scope = telemetry?.rootRunId || telemetry?.sessionId || 'global'
  const sub = telemetry?.subagentRunId || ''
  return `${scope}|${actor}|${sub}`
}

function computeDiff(prev: StreamSnapshot | undefined, shape: WireShapeSummary): CacheDiagnosticsDiff {
  if (!prev) {
    return {
      prevAttemptAlias: null,
      routeChanged: null,
      systemChanged: null,
      toolsChanged: null,
      toolSetOrOrderChanged: null,
      prevHistoryBlockCount: null,
      commonHistoryPrefixBlocks: null,
      firstHistoryDiffIndex: null,
      historyBlocksAdded: null,
      historyBlocksRemovedOrChanged: null,
      historyPrefixStatus: 'initial',
      dynamicTailChanged: null,
      cacheConfigChanged: null,
      wireOptionsChanged: null,
      prefixInvalidatedBy: [],
    }
  }

  const minLen = Math.min(prev.historyBlockFingerprints.length, shape.historyBlockFingerprints.length)
  let lcp = 0
  while (lcp < minLen && prev.historyBlockFingerprints[lcp] === shape.historyBlockFingerprints[lcp]) {
    lcp += 1
  }

  let historyPrefixStatus: HistoryPrefixStatus
  if (lcp === prev.historyBlockFingerprints.length) {
    historyPrefixStatus = shape.historyBlockFingerprints.length === prev.historyBlockFingerprints.length
      ? 'identical'
      : 'appended'
  } else {
    historyPrefixStatus = 'rewritten'
  }

  const routeChanged = prev.routeAlias !== shape.routeAlias
  const systemChanged = prev.systemFingerprint !== shape.systemFingerprint
  const toolsChanged = prev.toolsFingerprint !== shape.toolsFingerprint
  const toolSetOrOrderChanged = prev.toolNamesFingerprint !== shape.toolNamesFingerprint
  const dynamicTailChanged = prev.dynamicTailFingerprint !== shape.dynamicTailFingerprint
  const cacheConfigChanged = prev.cacheConfigFingerprint !== shape.cacheConfigFingerprint
  const wireOptionsChanged = prev.wireOptionsFingerprint !== shape.wireOptionsFingerprint

  const prefixInvalidatedBy: PrefixInvalidationReason[] = []
  if (routeChanged) prefixInvalidatedBy.push('route_changed')
  if (systemChanged) prefixInvalidatedBy.push('system_changed')
  if (toolsChanged) prefixInvalidatedBy.push('tools_changed')
  if (historyPrefixStatus === 'rewritten') prefixInvalidatedBy.push('history_rewritten')
  if (cacheConfigChanged) prefixInvalidatedBy.push('cache_config_changed')

  return {
    prevAttemptAlias: prev.attemptAlias,
    routeChanged,
    systemChanged,
    toolsChanged,
    toolSetOrOrderChanged,
    prevHistoryBlockCount: prev.historyBlockFingerprints.length,
    commonHistoryPrefixBlocks: lcp,
    firstHistoryDiffIndex: historyPrefixStatus === 'rewritten' ? lcp : null,
    historyBlocksAdded: shape.historyBlockFingerprints.length - lcp,
    historyBlocksRemovedOrChanged: prev.historyBlockFingerprints.length - lcp,
    historyPrefixStatus,
    dynamicTailChanged,
    cacheConfigChanged,
    wireOptionsChanged,
    prefixInvalidatedBy,
  }
}

function pruneMapIfOversized<K, V>(map: Map<K, V>, maxSize: number): void {
  if (map.size < maxSize) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}

export function beginCacheDiagnosticAttempt(
  requestAttemptId: string,
  options: LLMAdapterOptions | undefined,
  wire: CacheDiagnosticsWireInput | undefined,
): PendingCacheDiagnosticAttempt | null {
  const filePath = getCacheDiagnosticsFilePath()
  if (!filePath || !wire) return null

  const telemetry = options?.telemetryContext
  const requestStage: RequestDispatchStage = options?.requestStage ?? 'unknown'
  const actor = resolveActor(telemetry)
  const requestKind = resolveRequestKind(telemetry, requestStage)
  const attemptAlias = hmacHex('attempt', requestAttemptId)
  const logicalRequestAlias = aliasOrNull('logical-req', telemetry?.logicalRequestId)

  let retryIndex = 0
  if (telemetry?.logicalRequestId) {
    const prevCount = attemptCountByLogicalRequest.get(telemetry.logicalRequestId) ?? 0
    retryIndex = prevCount
    pruneMapIfOversized(attemptCountByLogicalRequest, MAX_TRACKED_LOGICAL_REQUESTS)
    attemptCountByLogicalRequest.set(telemetry.logicalRequestId, prevCount + 1)
  }

  const shape = extractWireShapeSummary(wire)
  const bucketKey = computeStreamBucketKey(telemetry, actor)
  const prev = lastSnapshotByStream.get(bucketKey)
  const diff = computeDiff(prev, shape)

  pruneMapIfOversized(lastSnapshotByStream, MAX_TRACKED_STREAMS)
  lastSnapshotByStream.set(bucketKey, {
    attemptAlias,
    routeAlias: shape.routeAlias,
    systemFingerprint: shape.systemFingerprint,
    toolsFingerprint: shape.toolsFingerprint,
    toolNamesFingerprint: shape.toolNamesFingerprint,
    historyBlockFingerprints: shape.historyBlockFingerprints,
    dynamicTailFingerprint: shape.dynamicTailFingerprint,
    cacheConfigFingerprint: shape.cacheConfigFingerprint,
    wireOptionsFingerprint: shape.wireOptionsFingerprint,
  })

  return {
    filePath,
    startedAtMs: Date.now(),
    attemptAlias,
    logicalRequestAlias,
    retryIndex,
    actor,
    requestKind,
    requestStage,
    logicalStep: typeof telemetry?.logicalStep === 'number' && Number.isFinite(telemetry.logicalStep)
      ? telemetry.logicalStep
      : null,
    rootRunAlias: aliasOrNull('root-run', telemetry?.rootRunId),
    turnAlias: aliasOrNull('turn', telemetry?.turnId),
    sessionAlias: aliasOrNull('session', telemetry?.sessionId),
    subagentRunAlias: aliasOrNull('subagent-run', telemetry?.subagentRunId),
    estimatedInputTokens: finiteNumberOrNull(options?.requestInputTokenEstimate),
    shape,
    diff,
  }
}

export function finishCacheDiagnosticAttempt(
  pending: PendingCacheDiagnosticAttempt | null,
  outcome: 'succeeded' | 'failed' | 'cancelled',
  normalizedUsage: RequestAttemptUsage | undefined,
  rawUsage: RawUsageObservation | undefined,
): void {
  if (!pending) return
  const recordedAtMs = Date.now()
  const inputIncludesCacheRead = pending.shape.protocol !== 'anthropic'

  const record: CacheDiagnosticsRecord = {
    schemaVersion: CACHE_DIAGNOSTICS_SCHEMA_VERSION,
    recordedAtMs,
    startedAtMs: pending.startedAtMs,
    durationMs: Math.max(0, recordedAtMs - pending.startedAtMs),
    attemptAlias: pending.attemptAlias,
    logicalRequestAlias: pending.logicalRequestAlias,
    retryIndex: pending.retryIndex,
    isRetry: pending.retryIndex > 0,
    outcome,
    actor: pending.actor,
    requestKind: pending.requestKind,
    requestStage: pending.requestStage,
    logicalStep: pending.logicalStep,
    rootRunAlias: pending.rootRunAlias,
    turnAlias: pending.turnAlias,
    sessionAlias: pending.sessionAlias,
    subagentRunAlias: pending.subagentRunAlias,
    protocol: pending.shape.protocol,
    provider: pending.shape.provider,
    model: pending.shape.model,
    responseModel: rawUsage?.responseModel ?? null,
    providerRequestAlias: aliasOrNull('provider-req', rawUsage?.providerRequestId),
    routeAlias: pending.shape.routeAlias,
    stream: pending.shape.stream,
    wire: {
      systemPresent: pending.shape.systemPresent,
      systemFingerprint: pending.shape.systemFingerprint,
      systemCharCount: pending.shape.systemCharCount,
      toolsCount: pending.shape.toolsCount,
      toolsFingerprint: pending.shape.toolsFingerprint,
      toolNamesFingerprint: pending.shape.toolNamesFingerprint,
      wireMessageCount: pending.shape.wireMessageCount,
      historyBlockCount: pending.shape.historyBlockCount,
      historyFingerprint: pending.shape.historyFingerprint,
      dynamicTailPresent: pending.shape.dynamicTailPresent,
      dynamicTailFingerprint: pending.shape.dynamicTailFingerprint,
      dynamicTailCharCount: pending.shape.dynamicTailCharCount,
      assistantPrefixPresent: pending.shape.assistantPrefixPresent,
      cacheControlCount: pending.shape.cacheControlCount,
      cacheControlLocations: pending.shape.cacheControlLocations,
      promptCacheKeyPresent: pending.shape.promptCacheKeyPresent,
      promptCacheKeyAlias: pending.shape.promptCacheKeyAlias,
      promptCacheRetention: pending.shape.promptCacheRetention,
      previousResponseIdPresent: pending.shape.previousResponseIdPresent,
      storeFlag: pending.shape.storeFlag,
      thinkingWirePresent: pending.shape.thinkingWirePresent,
      reasoningEffort: pending.shape.reasoningEffort,
      maxOutputTokens: pending.shape.maxOutputTokens,
      prefixFingerprint: pending.shape.prefixFingerprint,
    },
    diff: pending.diff,
    usage: {
      estimatedInputTokens: pending.estimatedInputTokens,
      inputIncludesCacheRead,
      rawSource: rawUsage?.source ?? 'missing',
      raw: rawUsage?.source === 'provider_reported'
        ? {
            input: rawUsage.input,
            output: rawUsage.output,
            cacheRead: rawUsage.cacheRead,
            cacheWrite: rawUsage.cacheWrite,
            providerCacheMiss: rawUsage.providerCacheMiss,
            reasoning: rawUsage.reasoning,
          }
        : null,
      normalized: {
        present: Boolean(normalizedUsage),
        unknown: Boolean(normalizedUsage?.unknown),
        promptTokens: finiteNumberOrNull(normalizedUsage?.promptTokens),
        completionTokens: finiteNumberOrNull(normalizedUsage?.completionTokens),
        cacheHitTokens: finiteNumberOrNull(normalizedUsage?.cacheHitTokens),
        cacheWriteTokens: finiteNumberOrNull(normalizedUsage?.cacheWriteTokens),
        cacheMissTokens: finiteNumberOrNull(normalizedUsage?.cacheMissTokens),
        reasoningTokens: finiteNumberOrNull(normalizedUsage?.reasoningTokens),
      },
    },
  }

  try {
    mkdirSync(dirname(pending.filePath), { recursive: true })
    appendFileSync(pending.filePath, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // Opt-in diagnostic capture must never fail or interrupt live LLM requests.
  }
}

function observeCounter(candidates: Array<[string, unknown]>): RawCounterObservation {
  for (const [field, value] of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return {
        state: value === 0 ? 'reported_zero' : 'reported_nonzero',
        value,
        field,
      }
    }
  }
  return { state: 'absent', value: null, field: null }
}

function absentCounter(): RawCounterObservation {
  return { state: 'absent', value: null, field: null }
}

export function rawOpenAIChatUsage(
  usage: Record<string, unknown> | null | undefined,
  meta?: { responseModel?: string; providerRequestId?: string },
): RawUsageObservation {
  if (!usage || typeof usage !== 'object') {
    return {
      protocol: 'openai-chat',
      source: 'missing',
      responseModel: meta?.responseModel,
      providerRequestId: meta?.providerRequestId,
      input: absentCounter(),
      output: absentCounter(),
      cacheRead: absentCounter(),
      cacheWrite: absentCounter(),
      providerCacheMiss: absentCounter(),
      reasoning: absentCounter(),
    }
  }
  const promptDetails =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : undefined
  const completionDetails =
    usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : undefined

  return {
    protocol: 'openai-chat',
    source: 'provider_reported',
    responseModel: meta?.responseModel,
    providerRequestId: meta?.providerRequestId,
    input: observeCounter([['prompt_tokens', usage.prompt_tokens]]),
    output: observeCounter([['completion_tokens', usage.completion_tokens]]),
    cacheRead: observeCounter([
      ['prompt_tokens_details.cached_tokens', promptDetails?.cached_tokens],
      ['prompt_cache_hit_tokens', usage.prompt_cache_hit_tokens],
      ['cache_hit_tokens', usage.cache_hit_tokens],
    ]),
    cacheWrite: observeCounter([
      ['prompt_tokens_details.cache_creation_tokens', promptDetails?.cache_creation_tokens],
      ['cache_creation_input_tokens', usage.cache_creation_input_tokens],
    ]),
    providerCacheMiss: observeCounter([
      ['prompt_cache_miss_tokens', usage.prompt_cache_miss_tokens],
      ['cache_miss_tokens', usage.cache_miss_tokens],
    ]),
    reasoning: observeCounter([
      ['completion_tokens_details.reasoning_tokens', completionDetails?.reasoning_tokens],
      ['reasoning_tokens', usage.reasoning_tokens],
    ]),
  }
}

export function rawOpenAIResponsesUsage(
  usage: Record<string, unknown> | null | undefined,
  meta?: { responseModel?: string; providerRequestId?: string },
): RawUsageObservation {
  if (!usage || typeof usage !== 'object') {
    return {
      protocol: 'openai-responses',
      source: 'missing',
      responseModel: meta?.responseModel,
      providerRequestId: meta?.providerRequestId,
      input: absentCounter(),
      output: absentCounter(),
      cacheRead: absentCounter(),
      cacheWrite: absentCounter(),
      providerCacheMiss: absentCounter(),
      reasoning: absentCounter(),
    }
  }
  const inputDetails =
    usage.input_tokens_details && typeof usage.input_tokens_details === 'object'
      ? (usage.input_tokens_details as Record<string, unknown>)
      : undefined
  const outputDetails =
    usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
      ? (usage.output_tokens_details as Record<string, unknown>)
      : undefined

  return {
    protocol: 'openai-responses',
    source: 'provider_reported',
    responseModel: meta?.responseModel,
    providerRequestId: meta?.providerRequestId,
    input: observeCounter([['input_tokens', usage.input_tokens]]),
    output: observeCounter([['output_tokens', usage.output_tokens]]),
    cacheRead: observeCounter([
      ['input_tokens_details.cached_tokens', inputDetails?.cached_tokens],
    ]),
    cacheWrite: observeCounter([
      ['input_tokens_details.cache_creation_tokens', inputDetails?.cache_creation_tokens],
    ]),
    providerCacheMiss: absentCounter(),
    reasoning: observeCounter([
      ['output_tokens_details.reasoning_tokens', outputDetails?.reasoning_tokens],
    ]),
  }
}

export function rawAnthropicUsage(
  usage: {
    input_tokens?: number | null
    output_tokens?: number | null
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
  } | null | undefined,
  meta?: { responseModel?: string; providerRequestId?: string },
): RawUsageObservation {
  if (!usage || typeof usage !== 'object') {
    return {
      protocol: 'anthropic',
      source: 'missing',
      responseModel: meta?.responseModel,
      providerRequestId: meta?.providerRequestId,
      input: absentCounter(),
      output: absentCounter(),
      cacheRead: absentCounter(),
      cacheWrite: absentCounter(),
      providerCacheMiss: absentCounter(),
      reasoning: absentCounter(),
    }
  }
  return {
    protocol: 'anthropic',
    source: 'provider_reported',
    responseModel: meta?.responseModel,
    providerRequestId: meta?.providerRequestId,
    input: observeCounter([['input_tokens', usage.input_tokens]]),
    output: observeCounter([['output_tokens', usage.output_tokens]]),
    cacheRead: observeCounter([['cache_read_input_tokens', usage.cache_read_input_tokens]]),
    cacheWrite: observeCounter([['cache_creation_input_tokens', usage.cache_creation_input_tokens]]),
    providerCacheMiss: absentCounter(),
    reasoning: absentCounter(),
  }
}

export function mergeRawAnthropicUsage(
  previous: {
    input_tokens?: number | null
    output_tokens?: number | null
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
  } | undefined,
  current: {
    input_tokens?: number | null
    output_tokens?: number | null
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
  } | null | undefined,
): {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
} | undefined {
  if (!current || typeof current !== 'object') return previous
  const merged = { ...(previous ?? {}) }
  if (typeof current.input_tokens === 'number' && Number.isFinite(current.input_tokens)) {
    merged.input_tokens = current.input_tokens
  }
  if (typeof current.output_tokens === 'number' && Number.isFinite(current.output_tokens)) {
    merged.output_tokens = current.output_tokens
  }
  if (typeof current.cache_read_input_tokens === 'number' && Number.isFinite(current.cache_read_input_tokens)) {
    merged.cache_read_input_tokens = current.cache_read_input_tokens
  }
  if (typeof current.cache_creation_input_tokens === 'number' && Number.isFinite(current.cache_creation_input_tokens)) {
    merged.cache_creation_input_tokens = current.cache_creation_input_tokens
  }
  return merged
}

function mergeCounter(
  previous: RawCounterObservation,
  current: RawCounterObservation,
): RawCounterObservation {
  return current.state !== 'absent' ? current : previous
}

export function mergeRawUsageObservation(
  previous: RawUsageObservation | undefined,
  current: RawUsageObservation | undefined,
): RawUsageObservation | undefined {
  if (!current) return previous
  if (!previous) return current
  const source =
    previous.source === 'provider_reported' || current.source === 'provider_reported'
      ? 'provider_reported'
      : 'missing'
  return {
    protocol: current.protocol,
    source,
    responseModel: current.responseModel ?? previous.responseModel,
    providerRequestId: current.providerRequestId ?? previous.providerRequestId,
    input: mergeCounter(previous.input, current.input),
    output: mergeCounter(previous.output, current.output),
    cacheRead: mergeCounter(previous.cacheRead, current.cacheRead),
    cacheWrite: mergeCounter(previous.cacheWrite, current.cacheWrite),
    providerCacheMiss: mergeCounter(previous.providerCacheMiss, current.providerCacheMiss),
    reasoning: mergeCounter(previous.reasoning, current.reasoning),
  }
}

export function rawOllamaUsage(
  usage: { prompt_eval_count?: number; eval_count?: number } | null | undefined,
  meta?: { responseModel?: string },
): RawUsageObservation {
  if (!usage || (usage.prompt_eval_count === undefined && usage.eval_count === undefined)) {
    return {
      protocol: 'ollama',
      source: 'missing',
      responseModel: meta?.responseModel,
      input: absentCounter(),
      output: absentCounter(),
      cacheRead: absentCounter(),
      cacheWrite: absentCounter(),
      providerCacheMiss: absentCounter(),
      reasoning: absentCounter(),
    }
  }
  return {
    protocol: 'ollama',
    source: 'provider_reported',
    responseModel: meta?.responseModel,
    input: observeCounter([['prompt_eval_count', usage.prompt_eval_count]]),
    output: observeCounter([['eval_count', usage.eval_count]]),
    cacheRead: absentCounter(),
    cacheWrite: absentCounter(),
    providerCacheMiss: absentCounter(),
    reasoning: absentCounter(),
  }
}
