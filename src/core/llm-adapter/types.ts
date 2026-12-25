import type { Message, ProviderReasoningReplay, Tool } from '../agent-context/index.js'
import type { PromptCalibrationAnchor } from '../agent-loop/token-calibration.js'

export interface LLMResponse {
  content: string
  reasoningContent?: string
  /** Provider-scoped opaque reasoning items for same-route stateless replay; never exposed to UI/logs. */
  providerReasoning?: ProviderReasoningReplay
  toolCalls?: Array<{
    id: string
    name: string
    args: Record<string, unknown>
    thoughtSignature?: string
  }>
  promptTokens: number
  completionTokens: number
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error'
  // ── DeepSeek 专有：上下文硬盘缓存 (KV Cache) 与推理模式 ─────────────
  /** DeepSeek 命中上下文缓存的 token 数（计费 0.1元/百万，原价 1/10） */
  cacheHitTokens?: number
  /** DeepSeek 未命中缓存的 token 数（按正常输入价计费） */
  cacheMissTokens?: number
  /** R1/V3 thinking 模式下 reasoning_content 实际产生的推理 token 数 */
  reasoningTokens?: number
  /** 实际使用的模型 ID */
  model?: string
  /** Effective input + output capacity of the model used for this invocation. */
  contextWindow?: number
}

/** Bounded protocol shape only; never contains provider text, arguments or headers. */
export interface LLMStreamDiagnostics {
  schemaVersion: 1
  protocol: 'anthropic'
  rawStopReason: 'end_turn' | 'stop_sequence' | 'tool_use' | 'max_tokens' | 'refusal' | 'other' | null
  eventTypes: Record<string, number>
  blockTypes: Record<string, number>
  deltaTypes: Record<string, number>
  finalBlockTypes: Record<string, number>
}

export interface LLMStreamChunk {
  /** Standalone control frame, never model output. Zero clears the pending retry. */
  capacityRetry?: 1 | 2 | 3 | 0
  content?: string
  reasoningContent?: string
  /** Provider-scoped opaque reasoning items captured from terminal frames; never exposed to UI/logs. */
  providerReasoning?: ProviderReasoningReplay
  toolCalls?: Array<{
    id?: string
    name?: string
    args?: string
    index?: number
    thoughtSignature?: string
  }>
  done: boolean
  finishReason?: 'stop' | 'tool_calls' | 'length' | 'error'
  promptTokens?: number
  completionTokens?: number
  cacheHitTokens?: number
  cacheMissTokens?: number
  reasoningTokens?: number
  model?: string
  contextWindow?: number
  streamDiagnostics?: LLMStreamDiagnostics
}

export interface RequestAttemptUsage {
  /** Observed counters are a lower bound when any provider counter is missing. */
  unknown?: boolean
  cacheWriteTokens?: number
  promptTokens: number
  completionTokens: number
  cacheHitTokens?: number
  cacheMissTokens?: number
  reasoningTokens?: number
}

/** Local final-wire observation, not provider receipt or permission state. */
export type RequestDispatchStage = 'normal' | 'finalization' | 'unknown'
export type RequestTelemetryActor = 'main' | 'subagent' | 'compaction' | 'memory_recall' | 'memory_extraction' | 'unknown'
export type RequestTelemetryKind = 'normal' | 'finalization' | 'compaction' | 'memory_recall' | 'memory_extraction' | 'unknown'

/** Non-wire attribution metadata for opt-in cache diagnostics; never sent to providers. */
export interface RequestTelemetryContext {
  rootRunId?: string
  turnId?: string
  sessionId?: string
  actor?: RequestTelemetryActor
  subagentRunId?: string
  logicalRequestId?: string
  logicalStep?: number
  requestKind?: RequestTelemetryKind
}

export type RawCounterState = 'reported_nonzero' | 'reported_zero' | 'absent'

export interface RawCounterObservation {
  state: RawCounterState
  value: number | null
  field: string | null
}

/** Provider usage captured before missing counters are defaulted to zero. */
export interface RawUsageObservation {
  protocol: 'openai-chat' | 'openai-responses' | 'anthropic' | 'ollama'
  source: 'provider_reported' | 'missing'
  responseModel?: string
  providerRequestId?: string
  input: RawCounterObservation
  output: RawCounterObservation
  cacheRead: RawCounterObservation
  cacheWrite: RawCounterObservation
  providerCacheMiss: RawCounterObservation
  reasoning: RawCounterObservation
}

