import { applyThinkingPreference, isThinkingDisabled } from './thinking.js'
import { bindAnthropicThinkingBlocks, normalizeAnthropicRouteKey, type AnthropicWireMessage } from './anthropic-prefix-binding.js'
import { requestContextMessages } from './request-context.js'
import { observeRequest, observeStreamRequest, anthropicUsage, anthropicUsageSnapshot, anthropicUsageFromSnapshot, parseOutputTokenLimitError, prepareRequestContext,
  type AnthropicUsageSnapshot } from './request-attempt.js'
import { mergeRawUsageObservation, rawAnthropicUsage } from './cache-diagnostics.js'
import Anthropic from '@anthropic-ai/sdk'
import type { Fetch } from '@anthropic-ai/sdk/core'
import { preserveAnthropicStreamErrors } from './anthropic-stream-error.js'
import { isAbortError } from '../utils/abort.js'
import type { LLMAdapter, LLMResponse, LLMAdapterOptions, LLMStreamChunk, LLMStreamDiagnostics } from './types.js'
import type { AnthropicThinkingReplayBlock, Message, ProviderReasoningReplay, Tool } from '../agent-context/index.js'
import { estimateTokens } from '../utils/tokens.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageDimensionsDescription, imageToolPayload, imageVersionDescription } from '../utils/multimodal-context.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
import { isFailedBrowserMessage } from '../utils/browser-failure.js'
import { applyChatExtraParams } from '../model-capabilities/overrides.js'

// SDK 0.20 retains anonymous abort listeners after successful requests. A removable
// relay prevents a long-lived agent signal from retaining every SDK stream/history.
function createRequestSignal(parent?: AbortSignal): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(parent?.reason)
  if (parent?.aborted) forwardAbort()
  else parent?.addEventListener('abort', forwardAbort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => parent?.removeEventListener('abort', forwardAbort),
  }
}

// Anthropic SDK v0.20 does not expose Tool types directly; we use a minimal inline type.
interface AnthropicTool {
  name: string
  description?: string
  input_schema: {
    type: 'object'
    properties?: Record<string, unknown>
    required?: string[]
    [key: string]: unknown
  }
}

// Content block types not exported by v0.20 but present at runtime
interface ToolResultBlock {
  is_error?: boolean
  type: 'tool_result'
  tool_use_id: string
  content: string
}

interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: unknown
}

type AnthropicContentBlock =
  | Anthropic.TextBlockParam
  | Anthropic.ImageBlockParam
  | ToolResultBlock
  | ToolUseBlock

