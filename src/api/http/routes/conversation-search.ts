import { createHash, randomUUID } from 'node:crypto'
import type { ConversationHistory, Message, MessageRole } from '../../../core/agent-context/types.js'

// ── Public protocol types ─────────────────────────────────────────────────────

export type SearchBackend = 'jsonl' | 'sqlite'
export type SearchCompleteness = 'complete' | 'sqlite_compacted' | 'partial_read'

export interface SearchSnippet {
  messageId: string
  turnId?: string
  runId?: string
  role: MessageRole
  createdAt?: number
  text: string
  matchRanges: Array<[number, number]>
}

export interface SearchStartPayload {
  searchId: string
  totalSessions: number
}

export interface SearchProgressPayload {
  scannedSessions: number
  totalSessions: number
  matchedSessions: number
}

export interface SearchHitPayload {
  sessionId: string
  totalMatches: number
  moreHitsInSession: boolean
  backend: SearchBackend
  completeness: SearchCompleteness
  snippets: SearchSnippet[]
}

export interface SearchDonePayload {
  scannedSessions: number
  totalSessions: number
  matchedSessions: number
  hasMore: boolean
  nextCursor: string | null
  truncated: boolean
  timedOut: boolean
  incompleteSessions: string[]
  elapsedMs: number
}

export type ConversationSearchEvent =
  | { type: 'start'; data: SearchStartPayload }
  | { type: 'progress'; data: SearchProgressPayload }
  | { type: 'hit'; data: SearchHitPayload }
  | { type: 'done'; data: SearchDonePayload }

export interface ConversationSearchInput {
  query: string
  sessionIds?: string[]
  roles: MessageRole[]
  includeArchive: boolean
  maxSnippetsPerSession: number
  limit: number
  timeoutMs: number
  start: { sessionIndex: number; messageOffset: number } | null
}

export const SEARCH_DEFAULTS = {
  roles: ['user', 'assistant'] as MessageRole[],
  includeArchive: true,
  maxSnippetsPerSession: 8,
  maxSnippetsPerSessionCap: 20,
  limit: 50,
  limitCap: 200,
  timeoutMs: 15000,
  timeoutMsCap: 30000,
  snippetContext: 60,
  maxQueryLength: 2000,
} as const

const ALLOWED_ROLES: MessageRole[] = ['user', 'assistant', 'tool', 'system']

// ── Validation / cursor ───────────────────────────────────────────────────────

function queryDigest(query: string): string {
  return createHash('sha256').update(query).digest('hex').slice(0, 16)
}

export function encodeSearchCursor(query: string, sessionIndex: number, messageOffset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, q: queryDigest(query), s: sessionIndex, m: messageOffset }), 'utf8').toString('base64url')
}

function decodeSearchCursor(cursor: string, query: string): { sessionIndex: number; messageOffset: number } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 4096) return null
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (!parsed || parsed.v !== 1 || parsed.q !== queryDigest(query)) return null
    if (!Number.isSafeInteger(parsed.s) || (parsed.s as number) < 0) return null
    if (!Number.isSafeInteger(parsed.m) || (parsed.m as number) < 0) return null
    return { sessionIndex: parsed.s as number, messageOffset: parsed.m as number }
  } catch {
    return null
  }
}

function readInteger(raw: unknown, name: string, fallback: number, max: number): { ok: true; value: number } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: fallback }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > max) {
    return { ok: false, message: `参数验证失败：${name} 必须是 1 到 ${max} 的整数` }
  }
  return { ok: true, value: raw }
}

export type ValidationResult = { ok: true; value: ConversationSearchInput } | { ok: false; message: string }

