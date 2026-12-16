import { createHash, randomUUID } from 'node:crypto'
import type { ConversationHistory, Message, MessageRole } from '../../../core/agent-context/types.js'
import {
  collectMessageMatchesAsync,
  computeFallbackSnippetRelevance,
  createConversationTextMatcher,
  type SearchCaseMode,
  type SearchMatchMode,
  type SearchSortMode,
  type SearchTimeRange,
} from '../../../storage/conversation/search-text.js'

export type { SearchCaseMode, SearchMatchMode, SearchSortMode, SearchTimeRange }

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
  latestMatchedAt?: number
  relevanceScore?: number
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
  matchMode: SearchMatchMode
  caseMode: SearchCaseMode
  sessionIds?: string[]
  roles: MessageRole[]
  sinceMs?: number
  untilMs?: number
  sort?: SearchSortMode
  includeArchive: boolean
  maxSnippetsPerSession: number
  limit: number
  timeoutMs: number
  start: { sessionIndex: number; messageOffset: number } | null
}

export const SEARCH_DEFAULTS = {
  matchMode: 'literal' as SearchMatchMode,
  caseMode: 'insensitive' as SearchCaseMode,
  sort: 'recent' as SearchSortMode,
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
const ALLOWED_MATCH_MODES: SearchMatchMode[] = ['literal', 'regex']
const ALLOWED_CASE_MODES: SearchCaseMode[] = ['insensitive', 'sensitive', 'smart']
const ALLOWED_SORT_MODES: SearchSortMode[] = ['recent', 'matches', 'relevance']
const DEFAULT_ROLES_KEY = [...SEARCH_DEFAULTS.roles].sort().join(',')

// ── Validation / cursor ───────────────────────────────────────────────────────

export interface SearchCursorScope {
  matchMode?: SearchMatchMode
  caseMode?: SearchCaseMode
  roles?: MessageRole[]
  sinceMs?: number
  untilMs?: number
  sort?: SearchSortMode
}

export function searchQueryDigest(query: string, scope: SearchCursorScope = {}): string {
  const matchMode = scope.matchMode ?? SEARCH_DEFAULTS.matchMode
  const caseMode = scope.caseMode ?? SEARCH_DEFAULTS.caseMode
  const sort = scope.sort ?? SEARCH_DEFAULTS.sort
  const sinceMs = scope.sinceMs
  const untilMs = scope.untilMs
  const rolesKey = scope.roles ? [...scope.roles].sort().join(',') : DEFAULT_ROLES_KEY
  const isDefault =
    matchMode === SEARCH_DEFAULTS.matchMode &&
    caseMode === SEARCH_DEFAULTS.caseMode &&
    sort === SEARCH_DEFAULTS.sort &&
    sinceMs === undefined &&
    untilMs === undefined &&
    rolesKey === DEFAULT_ROLES_KEY
  const material = isDefault
    ? query
    : `${matchMode}\0${caseMode}\0${sort}\0${sinceMs ?? ''}\0${untilMs ?? ''}\0${rolesKey}\0${query}`
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

export function encodeSearchCursor(
  query: string,
  sessionIndex: number,
  messageOffset: number,
  scope?: SearchCursorScope,
): string {
  return Buffer.from(
    JSON.stringify({ v: 1, q: searchQueryDigest(query, scope), s: sessionIndex, m: messageOffset }),
    'utf8',
  ).toString('base64url')
}

function decodeSearchCursor(
  cursor: string,
  query: string,
  scope?: SearchCursorScope,
): { sessionIndex: number; messageOffset: number } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 4096) return null
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (!parsed || parsed.v !== 1 || parsed.q !== searchQueryDigest(query, scope)) return null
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

function readOptionalTimestamp(
  raw: unknown,
  name: string,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return { ok: false, message: `参数验证失败：${name} 必须是非负有限毫秒时间戳` }
  }
  return { ok: true, value: Math.trunc(raw) }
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

  let matchMode: SearchMatchMode = SEARCH_DEFAULTS.matchMode
  if (raw.matchMode !== undefined && raw.matchMode !== null) {
    if (typeof raw.matchMode !== 'string' || !ALLOWED_MATCH_MODES.includes(raw.matchMode as SearchMatchMode)) {
      return { ok: false, message: '参数验证失败：matchMode 仅支持 literal/regex' }
    }
    matchMode = raw.matchMode as SearchMatchMode
  }

  let caseMode: SearchCaseMode = SEARCH_DEFAULTS.caseMode
  if (raw.caseMode !== undefined && raw.caseMode !== null) {
    if (typeof raw.caseMode !== 'string' || !ALLOWED_CASE_MODES.includes(raw.caseMode as SearchCaseMode)) {
      return { ok: false, message: '参数验证失败：caseMode 仅支持 insensitive/sensitive/smart' }
    }
    caseMode = raw.caseMode as SearchCaseMode
  }

  if (matchMode === 'regex') {
    const compiled = createConversationTextMatcher(query, matchMode, caseMode)
    if (!compiled.ok) return { ok: false, message: compiled.message }
  }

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

  const sinceMs = readOptionalTimestamp(raw.sinceMs, 'sinceMs')
  if (!sinceMs.ok) return { ok: false, message: sinceMs.message }
  const untilMs = readOptionalTimestamp(raw.untilMs, 'untilMs')
  if (!untilMs.ok) return { ok: false, message: untilMs.message }
  if (sinceMs.value !== undefined && untilMs.value !== undefined && sinceMs.value > untilMs.value) {
    return { ok: false, message: '参数验证失败：sinceMs 不能大于 untilMs' }
  }

  let sort: SearchSortMode = SEARCH_DEFAULTS.sort
  if (raw.sort !== undefined && raw.sort !== null) {
    if (typeof raw.sort !== 'string' || !ALLOWED_SORT_MODES.includes(raw.sort as SearchSortMode)) {
      return { ok: false, message: '参数验证失败：sort 仅支持 recent/matches/relevance' }
    }
    sort = raw.sort as SearchSortMode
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

  const cursorScope: SearchCursorScope = {
    matchMode,
    caseMode,
    roles,
    sinceMs: sinceMs.value,
    untilMs: untilMs.value,
    sort,
  }
  let start: { sessionIndex: number; messageOffset: number } | null = null
  if (raw.cursor !== undefined && raw.cursor !== null) {
    if (typeof raw.cursor !== 'string') return { ok: false, message: '参数验证失败：cursor 无效' }
    const decoded = decodeSearchCursor(raw.cursor, query, cursorScope)
    if (!decoded) return { ok: false, message: '参数验证失败：cursor 无效或与当前查询不匹配' }
    start = decoded
  }

  return {
    ok: true,
    value: {
      query,
      matchMode,
      caseMode,
      ...(sessionIds ? { sessionIds } : {}),
      roles,
      ...(sinceMs.value !== undefined ? { sinceMs: sinceMs.value } : {}),
      ...(untilMs.value !== undefined ? { untilMs: untilMs.value } : {}),
      sort,
      includeArchive,
      maxSnippetsPerSession: maxSnippets.value,
      limit: limit.value,
      timeoutMs: timeoutMs.value,
      start,
    },
  }
}

// ── Shared session-level sorting helper ───────────────────────────────────────

export interface RankedSessionMatches {
  sessionId: string
  originalIndex: number
  backend: SearchBackend
  completeness: SearchCompleteness
  snippets: SearchSnippet[]
  latestMatchedAt?: number
  relevanceScore?: number
}

export function computeSessionLatestMatchedAt(snippets: readonly SearchSnippet[]): number | undefined {
  let latest = -Infinity
  for (const snippet of snippets) {
    if (typeof snippet.createdAt === 'number' && Number.isFinite(snippet.createdAt) && snippet.createdAt > latest) {
      latest = snippet.createdAt
    }
  }
  return Number.isFinite(latest) ? latest : undefined
}

export function rankSnippetsByRelevance(
  snippets: SearchSnippet[],
  scores?: ReadonlyMap<string, number>,
): { snippets: SearchSnippet[]; sessionScore: number } {
  if (!snippets.length) return { snippets, sessionScore: 0 }
  const scored = snippets.map((snippet, index) => {
    const score = scores?.get(snippet.messageId) ?? computeFallbackSnippetRelevance(snippet)
    return { snippet, score, index }
  })
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const timeA = a.snippet.createdAt ?? -Infinity
    const timeB = b.snippet.createdAt ?? -Infinity
    if (timeB !== timeA) return timeB - timeA
    return a.index - b.index
  })
  const best = scored[0].score
  const sessionScore = Number((best + Math.log1p(scored.length) * 0.25).toFixed(4))
  return { snippets: scored.map(item => item.snippet), sessionScore }
}

