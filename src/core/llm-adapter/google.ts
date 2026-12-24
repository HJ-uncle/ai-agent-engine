import crypto from 'node:crypto'
import { modelMessageContent } from '../utils/model-context.js'
import { imageToolPayload } from '../utils/multimodal-context.js'
import type { Message, Tool } from '../agent-context/index.js'
import { readThoughtSignature, toolThoughtSignature } from './thought-signature.js'
import type { LLMAdapter, LLMAdapterOptions, LLMResponse, LLMStreamChunk } from './types.js'

const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

interface GooglePart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: { mimeType: string; data: string }
  functionCall?: { name: string; args?: Record<string, unknown> }
  functionResponse?: { name: string; response: Record<string, unknown> }
}

interface GoogleContent {
  role: 'user' | 'model'
  parts: GooglePart[]
}

function normalizeGoogleBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl?.trim() || DEFAULT_GOOGLE_BASE_URL).replace(/\/+$/, '')
  if (/\/v1(?:beta|alpha)?$/i.test(raw) || /\/models$/i.test(raw)) return raw
  return `${raw}/v1beta`
}

function buildGoogleEndpoint(baseUrl: string, model: string, stream: boolean): string {
  const normalized = normalizeGoogleBaseUrl(baseUrl)
  const cleanModel = model.replace(/^models\//, '')
  const prefix = /\/models$/i.test(normalized) ? normalized : `${normalized}/models`
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
  return `${prefix}/${encodeURIComponent(cleanModel)}:${action}`
}

function sanitizeJsonSchemaForGoogle(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(sanitizeJsonSchemaForGoogle)
  const record = schema as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === '$schema' || key === 'additionalProperties' || key === '$id' || key === '$defs' || key === 'definitions') {
      continue
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {}
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeJsonSchemaForGoogle(propSchema)
      }
      next[key] = props
      continue
    }
    if (key === 'items') {
      next[key] = sanitizeJsonSchemaForGoogle(value)
      continue
    }
    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      next[key] = value.map(sanitizeJsonSchemaForGoogle)
      continue
    }
    next[key] = value
  }
  return next
}

const visionDisabled = 'Image pixels were not sent: vision is disabled for the selected model.'

function imagePart(url: string, supportsVision: boolean): GooglePart {
  if (!supportsVision) return { text: visionDisabled }
  const match = /^data:([^;]+);base64,(.+)$/is.exec(url)
  return match ? { inlineData: { mimeType: match[1], data: match[2] } }
    : { text: 'Image pixels were not sent: expected an inline image.' }
}