interface RequestDispatchDiagnosticFields {
  availability: 'captured' | 'unavailable'
  requestStage: RequestDispatchStage
  wireMessageCount: number
  systemPromptSha256?: string
  workflowHintPresent?: boolean
  readonlyHintPresent?: boolean
}
/** Legacy records cannot prove whether the later mutation advisory was sent. */
export interface RequestDispatchDiagnosticV1 extends RequestDispatchDiagnosticFields {
  schemaVersion: 1
}
export interface RequestDispatchDiagnosticV2 extends RequestDispatchDiagnosticFields {
  schemaVersion: 2
  mutationHintPresent?: boolean
}
export type RequestDispatchDiagnostic = RequestDispatchDiagnosticV1 | RequestDispatchDiagnosticV2

export type LLMRequestAttemptEvent = {
  type: 'start'
  /** Safe hash/flags captured from the actual adapter request, with no prompt body. */
  dispatchDiagnostic?: RequestDispatchDiagnostic
  estimatedInputTokens?: number
  maxOutputTokens?: number
  requestAttemptId: string
  provider: string
  model: string
} | {
  type: 'finish'
  requestAttemptId: string
  provider: string
  model: string
  outcome: 'succeeded' | 'failed' | 'cancelled'
  /** Missing means the upstream did not report usage; it must not be billed as zero. */
  usage?: RequestAttemptUsage
}

export interface LLMAdapterOptions {
  model: string
  /**
   * Requests without an explicit output limit use the remaining context.
   * Adapters still apply the provider's own protocol and model limits.
   */
  unboundedOutput?: boolean
  /** Known context capacity for adapters whose protocol requires an output field. */
  contextWindow?: number
  maxTokens?: number
  temperature?: number
  systemPrompt?: string
  /** Fresh engine state appended after history; never a durable user turn. */
  requestContext?: string
  tools?: Tool[]
  /** Explicit user intent; kept separate from provider-specific wire parameters. */
  thinkingEnabled?: boolean
  thinkingConfig?: Record<string, unknown> | null
  responseThinkingField?: string | null
  reasoningEffort?: string
  signal?: AbortSignal
  onRequestAttempt?: (event: LLMRequestAttemptEvent) => void | Promise<void>
  /** Set by the request loop; utility requests remain unknown. Not a wire parameter. */
  requestStage?: RequestDispatchStage
  /** Non-wire attribution for opt-in cache diagnostics; never serialized to provider requests. */
  telemetryContext?: RequestTelemetryContext
  /** Rebuilt by prepareRequestContext from final wire parameters before each attempt. */
  requestDispatchDiagnostic?: RequestDispatchDiagnostic
  /** Internal estimate computed from the provider request, for shared budget reservations. */
  requestInputTokenEstimate?: number
  /**
   * Optional calibration anchor from the previous real upstream promptTokens
   * reading for the same model. Never serialized to provider wire requests.
   */
  inputCalibration?: PromptCalibrationAnchor
  // ── DeepSeek 专有可选项 ───────────────────────────────────────────────
  /** "json" 强制模型输出严格 JSON（DeepSeek JSON Mode） */
  responseFormat?: 'json' | 'text'
  /** Chat Prefix Completion：在最后一条 assistant 消息上预填的前缀文本 */
  prefix?: string
  /** stream 时是否要求服务端在最后 chunk 中带 usage（默认 true） */
  includeStreamUsage?: boolean
  /** 经过白名单校验的额外自定义对话请求参数，仅透传非结构/非凭据字段 */
  extraParams?: Record<string, unknown>
}

export interface EmbedOptions {
  model?: string
}

export interface LLMAdapter {
  readonly provider: string
  readonly model: string
  complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse>
  stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk>
  embed?(text: string | string[], options?: EmbedOptions): Promise<number[][]>
  countTokens(text: string): number
}

export interface RetryOptions {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
}

export interface FallbackConfig {
  primary: LLMAdapter
  fallbacks: LLMAdapter[]
  /** Known model-specific limits; a fallback must fit the unchanged request. */
  modelContextWindows?: Record<string, number>
}