export function compareRankedSessions(
  a: RankedSessionMatches,
  b: RankedSessionMatches,
  sort: SearchSortMode,
): number {
  const timeA = a.latestMatchedAt ?? -Infinity
  const timeB = b.latestMatchedAt ?? -Infinity
  if (sort === 'matches') {
    if (b.snippets.length !== a.snippets.length) return b.snippets.length - a.snippets.length
    if (timeB !== timeA) return timeB - timeA
    return a.originalIndex - b.originalIndex
  }
  if (sort === 'relevance') {
    const scoreA = a.relevanceScore ?? -Infinity
    const scoreB = b.relevanceScore ?? -Infinity
    if (scoreB !== scoreA) return scoreB - scoreA
    if (b.snippets.length !== a.snippets.length) return b.snippets.length - a.snippets.length
    if (timeB !== timeA) return timeB - timeA
    return a.originalIndex - b.originalIndex
  }
  // 'recent': newest matched message first; preserve caller order when timestamps tie or are absent.
  if (timeB !== timeA) return timeB - timeA
  return a.originalIndex - b.originalIndex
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

const PURE_SCAN_SORT_STREAM_THRESHOLD = 64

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
  const deadlineMs = startedAt + input.timeoutMs
  const sort: SearchSortMode = input.sort ?? SEARCH_DEFAULTS.sort
  const timeRange: SearchTimeRange | undefined =
    input.sinceMs !== undefined || input.untilMs !== undefined
      ? { sinceMs: input.sinceMs, untilMs: input.untilMs }
      : undefined
  const cursorScope: SearchCursorScope = {
    matchMode: input.matchMode,
    caseMode: input.caseMode,
    roles: input.roles,
    sinceMs: input.sinceMs,
    untilMs: input.untilMs,
    sort,
  }
  const createdMatcher = createConversationTextMatcher(input.query, input.matchMode, input.caseMode)
  if (!createdMatcher.ok) throw new Error(createdMatcher.message)
  const matcher = createdMatcher.matcher

  let sessions: string[]
  if (input.sessionIds) sessions = input.sessionIds
  else sessions = (await history.listSessions(tenantId)).map(item => item.sessionId)

  await emit({ type: 'start', data: { searchId, totalSessions: sessions.length } })

  const cursor = input.start ?? { sessionIndex: 0, messageOffset: 0 }
  const shouldCollectAndSort = sort !== 'recent' || sessions.length <= PURE_SCAN_SORT_STREAM_THRESHOLD

  let scannedSessions = 0
  let matchedSessions = 0
  let emittedSnippets = 0
  let timedOut = false
  let hasMore = false
  let nextCursor: string | null = null
  const incompleteSessions: string[] = []

  if (shouldCollectAndSort) {
    const collected: RankedSessionMatches[] = []
    for (let index = 0; index < sessions.length; index++) {
      if (signal.aborted) return null
      if (Date.now() >= deadlineMs) {
        timedOut = true
        hasMore = true
        break
      }
      const sessionId = sessions[index]
      const read = await readSessionMessages(history, tenantId, sessionId, input.includeArchive)
      if (signal.aborted) return null
      if (read.failed) {
        scannedSessions++
        incompleteSessions.push(sessionId)
        await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
        if (signal.aborted) return null
        continue
      }
      const matchResult = await collectMessageMatchesAsync(read.messages, matcher, input.roles, signal, deadlineMs, timeRange)
      if (matchResult.aborted || signal.aborted) return null
      if (matchResult.timedOut) {
        timedOut = true
        hasMore = true
        break
      }
      scannedSessions++
      if (read.partial) incompleteSessions.push(sessionId)
      let snippets: SearchSnippet[] = matchResult.snippets
      let relevanceScore: number | undefined
      if (snippets.length > 0) {
        matchedSessions++
        if (sort === 'relevance') {
          const ranked = rankSnippetsByRelevance(snippets)
          snippets = ranked.snippets
          relevanceScore = ranked.sessionScore
        }
        collected.push({
          sessionId,
          originalIndex: index,
          backend: read.backend,
          completeness: read.completeness,
          snippets,
          latestMatchedAt: computeSessionLatestMatchedAt(snippets),
          ...(relevanceScore !== undefined ? { relevanceScore } : {}),
        })
      }
      await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
      if (signal.aborted) return null
    }

    collected.sort((a, b) => compareRankedSessions(a, b, sort))

    for (let index = cursor.sessionIndex; index < collected.length; index++) {
      if (signal.aborted) return null
      const entry = collected[index]
      const startMatch = index === cursor.sessionIndex ? cursor.messageOffset : 0
      const available = entry.snippets.slice(startMatch)
      const remainingBudget = input.limit - emittedSnippets
      const take = Math.min(available.length, input.maxSnippetsPerSession, Math.max(0, remainingBudget))
      if (take > 0) {
        const hit: SearchHitPayload = {
          sessionId: entry.sessionId,
          totalMatches: entry.snippets.length,
          moreHitsInSession: startMatch + take < entry.snippets.length,
          backend: entry.backend,
          completeness: entry.completeness,
          ...(entry.latestMatchedAt !== undefined ? { latestMatchedAt: entry.latestMatchedAt } : {}),
          ...(entry.relevanceScore !== undefined ? { relevanceScore: entry.relevanceScore } : {}),
          snippets: available.slice(0, take),
        }
        await emit({ type: 'hit', data: hit })
        if (signal.aborted) return null
        emittedSnippets += take
      }
      const nextMatch = startMatch + take
      if (nextMatch < entry.snippets.length) {
        hasMore = true
        nextCursor = encodeSearchCursor(input.query, index, nextMatch, cursorScope)
        break
      }
      if (emittedSnippets >= input.limit && index + 1 < collected.length) {
        hasMore = true
        nextCursor = encodeSearchCursor(input.query, index + 1, 0, cursorScope)
        break
      }
    }
  } else {
    for (let index = cursor.sessionIndex; index < sessions.length; index++) {
      if (signal.aborted) return null
      if (Date.now() >= deadlineMs) {
        timedOut = true
        hasMore = true
        nextCursor = encodeSearchCursor(input.query, index, index === cursor.sessionIndex ? cursor.messageOffset : 0, cursorScope)
        break
      }
      const sessionId = sessions[index]
      const startMatch = index === cursor.sessionIndex ? cursor.messageOffset : 0
      const read = await readSessionMessages(history, tenantId, sessionId, input.includeArchive)
      if (signal.aborted) return null
      if (read.failed) {
        scannedSessions++
        incompleteSessions.push(sessionId)
        await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
        if (signal.aborted) return null
        continue
      }
      const matchResult = await collectMessageMatchesAsync(read.messages, matcher, input.roles, signal, deadlineMs, timeRange)
      if (matchResult.aborted || signal.aborted) return null
      if (matchResult.timedOut) {
        timedOut = true
        hasMore = true
        nextCursor = encodeSearchCursor(input.query, index, startMatch, cursorScope)
        break
      }
      scannedSessions++
      if (read.partial) incompleteSessions.push(sessionId)
      const matches = matchResult.snippets
      if (matches.length > 0) matchedSessions++
      await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
      if (signal.aborted) return null

      const available = matches.slice(startMatch)
      const remainingBudget = input.limit - emittedSnippets
      const take = Math.min(available.length, input.maxSnippetsPerSession, Math.max(0, remainingBudget))
      if (take > 0) {
        const latestMatchedAt = computeSessionLatestMatchedAt(matches)
        const hit: SearchHitPayload = {
          sessionId,
          totalMatches: matches.length,
          moreHitsInSession: startMatch + take < matches.length,
          backend: read.backend,
          completeness: read.completeness,
          ...(latestMatchedAt !== undefined ? { latestMatchedAt } : {}),
          snippets: available.slice(0, take),
        }
        await emit({ type: 'hit', data: hit })
        if (signal.aborted) return null
        emittedSnippets += take
      }
      const nextMatch = startMatch + take
      if (nextMatch < matches.length) {
        hasMore = true
        nextCursor = encodeSearchCursor(input.query, index, nextMatch, cursorScope)
        break
      }
      if (emittedSnippets >= input.limit && index + 1 < sessions.length) {
        hasMore = true
        nextCursor = encodeSearchCursor(input.query, index + 1, 0, cursorScope)
        break
      }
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