interface AnthropicMessageParam {
  role: 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

/**
 * Anthropic-compatible gateways may expose a larger context window than the
 * provider's output parameter accepts. DeepSeek V4's Anthropic endpoint, for
 * example, rejects max_tokens above 393216. This is a wire-protocol ceiling,
 * not an engine-side Code-mode budget.
 */
const MAX_ANTHROPIC_OUTPUT_TOKENS = 393_216

function maxOutputTokensForModel(model: string): number {
  // Kimi K2.6's Anthropic-compatible endpoint advertises a 262144 output
  // ceiling even though the shared gateway accepts the larger DeepSeek
  // ceiling. Keep the limit model-specific so unbounded 100K-context turns
  // remain valid for every configured model.
  const normalized = model.trim()
  if (/^kimi[-_]k2\.6$/i.test(normalized)) return 262_144
  if (/^minimax(?:[-_]|$)/i.test(normalized)) return 32_768
  if (/^glm(?:[-_\.]|$)/i.test(normalized)) return 131_072
  return MAX_ANTHROPIC_OUTPUT_TOKENS
}

function isFixedThinkingGatewayModel(model: string): boolean {
  return /^(?:minimax|glm)(?:[-_]|$)/i.test(model.trim())
}

/**
 * MiniMax/GLM Anthropic-compatible gateways require their own thinking switch
 * even when the caller did not provide a thinking preference. They reject the
 * native Anthropic disabled object and stale reasoning_effort overrides, so
 * normalize those fields at the final wire adapter boundary.
 */
function normalizeGatewayThinking(options: LLMAdapterOptions | undefined, model: string): LLMAdapterOptions | undefined {
  if (!isFixedThinkingGatewayModel(model)) return options
  const thinkingConfig = { ...(options?.thinkingConfig ?? {}) }
  delete thinkingConfig.thinking
  delete thinkingConfig.reasoning_effort
  delete thinkingConfig.think
  thinkingConfig.enable_thinking = true
  return {
    ...(options ?? {}),
    model,
    thinkingConfig,
    reasoningEffort: undefined,
  }
}

/** Anthropic and compatible endpoints accept effort inside output_config, not
 * OpenAI's top-level reasoning_effort. Keep native output settings intact. */
function normalizeAnthropicThinking(options: LLMAdapterOptions | undefined, model: string): LLMAdapterOptions | undefined {
  const disabled = isThinkingDisabled(options)
  const normalized = normalizeGatewayThinking(applyThinkingPreference(
    disabled ? { ...options, model, thinkingEnabled: false } : options, 'anthropic', model), model)
  if (!normalized) return normalized
  const thinkingConfig = { ...(normalized.thinkingConfig ?? {}) }
  // Applying an explicit Off replaces provider thinking switches. Output format
  // is independent of that preference and must survive the replacement.
  const rawOutputConfig = thinkingConfig.output_config ?? (disabled ? options?.thinkingConfig?.output_config : undefined)
  const outputConfig = rawOutputConfig && typeof rawOutputConfig === 'object' && !Array.isArray(rawOutputConfig)
    ? { ...rawOutputConfig as Record<string, unknown> } : undefined
  // A semantic default alone does not prove an older native Claude/Qwen model
  // supports effort. DeepSeek's contract is known; other models must explicitly
  // provide native output_config or the legacy effort configuration to convert.
  const effort = disabled ? undefined : outputConfig?.effort ?? thinkingConfig.reasoning_effort
    ?? (/deepseek/i.test(model) ? normalized.reasoningEffort : undefined)
  delete thinkingConfig.reasoning_effort
  if (outputConfig) {
    if (disabled) delete outputConfig.effort
    else if (effort !== undefined) outputConfig.effort = effort
    if (Object.keys(outputConfig).length) thinkingConfig.output_config = outputConfig
    else delete thinkingConfig.output_config
  } else if (effort !== undefined) {
    thinkingConfig.output_config = { effort }
  }
  return { ...normalized, thinkingConfig: normalized.thinkingConfig != null || Object.keys(thinkingConfig).length
    ? thinkingConfig : normalized.thinkingConfig }
}

function normalizeOutputTokenLimit(value: number | undefined, fallback: number, model?: string): number {
  const candidate = Number.isFinite(value) ? Math.floor(value!) : fallback
  return Math.max(1, Math.min(model ? maxOutputTokensForModel(model) : MAX_ANTHROPIC_OUTPUT_TOKENS, candidate))
}

/**
 * Convert a single Message to Anthropic format.
 *
 * Returns null when the message must be dropped:
 *  - tool_result blocks whose tool_use_id is not in validToolUseIds
 *  - assistant tool_use blocks with missing id or name (legacy history)
 */
function messageToAnthropic(
  msg: Message,
  validToolUseIds?: Set<string>,
  validToolResultIds?: Set<string>,
  supportsVision = true,
): AnthropicMessageParam | null {
  msg = { ...msg, content: modelMessageContent(msg) }
  // Cancelled reasoning is retained for display, but this adapter has no signed
  // provider thinking block to replay. An empty assistant body is not a valid
  // substitute; resume from the task and confirmed evidence instead.
  if (msg.role === 'assistant' && msg.metadata?.partial === true && !msg.toolCall
    && typeof msg.content === 'string' && !msg.content.trim() && msg.reasoningContent?.trim()) return null
  if (!supportsVision && Array.isArray(msg.content)) msg.content = msg.content.map(part =>
    part?.type === 'image' || part?.type === 'image_url'
      ? { type: 'text', text: 'Image pixels were not sent: vision is disabled for the selected model.' } : part)
  // ── tool result → Anthropic user/tool_result ─────────────────────────────
  if (msg.role === 'tool') {
    // Drop orphaned tool_result blocks (no matching tool_use was emitted)
    if (validToolUseIds && msg.toolCallId && !validToolUseIds.has(msg.toolCallId)) {
      return null
    }
    
    let toolContent: any
    if (Array.isArray(msg.content)) {
      // 如果已经是多模态数组，直接使用
      toolContent = msg.content
    } else {
      // 尝试解析 JSON 查看是否是图片数据
      let parsed: any = null
      try {
        parsed = JSON.parse(String(msg.content))
        if (imageToolPayload(String(msg.content))) {
          const browserText = browserSnapshotImageText(parsed)
          // 如果是 smart_read 的图片 JSON 结果，转换成多模态格式
          toolContent = supportsVision ? [
            { type: 'text', text: `图片文件 ${parsed.filename} 已读取：${typeof parsed.description === 'string' ? '\n' + parsed.description.slice(0, 1024) : ''}${imageDimensionsDescription(parsed)}${imageVersionDescription(parsed.fileVersion)}${browserText ? '\n' + browserText : ''}` },
            { 
              type: 'image', 
              source: { 
                type: 'base64', 
                media_type: parsed.mimeType || 'image/png', 
                data: parsed.dataUrl.replace(/^data:.*;base64,/, '') 
              } 
            }
          ] : `Image pixels were not sent: vision is disabled for the selected model.${imageDimensionsDescription(parsed)}${imageVersionDescription(parsed.fileVersion)}${browserText ? '\n' + browserText : ''}`
        } else if (parsed.dataUrlStripped) {
          toolContent = parsed.hasDataUrl === false
            ? `图片文件 ${parsed.filename || 'image'} 已读取，但图像内容未写入上下文。需要像素级检查时请改用较小图片。`
            : `图片文件 ${parsed.filename || 'image'} 没有保留图像内容；无法确认此前是否发送。需要像素检查时重新读取。`
        } else if (typeof parsed?.dataUrl === 'string') {
          toolContent = 'Image pixels were not sent: the native image payload is invalid or exceeds the byte limit.'
        } else {
          toolContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
        }
      } catch {
        // 不是 JSON，直接使用原内容
        toolContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
      }
    }
    
    // 如果是多模态数组，需要把它包装在 tool_result 中
    let finalContent: AnthropicContentBlock[]
    if (Array.isArray(toolContent)) {
      // 对于多模态内容，Anthropic 的 tool_result 接受数组
      finalContent = [{
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? '',
        ...(isFailedBrowserMessage(msg) ? { is_error: true } : {}),
        content: toolContent as any,
      }]
    } else {
      finalContent = [{
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? '',
        ...(isFailedBrowserMessage(msg) ? { is_error: true } : {}),
        content: toolContent,
      }]
    }
    
    return {
      role: 'user',
      content: finalContent,
    }
  }

  // ── assistant with tool_call → Anthropic assistant/tool_use ──────────────
  if (msg.role === 'assistant' && msg.toolCall) {
    const id   = msg.toolCall.id
    const name = msg.toolCall.name

    const blocks: AnthropicContentBlock[] = []
    let fallbackContent = msg.content || ''

    // Guard: skip tool_use block if id or name is missing (old DB records)
    // Also skip if it has no corresponding tool_result (orphaned tool_call)
    if (id && name && validToolResultIds && validToolResultIds.has(id)) {
      if (msg.content) {
        blocks.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) })
      }
      blocks.push({ type: 'tool_use', id, name, input: msg.toolCall.args })
      // Register this id so downstream tool_result blocks are not dropped
      validToolUseIds?.add(id)
    } else {
      // If orphaned, append the intended tool call to the content so context isn't lost
      if (name && !fallbackContent.includes(name)) {
        const argsStr = JSON.stringify(msg.toolCall.args || {})
        fallbackContent += `\n[Intended to call tool: ${name} with args: ${argsStr}, but was interrupted]`
      }
      if (fallbackContent) {
        blocks.push({ type: 'text', text: typeof fallbackContent === 'string' ? fallbackContent : JSON.stringify(fallbackContent) })
      }
    }

    // If no blocks at all, return a plain text assistant message
    if (blocks.length === 0) {
      return { role: 'assistant', content: '(no content)' }
    }
    return { role: 'assistant', content: blocks }
  }

  // Anthropic has no system role inside messages. Compacted history belongs
  // in the conversation, without replacing the request's system prompt.
  if (msg.role === 'system') {
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
    return { role: 'user', content: `[Historical context]\n${content}` }
  }

  return {
    role: msg.role as 'user' | 'assistant',
    content: Array.isArray(msg.content) ? msg.content.map(part => {
      if (part?.type !== 'image_url' || typeof part.image_url?.url !== 'string') return part
      const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(part.image_url.url)
      return match ? { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } }
        : { type: 'image', source: { type: 'url', url: part.image_url.url } }
    }) : msg.content,
  }
}