function extractMessageParts(content: Message['content'], supportsVision: boolean): GooglePart[] {
  if (typeof content === 'string') {
    return content ? [{ text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const parts: GooglePart[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string' && block.text) {
      parts.push({ text: block.text })
    } else if (block.type === 'image_url' && block.image_url && typeof block.image_url === 'object') {
      const url = (block.image_url as Record<string, unknown>).url
      if (typeof url === 'string') parts.push(imagePart(url, supportsVision))
    } else if (block.type === 'image') {
      const source = block.source as Record<string, unknown> | undefined
      parts.push(source?.type === 'base64' && typeof source.data === 'string' && supportsVision
        ? { inlineData: { mimeType: String(source.media_type ?? 'image/png'), data: source.data } }
        : { text: supportsVision ? 'Image pixels were not sent: expected an inline image.' : visionDisabled })
    }
  }
  return parts
}

function convertMessagesToGoogle(
  messages: Message[],
  supportsVision: boolean,
  systemPrompt?: string,
  requestContext?: string,
): { systemInstruction?: { parts: GooglePart[] }; contents: GoogleContent[] } {
  const systemTexts: string[] = []
  if (systemPrompt?.trim()) systemTexts.push(systemPrompt.trim())

  const toolNamesById = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCall?.id && msg.toolCall.name) {
      toolNamesById.set(msg.toolCall.id, msg.toolCall.name)
    }
  }

  const contents: GoogleContent[] = []
  const pushContent = (role: 'user' | 'model', parts: GooglePart[]): void => {
    if (parts.length === 0) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) {
      last.parts.push(...parts)
    } else {
      contents.push({ role, parts: [...parts] })
    }
  }

  for (const msg of messages) {
    const content = modelMessageContent(msg)
    if (msg.role === 'system') {
      const text = typeof content === 'string'
        ? content
        : extractMessageParts(content, false).map(p => p.text ?? '').join('\n')
      if (text.trim()) systemTexts.push(text.trim())
      continue
    }

    if (msg.role === 'user') {
      const parts = extractMessageParts(content, supportsVision)
      pushContent('user', parts.length ? parts : [{ text: ' ' }])
      continue
    }

    if (msg.role === 'assistant') {
      const parts = extractMessageParts(content, supportsVision)
      if (msg.toolCall?.name) {
        const sig = toolThoughtSignature(msg)
        parts.push({
          functionCall: {
            name: msg.toolCall.name,
            args: msg.toolCall.args && typeof msg.toolCall.args === 'object' ? msg.toolCall.args : {},
          },
          ...(sig ? { thoughtSignature: sig } : {}),
        })
      }
      pushContent('model', parts)
      continue
    }

    if (msg.role === 'tool') {
      const name = msg.toolName || (msg.toolCallId ? toolNamesById.get(msg.toolCallId) : undefined) || 'tool'
      if (Array.isArray(content) && content.some(part => part?.type === 'image_url' || part?.type === 'image')) {
        const parts = extractMessageParts(content, supportsVision)
        const result = parts.map(part => part.text).filter(Boolean).join('\n') || 'Image attached.'
        pushContent('user', [{ functionResponse: { name, response: { result } } }, ...parts.filter(part => part.inlineData)])
        continue
      }
      const image = typeof content === 'string' && content.includes('"dataUrl"') ? imageToolPayload(content) : undefined
      if (image) {
        // Keep pixels beside the function response, never inside its JSON text.
        const { dataUrl, ...metadata } = image
        const response = { ...metadata, result: supportsVision ? 'Image attached.' : visionDisabled }
        const parts: GooglePart[] = [{ functionResponse: { name, response } }]
        if (supportsVision) parts.push(imagePart(dataUrl, supportsVision))
        pushContent('user', parts)
        continue
      }
      const rawText = typeof content === 'string' ? content : JSON.stringify(content ?? '')
      let responseObj: Record<string, unknown>
      try {
        const parsed = JSON.parse(rawText)
        if (typeof parsed?.dataUrl === 'string' && /^data:image\//i.test(parsed.dataUrl)) {
          responseObj = { result: 'Image pixels were not sent: the native image payload is invalid or exceeds the byte limit.' }
        } else {
          responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : { result: parsed }
        }
      } catch {
        responseObj = { result: rawText }
      }
      pushContent('user', [{ functionResponse: { name, response: responseObj } }])
    }
  }

  if (requestContext?.trim()) {
    pushContent('user', [{ text: requestContext.trim() }])
  }

  return {
    ...(systemTexts.length ? { systemInstruction: { parts: [{ text: systemTexts.join('\n\n') }] } } : {}),
    contents,
  }
}

function buildGoogleTools(tools?: Tool[]): Array<{ functionDeclarations: Array<Record<string, unknown>> }> | undefined {
  if (!tools || tools.length === 0) return undefined
  return [{
    functionDeclarations: tools.map(tool => ({
      name: tool.name,
      description: tool.description || '',
      ...(tool.parameters ? { parameters: sanitizeJsonSchemaForGoogle(tool.parameters) } : {}),
    })),
  }]
}

function buildThinkingConfig(options?: LLMAdapterOptions): Record<string, unknown> | undefined {
  if (options?.thinkingEnabled === false) return undefined
  const raw = options?.thinkingConfig && typeof options.thinkingConfig === 'object'
    ? options.thinkingConfig
    : undefined
  if (raw && typeof raw.thinkingConfig === 'object' && raw.thinkingConfig !== null) {
    return raw.thinkingConfig as Record<string, unknown>
  }
  if (options?.thinkingEnabled === true || options?.reasoningEffort) {
    const budgetByEffort: Record<string, number> = {
      minimal: 1024,
      low: 2048,
      medium: 8192,
      high: 24576,
      xhigh: 32768,
      max: 32768,
    }
    const effortKey = options.reasoningEffort?.trim().toLowerCase()
    const mappedBudget = effortKey ? budgetByEffort[effortKey] : undefined
    return {
      includeThoughts: true,
      ...(mappedBudget !== undefined ? { thinkingBudget: mappedBudget } : {}),
    }
  }
  return undefined
}

