import type { Message } from '../../core/agent-context/types.js'
import { prepareRequestContext } from '../../core/llm-adapter/request-attempt.js'
import type {
  LLMAdapter,
  LLMAdapterOptions,
  LLMResponse,
  LLMStreamChunk,
} from '../../core/llm-adapter/types.js'
import type {
  ModelCallObservation,
  RecordedModelStep,
  ReplayActor,
} from './types.js'

const SHA256_RE = /sha256:[a-f0-9]{64}/g
const SPILL_PATH_RE = /[A-Za-z0-9_./:\\-]*\.ae[\\/]+spill[\\/]+[A-Za-z0-9._-]+/g

interface DynamicBindings {
  lastFileHash?: string
  lastSpillPath?: string
  lastSubagentRunId?: string
  lastSubagentChildSession?: string
}

function extractTextFromMessage(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content
      .map(part => (typeof part === 'object' && part !== null && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
      .join('\n')
  }
  return ''
}

function extractDynamicBindings(messages: readonly Message[]): DynamicBindings {
  const bindings: DynamicBindings = {}
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'tool' && msg.role !== 'assistant') continue
    const text = extractTextFromMessage(msg)
    if (!text) continue

    if (!bindings.lastSpillPath) {
      const spillMatches = text.match(SPILL_PATH_RE)
      if (spillMatches && spillMatches.length > 0) {
        bindings.lastSpillPath = spillMatches[spillMatches.length - 1].replaceAll('\\', '/')
      }
    }

    if (!bindings.lastFileHash) {
      const hashMatches = text.match(SHA256_RE)
      if (hashMatches && hashMatches.length > 0) {
        bindings.lastFileHash = hashMatches[hashMatches.length - 1]
      }
    }

    if (!bindings.lastSubagentRunId && text.includes('"runId"')) {
      try {
        const parsed = JSON.parse(text) as { runId?: unknown; childSessionId?: unknown }
        if (typeof parsed.runId === 'string' && parsed.runId.length > 0) {
          bindings.lastSubagentRunId = parsed.runId
        }
        if (typeof parsed.childSessionId === 'string' && parsed.childSessionId.length > 0) {
          bindings.lastSubagentChildSession = parsed.childSessionId
        }
      } catch {
        // Non-JSON tool output: ignore and continue scanning earlier messages.
      }
    }
  }
  return bindings
}

function substitutePlaceholders(raw: string, bindings: DynamicBindings): string {
  let out = raw
  if (bindings.lastFileHash) {
    out = out.replaceAll('{{LAST_FILE_HASH}}', bindings.lastFileHash)
  }
  if (bindings.lastSpillPath) {
    out = out.replaceAll('{{LAST_SPILL_PATH}}', bindings.lastSpillPath)
  }
  if (bindings.lastSubagentRunId) {
    out = out.replaceAll('{{LAST_SUBAGENT_RUN_ID}}', bindings.lastSubagentRunId)
  }
  if (bindings.lastSubagentChildSession) {
    out = out.replaceAll('{{LAST_SUBAGENT_CHILD_SESSION}}', bindings.lastSubagentChildSession)
  }
  return out
}

function applyBindingsToChunk(chunk: LLMStreamChunk, bindings: DynamicBindings): LLMStreamChunk {
  if (!chunk.toolCalls || chunk.toolCalls.length === 0) return chunk
  return {
    ...chunk,
    toolCalls: chunk.toolCalls.map(tc => ({
      ...tc,
      args: typeof tc.args === 'string' ? substitutePlaceholders(tc.args, bindings) : tc.args,
    })),
  }
}

export class ReplayStepLedger {
  private readonly steps: RecordedModelStep[]
  private readonly consumed = new Set<number>()
  private readonly observations: ModelCallObservation[] = []
  private baselineTools: Set<string> | null = null

  constructor(steps: RecordedModelStep[]) {
    this.steps = steps
  }

  nextStep(actor: ReplayActor): RecordedModelStep {
    const idx = this.steps.findIndex((step, i) => {
      if (this.consumed.has(i)) return false
      const stepActor = step.actor ?? 'any'
      return stepActor === 'any' || stepActor === actor
    })
    if (idx < 0) {
      throw new Error(
        `[session-replay] No remaining recorded model step for actor="${actor}" ` +
          `(consumed ${this.consumed.size}/${this.steps.length})`,
      )
    }
    this.consumed.add(idx)
    return this.steps[idx]
  }

  recordObservation(obs: Omit<ModelCallObservation, 'addedTools'>, toolNames: readonly string[]): void {
    let addedTools: string[] = []
    if (this.baselineTools === null && obs.actor === 'main') {
      this.baselineTools = new Set(toolNames)
    } else if (this.baselineTools !== null && obs.actor === 'main') {
      addedTools = toolNames.filter(name => !this.baselineTools!.has(name)).sort()
    }
    this.observations.push({
      ...obs,
      addedTools,
    })
  }

  drainTurnObservations(): ModelCallObservation[] {
    return this.observations.splice(0, this.observations.length)
  }

  getRemainingCount(): number {
    return this.steps.length - this.consumed.size
  }
}

export class ReplayLLMAdapter implements LLMAdapter {
  readonly provider: string
  readonly model: string
  private readonly ledger: ReplayStepLedger
  private readonly defaultContextWindow?: number
  private readonly defaultMaxTokens?: number