/**
 * Merge adjacent same-role messages to satisfy Anthropic's strict
 * user/assistant alternation requirement.
 */
function mergeAdjacentRoles(msgs: AnthropicMessageParam[]): AnthropicMessageParam[] {
  const merged: AnthropicMessageParam[] = []
  for (const msg of msgs) {
    const prev = merged[merged.length - 1]
    if (prev && prev.role === msg.role) {
      // Combine content
      const prevBlocks = Array.isArray(prev.content)
        ? prev.content
        : [{ type: 'text' as const, text: prev.content as string }]
      const currBlocks = Array.isArray(msg.content)
        ? msg.content
        : [{ type: 'text' as const, text: msg.content as string }]
      prev.content = [...prevBlocks, ...currBlocks]
    } else {
      merged.push({ ...msg, content: msg.content })
    }
  }
  return merged
}

function toolToAnthropic(tool: Tool): AnthropicTool {
  const { type: _ignored, ...restParams } = tool.parameters
  return {
    name: tool.name,
    description: tool.description,
    input_schema: {
      ...restParams,
      type: 'object',
    },
  }
}

const MAX_CACHE_CONTROL_UNSUPPORTED_ROUTES = 256
const cacheControlUnsupportedRoutes = new Set<string>()
const EPHEMERAL_CACHE_CONTROL = { type: 'ephemeral' as const }
const REQUEST_CONTEXT_PREFIX = '[Current runtime context]\n'

function anthropicRouteKey(baseURL: string | undefined, model: string): string {
  return normalizeAnthropicRouteKey(baseURL, model)
}

function isThinkingEnabledConfig(thinkingConfig?: Record<string, unknown> | null): boolean {
  const thinking = thinkingConfig?.thinking as { type?: unknown } | undefined
  return thinking?.type === 'enabled'
}

/**
 * Anthropic requires `max_tokens > thinking.budget_tokens` and `budget_tokens >= 1024`
 * whenever native extended thinking (`thinking: { type: 'enabled' }`) is active.
 */
export function reconcileAnthropicThinkingBudget(
  params: Record<string, unknown>,
  fallbackTemperature?: number,
): void {
  const thinking = params['thinking'] as { type?: unknown; budget_tokens?: unknown } | undefined
  if (!thinking || thinking.type !== 'enabled' || typeof thinking.budget_tokens !== 'number') return
  const maxTokens = typeof params['max_tokens'] === 'number' && Number.isFinite(params['max_tokens'])
    ? Math.floor(params['max_tokens'])
    : undefined
  if (maxTokens === undefined) return
  if (maxTokens <= 1024) {
    delete params['thinking']
    if (fallbackTemperature !== undefined) {
      params['temperature'] = fallbackTemperature
    }
    return
  }
  if (thinking.budget_tokens >= maxTokens) {
    const reserve = maxTokens >= 2048
      ? Math.min(1024, Math.floor(maxTokens / 4))
      : Math.min(256, maxTokens - 1024)
    const clampedBudget = Math.max(1024, maxTokens - reserve)
    params['thinking'] = { ...thinking, budget_tokens: clampedBudget }
  }
}

function buildAnthropicPrefixEntries(
  messages: Message[],
  requestContext: string | undefined,
  supportsVision: boolean,
): Array<{ source: Message; wire: AnthropicWireMessage }> {
  const validToolUseIds = new Set<string>()
  const validToolResultIds = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'tool' && msg.toolCallId) {
      validToolResultIds.add(msg.toolCallId)
    }
  }
  const entries: Array<{ source: Message; wire: AnthropicWireMessage }> = []
  for (const m of requestContextMessages(messages, requestContext)) {
    const wire = messageToAnthropic(m, validToolUseIds, validToolResultIds, supportsVision)
    if (wire !== null) {
      entries.push({ source: m, wire: wire as unknown as AnthropicWireMessage })
    }
  }
  return entries
}

function isCacheControlUnsupportedRoute(baseURL: string | undefined, model: string): boolean {
  return cacheControlUnsupportedRoutes.has(anthropicRouteKey(baseURL, model))
}

function rememberCacheControlUnsupportedRoute(baseURL: string | undefined, model: string): void {
  const key = anthropicRouteKey(baseURL, model)
  if (cacheControlUnsupportedRoutes.has(key)) return
  if (cacheControlUnsupportedRoutes.size >= MAX_CACHE_CONTROL_UNSUPPORTED_ROUTES) {
    const oldest = cacheControlUnsupportedRoutes.values().next().value
    if (oldest !== undefined) cacheControlUnsupportedRoutes.delete(oldest)
  }
  cacheControlUnsupportedRoutes.add(key)
}

function isRequestContextBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false
  const record = block as { type?: unknown; text?: unknown }
  return record.type === 'text' && typeof record.text === 'string' && record.text.startsWith(REQUEST_CONTEXT_PREFIX)
}

function canAttachCacheControlToBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false
  const record = block as { type?: unknown; text?: unknown }
  if (record.type === 'text') return typeof record.text === 'string' && record.text.length > 0
  return record.type === 'tool_result' || record.type === 'tool_use' || record.type === 'image' || record.type === 'document'
}