function mapFinishReason(raw?: string, hasToolCalls?: boolean): 'stop' | 'tool_calls' | 'length' | 'error' {
  if (hasToolCalls) return 'tool_calls'
  if (raw === 'MAX_TOKENS') return 'length'
  if (raw === 'SAFETY' || raw === 'RECITATION' || raw === 'PROHIBITED_CONTENT' || raw === 'BLOCKLIST') return 'error'
  return 'stop'
}

export class GoogleAdapter implements LLMAdapter {
  readonly provider = 'google'
  readonly model: string
  private readonly apiKey?: string
  private readonly baseUrl: string
  private readonly extraHeaders?: Record<string, string>

  constructor(model: string, apiKey?: string, baseUrl?: string, extraHeaders?: Record<string, string>, private readonly supportsVision = true) {
    this.model = model
    this.apiKey = apiKey
    this.baseUrl = baseUrl || DEFAULT_GOOGLE_BASE_URL
    this.extraHeaders = extraHeaders
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.extraHeaders ?? {}),
    }
    if (this.apiKey && !headers['x-goog-api-key'] && !headers['X-Goog-Api-Key']) {
      headers['x-goog-api-key'] = this.apiKey
    }
    return headers
  }

  private buildRequestBody(messages: Message[], options?: LLMAdapterOptions): Record<string, unknown> {
    const { systemInstruction, contents } = convertMessagesToGoogle(
      messages,
      this.supportsVision,
      options?.systemPrompt,
      options?.requestContext,
    )
    const generationConfig: Record<string, unknown> = {}
    if (typeof options?.temperature === 'number') generationConfig.temperature = options.temperature
    if (typeof options?.maxTokens === 'number' && options.maxTokens > 0) {
      generationConfig.maxOutputTokens = options.maxTokens
    }
    const thinkingConfig = buildThinkingConfig(options)
    if (thinkingConfig) {
      const reconciled = { ...thinkingConfig }
      const maxOut = typeof generationConfig.maxOutputTokens === 'number' ? generationConfig.maxOutputTokens : undefined
      if (maxOut !== undefined && typeof reconciled.thinkingBudget === 'number' && reconciled.thinkingBudget > 0 && reconciled.thinkingBudget >= maxOut) {
        const reserve = Math.min(256, Math.max(1, Math.floor(maxOut / 4)))
        const clamped = Math.max(0, maxOut - reserve)
        if (clamped <= 0) {
          delete reconciled.thinkingBudget
          reconciled.includeThoughts = false
        } else {
          reconciled.thinkingBudget = clamped
        }
      }
      generationConfig.thinkingConfig = reconciled
    }

    const tools = buildGoogleTools(options?.tools)
    return {
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      ...(tools ? { tools } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    }
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    const model = options?.model || this.model
    const url = buildGoogleEndpoint(this.baseUrl, model, false)
    const body = this.buildRequestBody(messages, options)

    const response = await fetch(url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      signal: options?.signal,
    })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      throw new Error(`Google API error (${response.status}): ${errorText || response.statusText}`)
    }

    const data = await response.json() as Record<string, unknown>
    const candidates = Array.isArray(data.candidates) ? data.candidates as Array<Record<string, unknown>> : []
    const first = candidates[0] ?? {}
    const contentObj = first.content && typeof first.content === 'object' ? first.content as Record<string, unknown> : {}
    const parts = Array.isArray(contentObj.parts) ? contentObj.parts as Array<Record<string, unknown>> : []

    let content = ''
    let reasoningContent = ''
    const toolCalls: NonNullable<LLMResponse['toolCalls']> = []

    for (const part of parts) {
      if (typeof part.text === 'string') {
        if (part.thought === true) reasoningContent += part.text
        else content += part.text
      }
      if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = part.functionCall as Record<string, unknown>
        const name = typeof fc.name === 'string' ? fc.name : ''
        const args = fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args)
          ? fc.args as Record<string, unknown>
          : {}
        const thoughtSignature = readThoughtSignature(part)
        if (name) {
          toolCalls.push({
            id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
            name,
            args,
            ...(thoughtSignature ? { thoughtSignature } : {}),
          })
        }
      }
    }

    const usage = data.usageMetadata && typeof data.usageMetadata === 'object'
      ? data.usageMetadata as Record<string, unknown>
      : {}
    const promptTokens = Number(usage.promptTokenCount) || 0
    const completionTokens = Number(usage.candidatesTokenCount) || 0
    const cacheHitTokens = typeof usage.cachedContentTokenCount === 'number' ? usage.cachedContentTokenCount : undefined
    const reasoningTokens = typeof usage.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : undefined
    const rawFinish = typeof first.finishReason === 'string' ? first.finishReason : undefined

    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      promptTokens,
      completionTokens,
      ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      finishReason: mapFinishReason(rawFinish, toolCalls.length > 0),
      model,
    }
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    const model = options?.model || this.model
    const url = buildGoogleEndpoint(this.baseUrl, model, true)
    const body = this.buildRequestBody(messages, options)

    const response = await fetch(url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      signal: options?.signal,
    })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      throw new Error(`Google API error (${response.status}): ${errorText || response.statusText}`)
    }
    if (!response.body) {
      throw new Error('Google API stream returned an empty response body')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let toolIndex = 0
    let hasToolCalls = false
    let lastFinishReason: string | undefined
    let promptTokens: number | undefined
    let completionTokens: number | undefined
    let cacheHitTokens: number | undefined
    let reasoningTokens: number | undefined

    const processEventData = (rawJson: string): LLMStreamChunk | null => {
      let data: Record<string, unknown>
      try {
        data = JSON.parse(rawJson) as Record<string, unknown>
      } catch {
        return null
      }

      const usage = data.usageMetadata && typeof data.usageMetadata === 'object'
        ? data.usageMetadata as Record<string, unknown>
        : undefined
      if (usage) {
        if (typeof usage.promptTokenCount === 'number') promptTokens = usage.promptTokenCount
        if (typeof usage.candidatesTokenCount === 'number') completionTokens = usage.candidatesTokenCount
        if (typeof usage.cachedContentTokenCount === 'number') cacheHitTokens = usage.cachedContentTokenCount
        if (typeof usage.thoughtsTokenCount === 'number') reasoningTokens = usage.thoughtsTokenCount
      }

      const candidates = Array.isArray(data.candidates) ? data.candidates as Array<Record<string, unknown>> : []
      const first = candidates[0] ?? {}
      if (typeof first.finishReason === 'string') lastFinishReason = first.finishReason
      const contentObj = first.content && typeof first.content === 'object' ? first.content as Record<string, unknown> : {}
      const parts = Array.isArray(contentObj.parts) ? contentObj.parts as Array<Record<string, unknown>> : []

      let content = ''
      let reasoningContent = ''
      const toolCalls: NonNullable<LLMStreamChunk['toolCalls']> = []

      for (const part of parts) {
        if (typeof part.text === 'string') {
          if (part.thought === true) reasoningContent += part.text
          else content += part.text
        }
        if (part.functionCall && typeof part.functionCall === 'object') {
          const fc = part.functionCall as Record<string, unknown>
          const name = typeof fc.name === 'string' ? fc.name : ''
          const args = fc.args && typeof fc.args === 'object' ? fc.args : {}
          const thoughtSignature = readThoughtSignature(part)
          if (name) {
            hasToolCalls = true
            toolCalls.push({
              id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
              name,
              args: JSON.stringify(args),
              index: toolIndex++,
              ...(thoughtSignature ? { thoughtSignature } : {}),
            })
          }
        }
      }

      if (!content && !reasoningContent && toolCalls.length === 0) return null
      return {
        ...(content ? { content } : {}),
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        done: false,
      }
    }

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (!payload || payload === '[DONE]') continue
          const chunk = processEventData(payload)
          if (chunk) yield chunk
        }
      }
      if (buffer.trim().startsWith('data:')) {
        const payload = buffer.trim().slice(5).trim()
        if (payload && payload !== '[DONE]') {
          const chunk = processEventData(payload)
          if (chunk) yield chunk
        }
      }
    } finally {
      reader.releaseLock()
    }

    yield {
      done: true,
      finishReason: mapFinishReason(lastFinishReason, hasToolCalls),
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      model,
    }
  }

  countTokens(text: string): number {
    return Math.ceil((text?.length ?? 0) / 4)
  }
}