  constructor(opts: {
    provider: string
    model: string
    ledger: ReplayStepLedger
    contextWindow?: number
    maxTokens?: number
  }) {
    this.provider = opts.provider
    this.model = opts.model
    this.ledger = opts.ledger
    this.defaultContextWindow = opts.contextWindow
    this.defaultMaxTokens = opts.maxTokens
  }

  countTokens(text: string): number {
    return Math.ceil(text.length / 4)
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    let content = ''
    let reasoningContent = ''
    let promptTokens = 10
    let completionTokens = 5
    let finishReason: LLMResponse['finishReason'] = 'stop'
    for await (const chunk of this.stream(messages, options)) {
      if (chunk.content) content += chunk.content
      if (chunk.reasoningContent) reasoningContent += chunk.reasoningContent
      if (chunk.promptTokens !== undefined) promptTokens = chunk.promptTokens
      if (chunk.completionTokens !== undefined) completionTokens = chunk.completionTokens
      if (chunk.finishReason) finishReason = chunk.finishReason
    }
    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      promptTokens,
      completionTokens,
      finishReason,
      model: this.model,
    }
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    const rawActor = options?.telemetryContext?.actor
    const actor: ReplayActor =
      rawActor === 'subagent' ? 'subagent' : rawActor === 'compaction' ? 'compaction' : 'main'

    // Run real prepareRequestContext so fitOutputCap and token calibration execute deterministically.
    const effectiveOptions: LLMAdapterOptions = {
      ...options,
      model: options?.model ?? this.model,
      contextWindow: this.defaultContextWindow ?? options?.contextWindow,
      maxTokens: this.defaultMaxTokens ?? options?.maxTokens,
    }
    const prepared = prepareRequestContext(
      effectiveOptions,
      {
        model: effectiveOptions.model,
        system: effectiveOptions.systemPrompt,
        messages,
        tools: effectiveOptions.tools,
      },
      effectiveOptions.maxTokens,
    )

    const toolNames = (options?.tools ?? []).map(t => t.name)
    this.ledger.recordObservation(
      {
        actor,
        toolCount: toolNames.length,
        hasLoadTools: toolNames.includes('load_tools'),
        maxTokens: prepared.maxTokens ?? null,
        messageCount: messages.length,
      },
      toolNames,
    )

    const step = this.ledger.nextStep(actor)
    const chunks = step.chunks ?? []
    const bindings = extractDynamicBindings(messages)

    for (const chunk of chunks) {
      yield applyBindingsToChunk(chunk, bindings)
    }
  }
}

export class RecordingLLMAdapter implements LLMAdapter {
  readonly provider: string
  readonly model: string
  private readonly inner: LLMAdapter
  readonly recorded: RecordedModelStep[] = []

  constructor(inner: LLMAdapter) {
    this.inner = inner
    this.provider = inner.provider
    this.model = inner.model
  }

  countTokens(text: string): number {
    return this.inner.countTokens(text)
  }

  complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    return this.inner.complete(messages, options)
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    const rawActor = options?.telemetryContext?.actor
    const actor: ReplayActor =
      rawActor === 'subagent' ? 'subagent' : rawActor === 'compaction' ? 'compaction' : 'main'
    const chunks: LLMStreamChunk[] = []
    for await (const chunk of this.inner.stream(messages, options)) {
      chunks.push(chunk)
      yield chunk
    }
    this.recorded.push({
      step: this.recorded.length + 1,
      actor,
      chunks,
      capture: {
        toolCount: options?.tools?.length ?? 0,
        maxTokens: options?.maxTokens,
        messageCount: messages.length,
      },
    })
  }
}

/**
 * 离线合成 Anthropic SSE fetch：让真实的 AnthropicAdapter + anthropic-prefix-binding.ts
 * 执行完整序列化、思考签名哈希链校验与流解析，并记录线级请求中的 thinking 块数量。
 */
export function createAnthropicReplayFetch(
  ledger: ReplayStepLedger,
  allowedHost: string,
): typeof globalThis.fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsedUrl = new URL(urlStr)
    if (parsedUrl.host !== allowedHost) {
      throw new Error(`[session-replay] External network request blocked in keyless mode: ${urlStr}`)
    }

    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role?: string; content?: unknown }>
      tools?: Array<{ name?: string }>
      max_tokens?: number
      thinking?: { type?: string }
    }

    let wireThinkingBlockCount = 0
    for (const msg of body.messages ?? []) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue
      for (const block of msg.content) {
        if (
          block &&
          typeof block === 'object' &&
          ((block as { type?: unknown }).type === 'thinking' ||
            (block as { type?: unknown }).type === 'redacted_thinking')
        ) {
          wireThinkingBlockCount++
        }
      }
    }

    const toolNames = (body.tools ?? [])
      .map(t => (typeof t.name === 'string' ? t.name : ''))
      .filter(Boolean)

    ledger.recordObservation(
      {
        actor: 'main',
        toolCount: toolNames.length,
        hasLoadTools: toolNames.includes('load_tools'),
        maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : null,
        messageCount: body.messages?.length ?? 0,
        wireThinkingBlockCount,
        wireThinkingEnabled: body.thinking?.type === 'enabled',
      },
      toolNames,
    )

    const step = ledger.nextStep('main')
    const events = step.anthropicEvents ?? []
    const sseBody = events
      .map(ev => `event: ${String(ev.type ?? 'message')}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join('')

    return new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }
}