function attachMessageCacheBreakpoint(messages: AnthropicMessageParam[]): AnthropicMessageParam[] {
  if (!messages.length) return messages
  for (let msgIdx = messages.length - 1; msgIdx >= 0; msgIdx--) {
    const msg = messages[msgIdx]
    const isLast = msgIdx === messages.length - 1
    if (typeof msg.content === 'string') {
      if (isLast && msg.role === 'user' && msg.content.startsWith(REQUEST_CONTEXT_PREFIX)) continue
      if (!msg.content.length) continue
      const next = messages.slice()
      next[msgIdx] = {
        ...msg,
        content: [{ type: 'text', text: msg.content, cache_control: EPHEMERAL_CACHE_CONTROL } as AnthropicContentBlock],
      }
      return next
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const endIndex = isLast && msg.role === 'user' && isRequestContextBlock(msg.content[msg.content.length - 1])
        ? msg.content.length - 2
        : msg.content.length - 1
      for (let blockIdx = endIndex; blockIdx >= 0; blockIdx--) {
        const block = msg.content[blockIdx]
        if (!canAttachCacheControlToBlock(block)) continue
        const blocks = msg.content.slice()
        blocks[blockIdx] = { ...(block as unknown as Record<string, unknown>), cache_control: EPHEMERAL_CACHE_CONTROL } as unknown as AnthropicContentBlock
        const next = messages.slice()
        next[msgIdx] = { ...msg, content: blocks }
        return next
      }
    }
  }
  return messages
}

function applyAnthropicCacheControl(params: Record<string, unknown>): { params: Record<string, unknown>; applied: boolean } {
  const next: Record<string, unknown> = { ...params }
  let applied = false

  if (typeof next.system === 'string' && next.system.length > 0) {
    next.system = [{ type: 'text', text: next.system, cache_control: EPHEMERAL_CACHE_CONTROL }]
    applied = true
  } else if (Array.isArray(next.system) && next.system.length > 0) {
    const blocks = next.system.slice()
    const lastIdx = blocks.length - 1
    const last = blocks[lastIdx]
    if (last && typeof last === 'object' && !('cache_control' in last)) {
      blocks[lastIdx] = { ...(last as Record<string, unknown>), cache_control: EPHEMERAL_CACHE_CONTROL }
      next.system = blocks
      applied = true
    }
  }

  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const tools = next.tools.slice()
    const lastIdx = tools.length - 1
    const last = tools[lastIdx]
    if (last && typeof last === 'object' && !('cache_control' in last)) {
      tools[lastIdx] = { ...(last as Record<string, unknown>), cache_control: EPHEMERAL_CACHE_CONTROL }
      next.tools = tools
      applied = true
    }
  }

  if (Array.isArray(next.messages) && next.messages.length > 0) {
    const withBreakpoint = attachMessageCacheBreakpoint(next.messages as AnthropicMessageParam[])
    if (withBreakpoint !== next.messages) {
      next.messages = withBreakpoint
      applied = true
    }
  }

  return { params: next, applied }
}

function isCacheControlRejectionError(error: unknown): boolean {
  const err = error as {
    status?: number
    message?: string
    error?: { message?: string; type?: string }
    response?: { status?: number; data?: { error?: { message?: string; type?: string } } }
  } | undefined
  const status = err?.status ?? err?.response?.status
  if (status !== 400 && status !== 422) return false
  const message = err?.error?.message ?? err?.response?.data?.error?.message ?? err?.message ?? ''
  if (/cache_control|ephemeral/i.test(message)) return true
  if (/\bsystem\b/i.test(message) && /string|array|invalid|type|unsupported|expected/i.test(message)) return true
  return false
}

export class AnthropicAdapter implements LLMAdapter {
  readonly provider = 'anthropic'
  private client: Anthropic

