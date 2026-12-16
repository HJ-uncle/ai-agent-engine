import type { Message, ProviderReasoningReplay, ResponsesReasoningItem } from '../../core/agent-context/types.js'

// Preserve provider input in existing SQLite databases without changing the
// public metadata shape or requiring a migration while development runs exist.
const MODEL_INPUT_CONTENT_KEY = '__aetherModelInputContent'
const PROVIDER_REASONING_KEY = '__aetherProviderReasoning'

export function normalizeProviderReasoning(value: unknown): ProviderReasoningReplay | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.protocol !== 'openai-responses') return undefined
  if (typeof record.route !== 'string' || !record.route.trim()) return undefined
  if (!Array.isArray(record.items) || record.items.length === 0) return undefined
  const items: ResponsesReasoningItem[] = []
  for (const raw of record.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (item.type !== 'reasoning') continue
    const encryptedContent = typeof item.encrypted_content === 'string' && item.encrypted_content
      ? item.encrypted_content
      : undefined
    const content: NonNullable<ResponsesReasoningItem['content']> = []
    if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || typeof part !== 'object' || Array.isArray(part)) continue
        const p = part as Record<string, unknown>
        if (p.type === 'reasoning_text' && typeof p.text === 'string' && p.text.length > 0) {
          content.push({ type: 'reasoning_text', text: p.text })
        }
      }
    }
    if (!encryptedContent && content.length === 0) continue
    const summary: ResponsesReasoningItem['summary'] = []
    if (Array.isArray(item.summary)) {
      for (const part of item.summary) {
        if (!part || typeof part !== 'object' || Array.isArray(part)) continue
        const p = part as Record<string, unknown>
        if (p.type === 'summary_text' && typeof p.text === 'string') {
          summary.push({ type: 'summary_text', text: p.text })
        }
      }
    }
    const id = typeof item.id === 'string' && item.id.trim() ? item.id : undefined
    items.push({
      type: 'reasoning',
      ...(id ? { id } : {}),
      summary,
      ...(content.length ? { content } : {}),
      ...(encryptedContent ? { encrypted_content: encryptedContent } : {}),
    })
  }
  if (!items.length) return undefined
  return { protocol: 'openai-responses', route: record.route, items }
}

export function serializeMessageMetadata(message: Pick<Message, 'metadata' | 'modelInputContent' | 'providerReasoning'>): string | null {
  const source = message.metadata
  let metadata: any = source && typeof source === 'object' && !Array.isArray(source) ? { ...source } : source
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    delete metadata[MODEL_INPUT_CONTENT_KEY]
    delete metadata[PROVIDER_REASONING_KEY]
  }
  if (typeof message.modelInputContent === 'string' || Array.isArray(message.modelInputContent)) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {}
    metadata[MODEL_INPUT_CONTENT_KEY] = message.modelInputContent
  }
  const normalizedReasoning = normalizeProviderReasoning(message.providerReasoning)
  if (normalizedReasoning) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {}
    metadata[PROVIDER_REASONING_KEY] = normalizedReasoning
  }
  return metadata === undefined || metadata === null ? null : JSON.stringify(metadata)
}

export function restoreModelInputContent(message: Message): void {
  const metadata = message.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return
  const snapshot = metadata[MODEL_INPUT_CONTENT_KEY]
  const reasoning = normalizeProviderReasoning(metadata[PROVIDER_REASONING_KEY])
  const {
    [MODEL_INPUT_CONTENT_KEY]: _internal,
    [PROVIDER_REASONING_KEY]: _internalReasoning,
    ...visible
  } = metadata
  message.metadata = visible
  if (typeof snapshot === 'string' || Array.isArray(snapshot)) message.modelInputContent = snapshot
  if (reasoning) message.providerReasoning = reasoning
}
