import OpenAI from 'openai'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import type { Response as ResponsesResponse, ResponseCreateParamsNonStreaming, ResponseCreateParamsStreaming, ResponseInputImage, ResponseInputItem, ResponseInputText, ResponseStreamEvent } from 'openai/resources/responses/responses'
import type { Fetch } from 'openai/core'
import { getDefaultSecurityMode, setSecurityMode } from '../../security/policy-engine.js'
import { requestContextMessages } from './request-context.js'
import { observeRequest, observeStreamRequest, openAIUsage, openAIUsageSnapshot, openAIUsageFromSnapshot, prepareRequestContext, type OpenAIUsageSnapshot } from './request-attempt.js'
import { preserveProviderStreamErrors } from './anthropic-stream-error.js'
import { estimateTokens } from '../utils/tokens.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageDimensionsDescription, imageToolPayload, imageVersionDescription } from '../utils/multimodal-context.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
import type { Message } from '../agent-context/index.js'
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

export function messagesToResponses(messages: Message[], supportsVision = true, requestContext?: string): ResponseInputItem[] {
  const result: ResponseInputItem[] = []
  // Runtime context is an appended user-role message, but never the user's current turn.
  const currentUser = supportsVision ? -1 : messages.reduce((last, message, i) => message.role === 'user' ? i : last, -1)
  for (const [index, message] of requestContextMessages(messages, requestContext).entries()) {
    if (message.role === 'tool') {
      if (!message.toolCallId) continue
      const output = toolOutput(modelMessageContent(message), supportsVision)
      // Preserve call_id and replay order even when the result's pixels are withheld.
      result.push({ type: 'function_call_output', call_id: message.toolCallId, output } as ResponseInputItem)
      continue
    }
    if (message.role === 'user' || message.role === 'system') {
      const policy = supportsVision ? 'include' : index === currentUser ? 'reject' : 'omit'
      result.push({ role: message.role, content: contentParts(modelMessageContent(message), policy) })
      continue
    }
    if (message.role === 'assistant') {
      if (message.toolCall) {
        const call = message.toolCall
        const item = { type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) }
        result.push(item as ResponseInputItem)
      }
      const content = modelMessageContent(message)
      if (typeof content === 'string' && content.trim()) result.push({ role: 'assistant', content: [{ type: 'output_text', text: content }] } as ResponseInputItem)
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

export function responseToLLM(response: ResponsesResponse): LLMResponse {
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
  const reasoning = response.output?.flatMap(item => item.type === 'reasoning' ? (item.summary ?? []).filter(part => part.type === 'summary_text').map(part => part.text) : []).join('') || undefined
  return { content: response.output_text, reasoningContent: reasoning, ...(toolCalls.length ? { toolCalls, finishReason: 'tool_calls' } : { finishReason }),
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

export class OpenAIResponsesAdapter implements LLMAdapter {
  readonly provider = 'openai-responses'
  private readonly client: OpenAI
  private readonly securityMode = getDefaultSecurityMode()
  private readonly baseUrl: string
  private readonly headers: Record<string, string>

  constructor(readonly model: string, private readonly apiKey?: string, baseUrl?: string, private readonly supportsVision = false, headers?: Record<string, string>) {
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
    return assertPrivatePlaintext(url).then(() => guardedHttp(url.href, { tenantId: 'default', sessionId: 'model-gateway' }, 'model-gateway', {
      method: init.method, headers: Object.fromEntries(new Headers(init.headers)), body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal ?? undefined, followRedirects: false, stream,
    })).then(response => preserveProviderStreamErrors(response, 'openai', init.signal))
  }

  private request(messages: Message[], options: LLMAdapterOptions | undefined, stream: boolean) {
    const params = { model: options?.model ?? this.model, input: messagesToResponses(messages, this.supportsVision, options?.requestContext),
      ...(options?.systemPrompt ? { instructions: options.systemPrompt } : {}), stream,
      ...(options?.maxTokens !== undefined ? { max_output_tokens: Math.max(1, Math.floor(options.maxTokens)) } : {}),
      ...(options?.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
      ...(options?.tools?.length ? { tools: options.tools.map(tool => ({ type: 'function' as const, name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })), tool_choice: 'auto' as const } : {}) }
    // No previous_response_id: the complete local history is authoritative, so
    // a restarted engine does not depend on a remote response store.
    const requestContext = prepareRequestContext(options, params, params.max_output_tokens)
    if (options?.contextWindow && requestContext.maxTokens !== undefined) params.max_output_tokens = requestContext.maxTokens
    return { params, requestContext }
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    const { params, requestContext } = this.request(messages, options, false)
    return observeRequest(async () => {
      const response = await this.client.responses.create(params as ResponseCreateParamsNonStreaming, { signal: options?.signal })
      const result = responseToLLM(response)
      if (result.finishReason === 'error') throw new Error('Responses gateway returned an unsuccessful terminal status.')
      return result
    }, requestContext, this.provider, params.model, result => openAIUsageFromSnapshot(responsesUsage((result as unknown as { usage?: unknown }).usage)))
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    const { params, requestContext } = this.request(messages, options, true)
    const observed = await observeStreamRequest(async () => this.client.responses.create(params as ResponseCreateParamsStreaming, { signal: options?.signal }),
      requestContext, this.provider, params.model, event => 'response' in event && event.response ? openAIUsageFromSnapshot(responsesUsage(event.response.usage)) : undefined,
      event => ['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(event.type))
    let terminal: 'stop' | 'tool_calls' | 'length' | undefined
    let usage: OpenAIUsageSnapshot | undefined
    let model = params.model
    for await (const event of observed) {
      if (event.type === 'response.output_text.delta') { if (event.delta) yield { content: event.delta, done: false }; continue }
      if (event.type === 'response.reasoning_summary_text.delta') { if (event.delta) yield { reasoningContent: event.delta, done: false }; continue }
      if (event.type === 'response.output_item.added' && event.item.type === 'function_call') {
        // call_id, not item_id, links the subsequent function_call_output.
        yield { toolCalls: [{ id: event.item.call_id, name: event.item.name, args: '', index: event.output_index }], done: false }
        continue
      }
      if (event.type === 'response.function_call_arguments.delta') {
        yield { toolCalls: [{ args: event.delta, index: event.output_index }], done: false }
        continue
      }
      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        terminal = event.type === 'response.incomplete' ? 'length' : 'stop'
        usage = responsesUsage(event.response.usage, usage)
        model = event.response.model ?? model
        continue
      }
      if (event.type === 'response.failed' || event.type === 'error') throw new Error(event.type === 'error' ? event.message : 'Responses gateway reported a failed response.')
    }
    if (!terminal) throw new Error('Responses stream ended without a terminal response.')
    if (terminal === 'length') throw Object.assign(new Error('Responses output was truncated; no further tool execution is allowed.'), { code: 'INCOMPLETE_STREAM', retryable: true })
    yield { done: true, finishReason: terminal, ...usage, model }
  }

  countTokens(text: string): number { return estimateTokens(text) }
}