  constructor(readonly model: string = 'claude-3-5-sonnet-20241022', apiKey?: string, baseURL?: string, defaultHeaders?: Record<string, string>, private readonly supportsVision = true) {
    const hasCustomHeaders = Boolean(defaultHeaders && Object.keys(defaultHeaders).length > 0)
    const hasTokenAuth = Boolean(defaultHeaders && Object.keys(defaultHeaders).some(k => k.toLowerCase() === 'x-access-token'))
    const headersOnlyAuth = !apiKey && hasCustomHeaders
    const stripDefaultAuth = hasTokenAuth || headersOnlyAuth
    this.client = new Anthropic({
      apiKey: headersOnlyAuth ? 'headers-only-placeholder' : (apiKey || process.env.ANTHROPIC_API_KEY),
      maxRetries: 0,
      baseURL: baseURL || process.env.ANTHROPIC_BASE_URL,
      // X-Access-Token 或仅自定义请求头鉴权：通过自定义 fetch 移除 SDK 自动生成的
      // X-API-Key / Authorization 头，并手动注入全部自定义头，避免上游报鉴权冲突。
      ...(defaultHeaders && !stripDefaultAuth ? { defaultHeaders } : {}),
      // SDK 0.20 declares node-fetch response extras; its stream parser uses
      // only the standard fetch surface provided by this native transport.
      fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (stripDefaultAuth) {
          headers.delete('X-API-Key')
          headers.delete('Authorization')
          for (const [key, value] of Object.entries(defaultHeaders!)) headers.set(key, value)
        }
        const response = await globalThis.fetch(url as RequestInfo | URL, { ...init, headers })
        return preserveAnthropicStreamErrors(response, init?.signal)
      }) as unknown as Fetch,
    })
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    const requestedModel = options?.model ?? this.model
    options = normalizeAnthropicThinking(options, requestedModel)
    const model = options?.model ?? this.model
    const baseUrl = (this.client as { baseURL?: string }).baseURL
    const route = anthropicRouteKey(baseUrl, model)
    const toolsParam = options?.tools && options.tools.length > 0
      ? options.tools.map(toolToAnthropic)
      : undefined
    const thinkingRequested = isThinkingEnabledConfig(options?.thinkingConfig)
    const entries = buildAnthropicPrefixEntries(messages, options?.requestContext, this.supportsVision)
    const bound = bindAnthropicThinkingBlocks(
      entries,
      { route, system: options?.systemPrompt, tools: toolsParam },
      { thinkingEnabled: thinkingRequested },
    )
    const anthropicMessages = bound.messages as unknown as AnthropicMessageParam[]

    // Debug: log what we're sending to Anthropic
    if (process.env.DEBUG_ANTHROPIC === '1') {
      console.log('[anthropic] message count:', anthropicMessages.length)
    }

    const requestedMaxTokens = options?.maxTokens
      ?? (options?.unboundedOutput
        // Anthropic-compatible DeepSeek V4 gateways require a positive
        // max_tokens field. Keep this at the wire maximum instead of using
        // the estimated remaining context, which can silently become 400
        // near a full context window. Context admission/compaction belongs to
        // the agent loop; this is only the provider protocol ceiling.
        ? MAX_ANTHROPIC_OUTPUT_TOKENS
        : 4096)
    const explicitBounded = options?.unboundedOutput === false && options?.maxTokens !== undefined
    const maxTokens = normalizeOutputTokenLimit(requestedMaxTokens, MAX_ANTHROPIC_OUTPUT_TOKENS, explicitBounded ? undefined : model)
    const params: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      messages: anthropicMessages,
      system: options?.systemPrompt,
    }

    if (options?.thinkingConfig) {
      Object.assign(params, options.thinkingConfig)
      if (bound.strippedActiveToolTurnThinking && thinkingRequested) {
        delete params['thinking']
      }
    }
    if (options?.temperature !== undefined) {
      // Native extended thinking requires temperature=1; compatible gateways
      // using enable_thinking retain their own requested sampling preference.
      const thinking = params['thinking'] as { type?: string } | undefined
      params['temperature'] = thinking?.type === 'enabled' ? 1 : options.temperature
    }

    if (toolsParam) {
      params['tools'] = toolsParam
    }
    applyChatExtraParams(params, options?.extraParams)
    reconcileAnthropicThinkingBudget(params, options?.temperature)
    const cached = !isCacheControlUnsupportedRoute(baseUrl, model)
      ? applyAnthropicCacheControl(params)
      : { params, applied: false }
    const initialParams = cached.params

    type CreateFn = (p: Record<string, unknown>, requestOptions: { signal?: AbortSignal }) => Promise<{
      content: Array<{
        type: string
        text?: string
        thinking?: string
        reasoning?: string
        reasoning_content?: string
        id?: string
        name?: string
        input?: unknown
        [key: string]: unknown
      }>
      usage: {
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      }
      stop_reason: string | null
    }>
    const baseRequestContext = prepareRequestContext(options, initialParams, Number(initialParams.max_tokens))
    if (options?.contextWindow && Number.isFinite(options.contextWindow)) {
      initialParams.max_tokens = baseRequestContext.maxTokens
      reconcileAnthropicThinkingBudget(initialParams, options?.temperature)
    }
    const requestSignal = createRequestSignal(options?.signal)
    let response: Awaited<ReturnType<CreateFn>> | undefined
    try {
      let currentParams = { ...initialParams }
      let cacheControlActive = cached.applied
      let clampedOutputTokens = false
      let currentRequestContext = baseRequestContext
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          response = await observeRequest(
            () => (this.client.messages.create as unknown as CreateFn)(currentParams, { signal: requestSignal.signal }),
            currentRequestContext,
            this.provider,
            String(currentParams.model),
            value => anthropicUsage(value.usage),
            {
              wire: {
                protocol: 'anthropic',
                provider: this.provider,
                model: String(currentParams.model),
                baseUrl,
                stream: false,
                wireParams: currentParams,
              },
              getRawUsage: value => {
                const v = value as { id?: string; model?: string; usage?: Parameters<typeof rawAnthropicUsage>[0] }
                return rawAnthropicUsage(v.usage, { responseModel: v.model, providerRequestId: v.id })
              },
            },
          )
          break
        } catch (error) {
          if (options?.signal?.aborted || isAbortError(error, options?.signal)) throw error
          if (cacheControlActive && isCacheControlRejectionError(error)) {
            cacheControlActive = false
            rememberCacheControlUnsupportedRoute(baseUrl, String(currentParams.model))
            currentParams = { ...params, max_tokens: currentParams.max_tokens }
            currentRequestContext = prepareRequestContext(options, currentParams, Number(currentParams.max_tokens))
            if (options?.contextWindow && Number.isFinite(options.contextWindow)) currentParams.max_tokens = currentRequestContext.maxTokens
            reconcileAnthropicThinkingBudget(currentParams, options?.temperature)
            continue
          }
          if (!clampedOutputTokens) {
            const limit = parseOutputTokenLimitError(error, Number(currentParams.max_tokens))
            if (limit !== undefined) {
              clampedOutputTokens = true
              currentParams = { ...currentParams, max_tokens: limit }
              reconcileAnthropicThinkingBudget(currentParams, options?.temperature)
              currentRequestContext = { ...currentRequestContext, maxTokens: limit }
              continue
            }
          }
          throw error
        }
      }
    } finally { requestSignal.dispose() }
    if (!response) throw new Error('Anthropic request completed without a response')

    let content = ''
    let reasoningContent = ''
    const toolCalls: LLMResponse['toolCalls'] = []
    const replayBlocks: AnthropicThinkingReplayBlock[] = []

    for (const block of response.content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        content += block.text
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id ?? '',
          name: block.name ?? '',
          args: block.input as Record<string, unknown>,
        })
      } else if (
        block.type === 'thinking'
        || block.type === 'redacted_thinking'
        || block.type === 'reasoning'
        || block.type === 'reasoning_content'
        || (options?.responseThinkingField && block.type === options.responseThinkingField)
      ) {
        if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature.length > 0) {
          replayBlocks.push({
            type: 'thinking',
            thinking: typeof block.thinking === 'string' ? block.thinking : '',
            signature: block.signature,
          })
        } else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.length > 0) {
          replayBlocks.push({
            type: 'redacted_thinking',
            data: block.data,
          })
        }
        // Different Anthropic-compatible gateways use different names for the
        // hidden block. Keep it diagnostic-only; utility callers must never
        // expose reasoning as the generated visible text.
        const field = options?.responseThinkingField && block.type === options.responseThinkingField
          ? options.responseThinkingField
          : block.type === 'reasoning_content'
            ? 'reasoning_content'
            : block.type === 'reasoning'
              ? 'reasoning'
              : 'thinking'
        const hidden = block[field]
        if (typeof hidden === 'string') reasoningContent += hidden
      }
    }

    const usage = anthropicUsage(response.usage)
    const providerReasoning: ProviderReasoningReplay | undefined = replayBlocks.length > 0
      ? { protocol: 'anthropic', route, prefixDigest: bound.finalPrefixDigest, blocks: replayBlocks }
      : undefined

    return {
      content,
      reasoningContent: reasoningContent || undefined,
      ...(providerReasoning ? { providerReasoning } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      promptTokens: usage?.promptTokens ?? 0,
      completionTokens: usage?.completionTokens ?? response.usage.output_tokens,
      finishReason: response.stop_reason === 'tool_use' ? 'tool_calls' :
                    response.stop_reason === 'max_tokens' ? 'length' : 'stop',
      model: (response as any).model,
      ...(usage?.cacheHitTokens !== undefined ? { cacheHitTokens: usage.cacheHitTokens } : {}),
      ...(usage?.cacheMissTokens !== undefined ? { cacheMissTokens: usage.cacheMissTokens } : {}),
    }
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    const requestedModel = options?.model ?? this.model
    options = normalizeAnthropicThinking(options, requestedModel)
    const model = options?.model ?? this.model
    const baseUrl = (this.client as { baseURL?: string }).baseURL
    const route = anthropicRouteKey(baseUrl, model)
    const toolsParam = options?.tools && options.tools.length > 0
      ? options.tools.map(toolToAnthropic)
      : undefined
    const thinkingRequested = isThinkingEnabledConfig(options?.thinkingConfig)
    const entries = buildAnthropicPrefixEntries(messages, options?.requestContext, this.supportsVision)
    const bound = bindAnthropicThinkingBlocks(
      entries,
      { route, system: options?.systemPrompt, tools: toolsParam },
      { thinkingEnabled: thinkingRequested },
    )
    const anthropicMessages = bound.messages as unknown as AnthropicMessageParam[]

    const requestedStreamMaxTokens = options?.maxTokens
      ?? (options?.unboundedOutput
        ? MAX_ANTHROPIC_OUTPUT_TOKENS
        : 4096)
    const explicitBounded = options?.unboundedOutput === false && options?.maxTokens !== undefined
    const streamMaxTokens = normalizeOutputTokenLimit(requestedStreamMaxTokens, MAX_ANTHROPIC_OUTPUT_TOKENS, explicitBounded ? undefined : model)
    const streamParams: Record<string, unknown> = {
      model,
      max_tokens: streamMaxTokens,
      messages: anthropicMessages,
      system: options?.systemPrompt,
    }

    if (options?.thinkingConfig) {
      Object.assign(streamParams, options.thinkingConfig)
      if (bound.strippedActiveToolTurnThinking && thinkingRequested) {
        delete streamParams['thinking']
      }
    }
    if (options?.temperature !== undefined) {
      const thinking = streamParams['thinking'] as { type?: string } | undefined
      streamParams['temperature'] = thinking?.type === 'enabled' ? 1 : options.temperature
    }

    if (toolsParam) {
      streamParams['tools'] = toolsParam
    }
    applyChatExtraParams(streamParams, options?.extraParams)
    reconcileAnthropicThinkingBudget(streamParams, options?.temperature)
    const cachedStream = !isCacheControlUnsupportedRoute(baseUrl, model)
      ? applyAnthropicCacheControl(streamParams)
      : { params: streamParams, applied: false }
    const initialStreamParams = cachedStream.params

    type ContentBlock = {
      type: string; text?: string; thinking?: string; reasoning?: string; reasoning_content?: string
      id?: string; name?: string; input?: unknown; [key: string]: unknown
    }
    type Usage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
    type StreamEvent = {
      type: string; index?: number; content_block?: ContentBlock
      delta?: ContentBlock & { partial_json?: string; stop_reason?: string | null }
      message?: { content?: ContentBlock[]; usage?: Usage }; usage?: Usage
    }
    type Stream = AsyncIterable<StreamEvent> & {
      abort(): void
      on?(name: 'streamEvent', listener: (event: StreamEvent) => void): unknown
      on?(name: 'error', listener: (error: unknown) => void): unknown
      off?(name: 'streamEvent', listener: (event: StreamEvent) => void): unknown
      off?(name: 'error', listener: (error: unknown) => void): unknown
      finalMessage(): Promise<{ content?: ContentBlock[]; usage: Usage; model: string; stop_reason: string | null }>
    }
    type BlockState = {
      type: string; content: string; reasoning: string
      signature: string; redactedData: string
      tool?: { id: string; name: string; input?: unknown; args: string; emitted: boolean }
    }
    const blocks = new Map<number, BlockState>()
    const streamDiagnostics: LLMStreamDiagnostics = {
      schemaVersion: 1, protocol: 'anthropic', rawStopReason: null,
      eventTypes: {}, blockTypes: {}, deltaTypes: {}, finalBlockTypes: {},
    }
    // Protocol labels can also be supplied by an untrusted gateway. Store only
    // known labels, folding every unknown value into one bounded counter.
    const countType = (counts: Record<string, number>, value: string, known: readonly string[]) => {
      const key = known.includes(value) ? value : 'other'
      counts[key] = Math.min(Number.MAX_SAFE_INTEGER, (counts[key] ?? 0) + 1)
    }
    const eventTypes = ['message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'ping', 'error']
    const blockTypes = ['text', 'tool_use', 'thinking', 'reasoning', 'reasoning_content', 'redacted_thinking', 'custom_reasoning']
    const deltaTypes = ['text_delta', 'input_json_delta', 'thinking_delta', 'reasoning_delta', 'reasoning_content_delta', 'signature_delta', 'custom_reasoning_delta']
    const customThinkingKind = options?.responseThinkingField?.replace(/_delta$/, '')
    const countBlock = (counts: Record<string, number>, type: string) => countType(counts,
      type === customThinkingKind ? 'custom_reasoning' : type, blockTypes)
    const startSnapshots = new WeakMap<StreamEvent, StreamEvent>()
    // SDK 0.20 mutates block-start objects while accumulating later deltas.
    // Capture them synchronously before its async iterator can see the final text.
    const snapshotStart = (event: StreamEvent) => {
      if (event.type === 'content_block_start' || event.type === 'message_start') {
        startSnapshots.set(event, structuredClone(event))
      }
    }
    const hiddenText = (block: ContentBlock): string => {
      const kind = block.type.replace(/_delta$/, '')
      if (kind === 'redacted_thinking') return ''
      const custom = options?.responseThinkingField
      const customKind = custom?.replace(/_delta$/, '')
      if (!['thinking', 'reasoning', 'reasoning_content'].includes(kind) && kind !== customKind) return ''
      // Legacy configurations may name either the block field or its delta event.
      const value = (custom && kind === customKind ? block[custom] ?? block[customKind!] : undefined)
        ?? block.thinking ?? block.reasoning_content ?? block.reasoning
      return typeof value === 'string' ? value : ''
    }
    const suffix = (current: string, snapshot: string): string => {
      if (snapshot.startsWith(current)) return snapshot.slice(current.length)
      // Older SDKs do not accumulate every newer block type in finalMessage().
      if (current.startsWith(snapshot)) return ''
      throw Object.assign(new Error('Anthropic content snapshot conflicts with streamed content'), { code: 'INVALID_STREAM', retryable: false })
    }
    function* acceptBlock(index: number, block: ContentBlock): Generator<LLMStreamChunk> {
      let state = blocks.get(index)
      if (!state) {
        state = { type: block.type, content: '', reasoning: '', signature: '', redactedData: '' }
        blocks.set(index, state)
      }
      if (state.type !== block.type) throw Object.assign(new Error('Anthropic content block changed type'), { code: 'INVALID_STREAM', retryable: false })
      if (block.type === 'text' && typeof block.text === 'string') {
        const missing = suffix(state.content, block.text)
        if (missing) { state.content += missing; yield { content: missing, done: false } }
      } else if (block.type === 'tool_use') {
        state.tool ??= { id: block.id ?? '', name: block.name ?? '', input: block.input, args: '', emitted: false }
        state.tool.id ||= block.id ?? ''
        state.tool.name ||= block.name ?? ''
        if (state.tool.input === undefined) state.tool.input = block.input
      } else {
        if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature.length > 0) {
          state.signature = block.signature
        } else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.length > 0) {
          state.redactedData = block.data
        }
        const missing = suffix(state.reasoning, hiddenText(block))
        if (missing) { state.reasoning += missing; yield { reasoningContent: missing, done: false } }
      }
    }
    function* finishTool(index: number): Generator<LLMStreamChunk> {
      const tool = blocks.get(index)?.tool
      if (!tool || tool.emitted) return
      if (!tool.id || !tool.name) throw Object.assign(new Error('Anthropic tool block is missing its id or name'), { code: 'INVALID_STREAM', retryable: false })
      tool.emitted = true
      yield { content: '', done: false, toolCalls: [{ id: tool.id, name: tool.name,
        args: tool.args || JSON.stringify(tool.input ?? {}), index }] }
    }

    const baseRequestContext = prepareRequestContext(options, initialStreamParams, Number(initialStreamParams.max_tokens))
    if (options?.contextWindow && Number.isFinite(options.contextWindow)) {
      initialStreamParams.max_tokens = baseRequestContext.maxTokens
      reconcileAnthropicThinkingBudget(initialStreamParams, options?.temperature)
    }
    const requestSignal = createRequestSignal(options?.signal)
    let currentParams = { ...initialStreamParams }
    let cacheControlActive = cachedStream.applied
    let clampedOutputTokens = false
    let currentRequestContext = baseRequestContext
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        blocks.clear()
        streamDiagnostics.rawStopReason = null
        streamDiagnostics.eventTypes = {}
        streamDiagnostics.blockTypes = {}
        streamDiagnostics.deltaTypes = {}
        streamDiagnostics.finalBlockTypes = {}
        let stream: Stream | undefined
        let streamFailure: unknown
        const captureFailure = (error: unknown) => { streamFailure = error }
        let usageSnapshot: AnthropicUsageSnapshot | undefined
        let emitted = false
        try {
          const observed = await observeStreamRequest(async () => {
            stream = (this.client.messages as unknown as {
              stream(params: Record<string, unknown>, requestOptions: { signal?: AbortSignal }): Stream
            }).stream(currentParams, { signal: requestSignal.signal })
            stream.on?.('streamEvent', snapshotStart)
            stream.on?.('error', captureFailure)
            const sdkStream = stream
            // SDK 0.20 can finish its iterator after queued events while discarding
            // an already emitted error. Drain delivered usage/content, then retain
            // the terminal cause rather than replacing it with INCOMPLETE_STREAM.
            return (async function* () {
              for await (const event of sdkStream) yield event
              if (streamFailure !== undefined) throw streamFailure
            })()
          }, currentRequestContext, this.provider, String(currentParams.model),
          originalEvent => {
            // SDK 0.20 only updates output_tokens in finalMessage().usage. Read the
            // actual events, including gateway input/cache corrections, and preserve
            // absent fields independently instead of reusing its stale final snapshot.
            const event = startSnapshots.get(originalEvent) ?? originalEvent
            usageSnapshot = anthropicUsageSnapshot(event.type === 'message_start' ? event.message?.usage : event.usage, usageSnapshot)
            return anthropicUsageFromSnapshot(usageSnapshot)
          },
          event => event.type === 'message_stop', {
            wire: {
              protocol: 'anthropic',
              provider: this.provider,
              model: String(currentParams.model),
              baseUrl: (this.client as { baseURL?: string }).baseURL,
              stream: true,
              wireParams: currentParams,
            },
            getRawUsage: (originalEvent, previous) => {
              const event = startSnapshots.get(originalEvent) ?? originalEvent
              if (event.type === 'message_start') {
                const msg = event.message as {
                  id?: string
                  model?: string
                  usage?: Parameters<typeof rawAnthropicUsage>[0]
                } | undefined
                return mergeRawUsageObservation(
                  previous,
                  rawAnthropicUsage(msg?.usage, {
                    responseModel: msg?.model,
                    providerRequestId: msg?.id,
                  }),
                )
              }
              if (event.usage) {
                return mergeRawUsageObservation(previous, rawAnthropicUsage(event.usage))
              }
              return previous
            },
          })
          for await (const originalEvent of observed) {
            const event = startSnapshots.get(originalEvent) ?? originalEvent
            countType(streamDiagnostics.eventTypes, event.type, eventTypes)
            if (event.type === 'message_start') {
              for (const block of event.message?.content ?? []) countBlock(streamDiagnostics.blockTypes, block.type)
            } else if (event.type === 'content_block_start' && event.content_block) {
              countBlock(streamDiagnostics.blockTypes, event.content_block.type)
            } else if (event.type === 'content_block_delta' && event.delta) {
              const type = event.delta.type
              countType(streamDiagnostics.deltaTypes,
                type.replace(/_delta$/, '') === customThinkingKind ? 'custom_reasoning_delta' : type, deltaTypes)
            }
            const rawUsage = event.type === 'message_start' ? event.message?.usage : event.usage
            if (rawUsage && usageSnapshot) {
              const usage = anthropicUsageFromSnapshot(usageSnapshot)!
              // Only reported fields reach ReAct. In particular, an absent input
              // must not replace its estimate with a fabricated zero on interruption.
              emitted = true
              yield { done: false,
                ...(usageSnapshot.input_tokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
                ...(usageSnapshot.output_tokens !== undefined ? { completionTokens: usage.completionTokens } : {}),
                ...(usage.cacheHitTokens !== undefined ? { cacheHitTokens: usage.cacheHitTokens } : {}),
                ...(usage.cacheMissTokens !== undefined ? { cacheMissTokens: usage.cacheMissTokens } : {}),
              }
            }
            if (event.type === 'message_start') {
              for (const [index, block] of (event.message?.content ?? []).entries()) {
                for (const chunk of acceptBlock(index, block)) { emitted = true; yield chunk }
              }
            } else if (event.type === 'content_block_start' && event.content_block) {
              for (const chunk of acceptBlock(event.index ?? 0, event.content_block)) { emitted = true; yield chunk }
            } else if (event.type === 'content_block_delta' && event.delta) {
              const index = event.index ?? 0
              const delta = event.delta
              const state = blocks.get(index)
              if (!state) throw Object.assign(new Error('Anthropic content delta arrived before its block'), { code: 'INVALID_STREAM', retryable: false })
              if (delta.type === 'text_delta' && delta.text) {
                state.content += delta.text
                emitted = true
                yield { content: delta.text, done: false }
              } else if (delta.type === 'input_json_delta') {
                if (state.tool && delta.partial_json) state.tool.args += delta.partial_json
              } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
                state.signature += delta.signature
              } else {
                const reasoning = hiddenText(delta)
                if (reasoning) { state.reasoning += reasoning; emitted = true; yield { reasoningContent: reasoning, done: false } }
              }
            } else if (event.type === 'content_block_stop') {
              for (const chunk of finishTool(event.index ?? 0)) { emitted = true; yield chunk }
            }
          }

          const finalMessage = await stream!.finalMessage()
          const reason = finalMessage.stop_reason
          streamDiagnostics.rawStopReason = reason === null ? null
            : ['end_turn', 'stop_sequence', 'tool_use', 'max_tokens', 'refusal'].includes(reason)
              ? reason as Exclude<LLMStreamDiagnostics['rawStopReason'], 'other' | null> : 'other'
          for (const block of finalMessage.content ?? []) countBlock(streamDiagnostics.finalBlockTypes, block.type)
          // A missing/unknown terminal reason must not turn a truncated stream into success.
          if (!reason || !['end_turn', 'stop_sequence', 'tool_use', 'max_tokens', 'refusal'].includes(reason)) {
            throw Object.assign(new Error(`Anthropic response has no supported completion reason (${reason ?? 'missing'})`), {
              code: reason ? 'UNSUPPORTED_STOP_REASON' : 'INCOMPLETE_STREAM', retryable: !reason,
            })
          }
          for (const [index, block] of (finalMessage.content ?? []).entries()) {
            for (const chunk of acceptBlock(index, block)) { emitted = true; yield chunk }
          }
          for (const index of blocks.keys()) {
            for (const chunk of finishTool(index)) { emitted = true; yield chunk }
          }
          const replayBlocks: AnthropicThinkingReplayBlock[] = []
          for (const index of Array.from(blocks.keys()).sort((a, b) => a - b)) {
            const state = blocks.get(index)!
            if (state.type === 'thinking' && state.signature.length > 0) {
              replayBlocks.push({ type: 'thinking', thinking: state.reasoning, signature: state.signature })
            } else if (state.type === 'redacted_thinking' && state.redactedData.length > 0) {
              replayBlocks.push({ type: 'redacted_thinking', data: state.redactedData })
            }
          }
          const providerReasoning: ProviderReasoningReplay | undefined = replayBlocks.length > 0
            ? { protocol: 'anthropic', route, prefixDigest: bound.finalPrefixDigest, blocks: replayBlocks }
            : undefined
          const usage = anthropicUsageFromSnapshot(usageSnapshot)
          // A consumer may stop reading as soon as it sees done, without closing the generator.
          requestSignal.dispose()
          yield {
            done: true,
            streamDiagnostics,
            finishReason: reason === 'max_tokens' ? 'length' : reason === 'tool_use' ? 'tool_calls' : 'stop',
            ...(providerReasoning ? { providerReasoning } : {}),
            ...(usageSnapshot?.input_tokens !== undefined ? { promptTokens: usage!.promptTokens } : {}),
            ...(usageSnapshot?.output_tokens !== undefined ? { completionTokens: usage!.completionTokens } : {}),
            model: finalMessage.model,
            ...(usage?.cacheHitTokens !== undefined ? { cacheHitTokens: usage.cacheHitTokens } : {}),
            ...(usage?.cacheMissTokens !== undefined ? { cacheMissTokens: usage.cacheMissTokens } : {}),
          }
          return
        } catch (error) {
          if (options?.signal?.aborted || isAbortError(error, options?.signal)) throw error
          if (!emitted) {
            if (cacheControlActive && isCacheControlRejectionError(error)) {
              cacheControlActive = false
              rememberCacheControlUnsupportedRoute(baseUrl, String(currentParams.model))
              currentParams = { ...streamParams, max_tokens: currentParams.max_tokens }
              currentRequestContext = prepareRequestContext(options, currentParams, Number(currentParams.max_tokens))
              if (options?.contextWindow && Number.isFinite(options.contextWindow)) currentParams.max_tokens = currentRequestContext.maxTokens
              reconcileAnthropicThinkingBudget(currentParams, options?.temperature)
              continue
            }
            if (!clampedOutputTokens) {
              const limit = parseOutputTokenLimitError(error, Number(currentParams.max_tokens))
              if (limit !== undefined) {
                clampedOutputTokens = true
                currentParams = { ...currentParams, max_tokens: limit }
                reconcileAnthropicThinkingBudget(currentParams, options?.temperature)
                currentRequestContext = { ...currentRequestContext, maxTokens: limit }
                continue
              }
            }
          }
          throw error
        } finally {
          try {
            stream?.off?.('streamEvent', snapshotStart)
            stream?.off?.('error', captureFailure)
          } finally { stream?.abort() }
        }
      }
    } finally {
      requestSignal.dispose()
    }
  }

  countTokens(content: string | any[]): number {
    return estimateTokens(content)
  }
}
