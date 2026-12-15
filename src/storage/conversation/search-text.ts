import type { Message, MessageRole } from '../../core/agent-context/types.js'

export const SNIPPET_CONTEXT = 60

/** Only visible text blocks are searchable; images, thinking and tool blocks are skipped. */
export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const item = part as { type?: unknown; text?: unknown }
    if ((item.type === 'text' || item.type === 'input_text') && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('\n')
}

/** Interpret a JSON-encoded multipart body stored in a SQLite row like rowToMessage does. */
export function parseStoredContent(role: MessageRole | string, raw: unknown): unknown {
  if (typeof raw !== 'string' || role === 'tool') return raw
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try { return JSON.parse(raw) } catch { /* not JSON */ }
  }
  return raw
}

export function buildSnippet(text: string, needleLower: string): { text: string; matchRanges: Array<[number, number]> } | null {
  if (!needleLower) return null
  const lower = text.toLowerCase()
  const positions: number[] = []
  let from = 0
  while (from <= lower.length - needleLower.length) {
    const index = lower.indexOf(needleLower, from)
    if (index < 0) break
    positions.push(index)
    from = index + needleLower.length
  }
  if (positions.length === 0) return null
  const first = positions[0]
  const start = Math.max(0, first - SNIPPET_CONTEXT)
  const end = Math.min(text.length, first + needleLower.length + SNIPPET_CONTEXT)
  const matchRanges: Array<[number, number]> = positions
    .filter(position => position >= start && position + needleLower.length <= end)
    .map(position => [position - start, position - start + needleLower.length])
  return { text: text.slice(start, end), matchRanges }
}

export interface ExtractedSearchSnippet {
  messageId: string
  turnId?: string
  runId?: string
  role: MessageRole
  createdAt?: number
  text: string
  matchRanges: Array<[number, number]>
}

export function metadataTurnRun(message: Message, fallbackTurnId?: string): { turnId?: string; runId?: string } {
  const metadata = message.metadata && typeof message.metadata === 'object'
    ? message.metadata as Record<string, unknown> : undefined
  const turnId = typeof metadata?.turnId === 'string' && metadata.turnId
    ? metadata.turnId : typeof fallbackTurnId === 'string' && fallbackTurnId ? fallbackTurnId : undefined
  const runId = typeof metadata?.rootRunId === 'string' && metadata.rootRunId
    ? metadata.rootRunId : typeof metadata?.runId === 'string' && metadata.runId ? metadata.runId : undefined
  return { ...(turnId ? { turnId } : {}), ...(runId ? { runId } : {}) }
}

export function collectMessageMatches(messages: Message[], query: string, roles: MessageRole[]): ExtractedSearchSnippet[] {
  const needle = query.toLowerCase()
  const roleSet = new Set(roles)
  const out: ExtractedSearchSnippet[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!roleSet.has(message.role)) continue
    const text = extractMessageText(message.content)
    if (!text) continue
    const snippet = buildSnippet(text, needle)
    if (!snippet) continue
    const ids = metadataTurnRun(message, (message as Message & { conversationId?: string }).conversationId)
    out.push({
      messageId: message.id || `row-${index}`,
      ...ids,
      role: message.role,
      ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}),
      text: snippet.text,
      matchRanges: snippet.matchRanges,
    })
  }
  return out
}