export function validateConversationSearchInput(body: unknown): ValidationResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: '参数验证失败：请求体必须是 JSON 对象' }
  }
  const raw = body as Record<string, unknown>
  if (typeof raw.query !== 'string' || !raw.query.trim()) {
    return { ok: false, message: '参数验证失败：query 不能为空' }
  }
  if (raw.query.length > SEARCH_DEFAULTS.maxQueryLength) {
    return { ok: false, message: `参数验证失败：query 长度不能超过 ${SEARCH_DEFAULTS.maxQueryLength}` }
  }
  const query = raw.query

  let sessionIds: string[] | undefined
  if (raw.sessionIds !== undefined && raw.sessionIds !== null) {
    if (!Array.isArray(raw.sessionIds) || raw.sessionIds.length > 5000) {
      return { ok: false, message: '参数验证失败：sessionIds 必须是非空字符串数组' }
    }
    const seen = new Set<string>()
    const normalized: string[] = []
    for (const item of raw.sessionIds) {
      if (typeof item !== 'string' || !item.trim()) {
        return { ok: false, message: '参数验证失败：sessionIds 必须是非空字符串数组' }
      }
      if (!seen.has(item)) { seen.add(item); normalized.push(item) }
    }
    sessionIds = normalized
  }

  let roles: MessageRole[] = [...SEARCH_DEFAULTS.roles]
  if (raw.roles !== undefined && raw.roles !== null) {
    if (!Array.isArray(raw.roles) || raw.roles.length === 0) {
      return { ok: false, message: '参数验证失败：roles 必须是非空数组' }
    }
    roles = []
    for (const item of raw.roles) {
      if (typeof item !== 'string' || !ALLOWED_ROLES.includes(item as MessageRole)) {
        return { ok: false, message: '参数验证失败：roles 仅支持 user/assistant/tool/system' }
      }
      if (!roles.includes(item as MessageRole)) roles.push(item as MessageRole)
    }
  }

  let includeArchive: boolean = SEARCH_DEFAULTS.includeArchive
  if (raw.includeArchive !== undefined && raw.includeArchive !== null) {
    if (typeof raw.includeArchive !== 'boolean') {
      return { ok: false, message: '参数验证失败：includeArchive 必须是布尔值' }
    }
    includeArchive = raw.includeArchive
  }

  const maxSnippets = readInteger(raw.maxSnippetsPerSession, 'maxSnippetsPerSession', SEARCH_DEFAULTS.maxSnippetsPerSession, SEARCH_DEFAULTS.maxSnippetsPerSessionCap)
  if (!maxSnippets.ok) return { ok: false, message: maxSnippets.message }
  const limit = readInteger(raw.limit, 'limit', SEARCH_DEFAULTS.limit, SEARCH_DEFAULTS.limitCap)
  if (!limit.ok) return { ok: false, message: limit.message }
  const timeoutMs = readInteger(raw.timeoutMs, 'timeoutMs', SEARCH_DEFAULTS.timeoutMs, SEARCH_DEFAULTS.timeoutMsCap)
  if (!timeoutMs.ok) return { ok: false, message: timeoutMs.message }

  let start: { sessionIndex: number; messageOffset: number } | null = null
  if (raw.cursor !== undefined && raw.cursor !== null) {
    if (typeof raw.cursor !== 'string') return { ok: false, message: '参数验证失败：cursor 无效' }
    const decoded = decodeSearchCursor(raw.cursor, query)
    if (!decoded) return { ok: false, message: '参数验证失败：cursor 无效或与当前查询不匹配' }
    start = decoded
  }

  return {
    ok: true,
    value: {
      query,
      ...(sessionIds ? { sessionIds } : {}),
      roles,
      includeArchive,
      maxSnippetsPerSession: maxSnippets.value,
      limit: limit.value,
      timeoutMs: timeoutMs.value,
      start,
    },
  }
}

// ── Text extraction / matching ────────────────────────────────────────────────

/** Only visible text blocks are searchable; images, thinking and tool blocks are skipped. */
function extractMessageText(content: unknown): string {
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

function buildSnippet(text: string, needle: string): { text: string; matchRanges: Array<[number, number]> } | null {
  const lower = text.toLowerCase()
  const positions: number[] = []
  let from = 0
  while (from <= lower.length - needle.length) {
    const index = lower.indexOf(needle, from)
    if (index < 0) break
    positions.push(index)
    from = index + needle.length
  }
  if (positions.length === 0) return null
  const first = positions[0]
  const start = Math.max(0, first - SEARCH_DEFAULTS.snippetContext)
  const end = Math.min(text.length, first + needle.length + SEARCH_DEFAULTS.snippetContext)
  const matchRanges: Array<[number, number]> = positions
    .filter(position => position >= start && position + needle.length <= end)
    .map(position => [position - start, position - start + needle.length])
  return { text: text.slice(start, end), matchRanges }
}

function collectMatches(messages: Message[], query: string, roles: MessageRole[]): SearchSnippet[] {
  const needle = query.toLowerCase()
  const roleSet = new Set(roles)
  const out: SearchSnippet[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!roleSet.has(message.role)) continue
    const text = extractMessageText(message.content)
    if (!text) continue
    const snippet = buildSnippet(text, needle)
    if (!snippet) continue
    const metadata = message.metadata && typeof message.metadata === 'object'
      ? message.metadata as Record<string, unknown> : undefined
    const turnId = typeof metadata?.turnId === 'string' && metadata.turnId ? metadata.turnId : undefined
    const runId = typeof metadata?.rootRunId === 'string' && metadata.rootRunId
      ? metadata.rootRunId : typeof metadata?.runId === 'string' && metadata.runId ? metadata.runId : undefined
    out.push({
      messageId: message.id || `row-${index}`,
      ...(turnId ? { turnId } : {}),
      ...(runId ? { runId } : {}),
      role: message.role,
      ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}),
      text: snippet.text,
      matchRanges: snippet.matchRanges,
    })
  }
  return out
}

// ── Session reading ───────────────────────────────────────────────────────────

interface SessionReadResult {
  messages: Message[]
  backend: SearchBackend
  completeness: SearchCompleteness
  failed: boolean
  partial: boolean
}

function inferBackend(history: ConversationHistory): SearchBackend {
  return (history as { retainsArchive?: boolean }).retainsArchive === true ? 'jsonl' : 'sqlite'
}

async function readSessionMessages(history: ConversationHistory, tenantId: string, sessionId: string, includeArchive: boolean): Promise<SessionReadResult> {
  let messages: Message[] | undefined
  let backend: SearchBackend | undefined
  let partial = false
  if (includeArchive && typeof history.getArchive === 'function') {
    try {
      const archive = await history.getArchive({ tenantId, sessionId })
      messages = archive.messages
      backend = archive.backend
    } catch {
      // Archive unavailable (corrupt/unsupported): fall back to the compact projection and flag it.
      partial = true
    }
  }
  if (!messages) {
    try {
      messages = await history.getFullHistory({ tenantId, sessionId })
      if (!backend) backend = inferBackend(history)
    } catch {
      return { messages: [], backend: backend ?? inferBackend(history), completeness: 'partial_read', failed: true, partial: true }
    }
  }
  const resolvedBackend = backend ?? inferBackend(history)
  let completeness: SearchCompleteness = partial ? 'partial_read' : 'complete'
  if (completeness !== 'partial_read' && messages.some(message => message.role === 'system' && message.metadata?.isCompactSummary))
    completeness = 'sqlite_compacted'
  return { messages, backend: resolvedBackend, completeness, failed: false, partial }
}

// ── Streaming scan ────────────────────────────────────────────────────────────

export async function searchConversationSessions(
  history: ConversationHistory,
  tenantId: string,
  input: ConversationSearchInput,
  emit: (event: ConversationSearchEvent) => void | Promise<void>,
  signal: AbortSignal,
  searchId: string = randomUUID(),
): Promise<SearchDonePayload | null> {
  if (signal.aborted) return null
  const startedAt = Date.now()
  let sessions: string[]
  if (input.sessionIds) sessions = input.sessionIds
  else sessions = (await history.listSessions(tenantId)).map(item => item.sessionId)

  await emit({ type: 'start', data: { searchId, totalSessions: sessions.length } })

  let cursor = input.start ?? { sessionIndex: 0, messageOffset: 0 }
  let scannedSessions = 0
  let matchedSessions = 0
  let emittedSnippets = 0
  let timedOut = false
  let hasMore = false
  let nextCursor: string | null = null
  const incompleteSessions: string[] = []

  for (let index = cursor.sessionIndex; index < sessions.length; index++) {
    if (signal.aborted) return null
    if (Date.now() - startedAt >= input.timeoutMs) {
      timedOut = true
      hasMore = true
      nextCursor = encodeSearchCursor(input.query, index, index === cursor.sessionIndex ? cursor.messageOffset : 0)
      break
    }
    const sessionId = sessions[index]
    const startMatch = index === cursor.sessionIndex ? cursor.messageOffset : 0
    const read = await readSessionMessages(history, tenantId, sessionId, input.includeArchive)
    if (signal.aborted) return null
    scannedSessions++
    if (read.failed) {
      incompleteSessions.push(sessionId)
      await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
      if (signal.aborted) return null
      continue
    }
    if (read.partial) incompleteSessions.push(sessionId)
    const matches = collectMatches(read.messages, input.query, input.roles)
    if (matches.length > 0) matchedSessions++
    await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
    if (signal.aborted) return null

    const available = matches.slice(startMatch)
    const remainingBudget = input.limit - emittedSnippets
    const take = Math.min(available.length, input.maxSnippetsPerSession, Math.max(0, remainingBudget))
    if (take > 0) {
      const hit: SearchHitPayload = {
        sessionId,
        totalMatches: matches.length,
        moreHitsInSession: startMatch + take < matches.length,
        backend: read.backend,
        completeness: read.completeness,
        snippets: available.slice(0, take),
      }
      await emit({ type: 'hit', data: hit })
      if (signal.aborted) return null
      emittedSnippets += take
    }
    const nextMatch = startMatch + take
    if (nextMatch < matches.length) {
      hasMore = true
      nextCursor = encodeSearchCursor(input.query, index, nextMatch)
      break
    }
    if (emittedSnippets >= input.limit && index + 1 < sessions.length) {
      hasMore = true
      nextCursor = encodeSearchCursor(input.query, index + 1, 0)
      break
    }
  }

  const done: SearchDonePayload = {
    scannedSessions,
    totalSessions: sessions.length,
    matchedSessions,
    hasMore,
    nextCursor,
    truncated: hasMore || timedOut,
    timedOut,
    incompleteSessions,
    elapsedMs: Date.now() - startedAt,
  }
  await emit({ type: 'done', data: done })
  return done
}