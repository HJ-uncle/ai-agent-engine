import { randomUUID } from 'node:crypto'
import type { Client } from '@libsql/client'
import type { ConversationHistory, Message } from '../../core/agent-context/types.js'
import {
  SEARCH_DEFAULTS,
  compareRankedSessions,
  computeSessionLatestMatchedAt,
  rankSnippetsByRelevance,
  searchQueryDigest,
  type ConversationSearchEvent,
  type ConversationSearchInput,
  type RankedSessionMatches,
  type SearchBackend,
  type SearchCompleteness,
  type SearchCursorScope,
  type SearchDonePayload,
  type SearchHitPayload,
  type SearchSnippet,
  type SearchSortMode,
  type SearchTimeRange,
} from '../../api/http/routes/conversation-search.js'
import {
  getWatermarks,
  queryFts,
  queryIndexedRows,
  queryShortTerm,
  type ConversationSearchWatermark,
  type IndexQueryRow,
} from './search-index-repo.js'
import { isSearchIndexAvailable, isSessionIndexFresh } from './search-index-sync.js'
import {
  collectMessageMatchesAsync,
  createConversationTextMatcher,
  metadataTurnRun,
  yieldTimeSlice,
  type ConversationTextMatcher,
  type ExtractedSearchSnippet,
} from './search-text.js'

export type HybridSearchMode = 'fts' | 'hybrid' | 'scan'

// ── Opaque cursor (shared with the pure-scan route) ───────────────────────────

function isHybridMode(value: unknown): value is HybridSearchMode {
  return value === 'fts' || value === 'hybrid' || value === 'scan'
}

export function encodeSearchCursor(
  query: string,
  sessionIndex: number,
  messageOffset: number,
  mode?: HybridSearchMode,
  scope?: SearchCursorScope,
): string {
  const payload: Record<string, unknown> = {
    v: 1,
    q: searchQueryDigest(query, scope),
    s: sessionIndex,
    m: messageOffset,
  }
  if (mode) payload.k = mode
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeSearchCursor(
  cursor: string,
  query: string,
  scope?: SearchCursorScope,
): { sessionIndex: number; messageOffset: number; mode?: HybridSearchMode } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 4096) return null
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (!parsed || parsed.v !== 1 || parsed.q !== searchQueryDigest(query, scope)) return null
    if (!Number.isSafeInteger(parsed.s) || (parsed.s as number) < 0) return null
    if (!Number.isSafeInteger(parsed.m) || (parsed.m as number) < 0) return null
    if (parsed.k !== undefined && !isHybridMode(parsed.k)) return null
    return {
      sessionIndex: parsed.s as number,
      messageOffset: parsed.m as number,
      ...(isHybridMode(parsed.k) ? { mode: parsed.k } : {}),
    }
  } catch {
    return null
  }
}

// ── Live scan for bucket B (unindexed / newly written sessions) ───────────────

interface LiveSessionRead {
  messages: Message[]
  backend: SearchBackend
  completeness: SearchCompleteness
  failed: boolean
  partial: boolean
}

function inferBackend(history: ConversationHistory): SearchBackend {
  return (history as { retainsArchive?: boolean }).retainsArchive === true ? 'jsonl' : 'sqlite'
}

async function readLiveSession(
  history: ConversationHistory,
  tenantId: string,
  sessionId: string,
  includeArchive: boolean,
): Promise<LiveSessionRead> {
  let messages: Message[] | undefined
  let backend: SearchBackend | undefined
  let partial = false
  if (includeArchive && typeof history.getArchive === 'function') {
    try {
      const archive = await history.getArchive({ tenantId, sessionId })
      messages = archive.messages
      backend = archive.backend
    } catch {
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

// ── Bucket A (fresh FTS5 index) ───────────────────────────────────────────────

function snippetFromIndexRow(row: IndexQueryRow, matcher: ConversationTextMatcher): SearchSnippet | null {
  const snippet = matcher.buildSnippet(row.content)
  if (!snippet) return null
  return {
    messageId: row.messageId,
    ...(row.turnId ? { turnId: row.turnId } : {}),
    ...(row.runId ? { runId: row.runId } : {}),
    role: row.role,
    ...(typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? { createdAt: row.createdAt } : {}),
    text: snippet.text,
    matchRanges: snippet.matchRanges,
  }
}

const BUCKET_A_YIELD_MS = 8

interface BucketAMatchGroup {
  snippets: SearchSnippet[]
  bm25Scores: Map<string, number>
}

/**
 * Query the index for all bucket-A sessions at once. The index stores only
 * visible user/assistant text, so FTS hits are rechecked against the original
 * stored text using the unified matcher (case-sensitive / Smart Case / regex)
 * to produce exact match ranges and drop tokenizer false positives.
 */
async function collectBucketAMatches(
  db: Client,
  tenantId: string,
  bucketA: string[],
  input: ConversationSearchInput,
  matcher: ConversationTextMatcher,
  signal: AbortSignal,
  deadlineMs: number,
  includeBm25: boolean,
): Promise<{ grouped: Map<string, BucketAMatchGroup>; aborted: boolean; timedOut: boolean }> {
  const grouped = new Map<string, BucketAMatchGroup>()
  if (!bucketA.length) return { grouped, aborted: false, timedOut: false }
  const queryScope = {
    sessionIds: bucketA,
    roles: input.roles,
    ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
    ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
    ...(includeBm25 ? { includeBm25: true } : {}),
  }
  const rows = matcher.ftsAnchor
    ? await queryFts(db, tenantId, matcher.ftsAnchor, queryScope)
    : matcher.matchMode === 'literal'
      ? await queryShortTerm(db, tenantId, input.query, queryScope)
      : await queryIndexedRows(db, tenantId, queryScope)
  if (signal.aborted) return { grouped, aborted: true, timedOut: false }

  let sliceStart = Date.now()
  for (const row of rows) {
    if (signal.aborted) return { grouped, aborted: true, timedOut: false }
    const now = Date.now()
    if (now >= deadlineMs) return { grouped, aborted: false, timedOut: true }
    if (now - sliceStart >= BUCKET_A_YIELD_MS) {
      await yieldTimeSlice()
      sliceStart = Date.now()
      if (signal.aborted) return { grouped, aborted: true, timedOut: false }
      if (sliceStart >= deadlineMs) return { grouped, aborted: false, timedOut: true }
    }
    const snippet = snippetFromIndexRow(row, matcher)
    if (!snippet) continue
    let entry = grouped.get(row.sessionId)
    if (!entry) {
      entry = { snippets: [], bm25Scores: new Map() }
      grouped.set(row.sessionId, entry)
    }
    entry.snippets.push(snippet)
    if (row.bm25Score !== undefined) {
      const prev = entry.bm25Scores.get(row.messageId)
      if (prev === undefined || row.bm25Score > prev) entry.bm25Scores.set(row.messageId, row.bm25Score)
    }
  }
  return { grouped, aborted: false, timedOut: false }
}

// ── Hybrid streaming search ───────────────────────────────────────────────────

/** Returned when the FTS schema is missing so the caller can use the pure-scan path. */
export const HYBRID_INDEX_UNAVAILABLE = 'index-unavailable' as const

/**
 * Hybrid streaming search:
 * - bucket A = sessions whose index watermark is fresh (queries FTS5/short-term)
 * - bucket B = sessions missing an index or with pending writes (live scan)
 * The two buckets are mutually exclusive per sessionId, so a session is never
 * reported twice. Falls back to live scan for tool/system role requests because
 * the index only contains user/assistant bodies.
 */
export async function searchConversationSessionsHybrid(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  input: ConversationSearchInput,
  emit: (event: ConversationSearchEvent) => void | Promise<void>,
  signal: AbortSignal,
  searchId: string = randomUUID(),
): Promise<SearchDonePayload | null | typeof HYBRID_INDEX_UNAVAILABLE> {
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

  const sessions = input.sessionIds
    ? input.sessionIds
    : (await history.listSessions(tenantId)).map(item => item.sessionId)

  // Emit start before any index probing so the first SSE frame is written in
  // the same tick as the response headers (matching the pure scan contract).
  void emit({ type: 'start', data: { searchId, totalSessions: sessions.length } })

  if (!(await isSearchIndexAvailable(db))) return HYBRID_INDEX_UNAVAILABLE

  const indexableRoles = input.roles.every(role => role === 'user' || role === 'assistant')
  const watermarks = new Map<string, ConversationSearchWatermark>()
  const bucketA: string[] = []
  const bucketASet = new Set<string>()
  if (indexableRoles && sessions.length) {
    const loaded = await getWatermarks(db, tenantId, sessions)
    for (const sessionId of sessions) {
      const wm = loaded.get(sessionId)
      if (!wm) continue
      if (await isSessionIndexFresh(db, history, tenantId, sessionId, wm)) {
        watermarks.set(sessionId, wm)
        bucketA.push(sessionId)
        bucketASet.add(sessionId)
      }
    }
  }
  if (signal.aborted) return null

  const bucketBCount = sessions.length - bucketA.length
  const hasBucketB = bucketBCount > 0
  const usesFts = Boolean(matcher.ftsAnchor)
  const mode: HybridSearchMode = bucketA.length === 0 ? 'scan' : hasBucketB ? 'hybrid' : usesFts ? 'fts' : 'hybrid'

  // Query bucket A before emitting anything so an index failure can fall back
  // to the pure scan without a partially written SSE stream.
  const bucketAResult = await collectBucketAMatches(
    db,
    tenantId,
    bucketA,
    input,
    matcher,
    signal,
    deadlineMs,
    sort === 'relevance' && usesFts,
  )
  if (bucketAResult.aborted || signal.aborted) return null
  const bucketAMatches = bucketAResult.grouped

  const cursor = input.start ?? { sessionIndex: 0, messageOffset: 0 }
  let scannedSessions = 0
  let matchedSessions = 0
  let emittedSnippets = 0
  let timedOut = bucketAResult.timedOut
  let hasMore = bucketAResult.timedOut && cursor.sessionIndex < sessions.length
  let nextCursor: string | null = hasMore
    ? encodeSearchCursor(input.query, cursor.sessionIndex, cursor.messageOffset, mode, cursorScope)
    : null
  const incompleteSessions: string[] = []

  // Collect and sort hits deterministically so switching between recent / matches /
  // relevance produces consistent ordering across both indexed (bucket A) and live
  // (bucket B) sessions without UI list jitter.
  const ranked: RankedSessionMatches[] = []

  for (let index = 0; !timedOut && index < sessions.length; index++) {
    if (signal.aborted) return null
    if (Date.now() >= deadlineMs) {
      timedOut = true
      hasMore = true
      break
    }
    const sessionId = sessions[index]
    let matches: SearchSnippet[]
    let backend: SearchBackend
    let completeness: SearchCompleteness
    let bm25Scores: Map<string, number> | undefined

    if (bucketASet.has(sessionId)) {
      const watermark = watermarks.get(sessionId)!
      const group = bucketAMatches.get(sessionId)
      matches = group ? [...group.snippets] : []
      bm25Scores = group?.bm25Scores
      backend = watermark.backend
      completeness = watermark.completeness
    } else {
      const read = await readLiveSession(history, tenantId, sessionId, input.includeArchive)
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
      if (read.partial) incompleteSessions.push(sessionId)
      matches = matchResult.snippets as ExtractedSearchSnippet[]
      backend = read.backend
      completeness = read.completeness
    }

    scannedSessions++
    if (matches.length > 0) {
      matchedSessions++
      let relevanceScore: number | undefined
      if (sort === 'relevance') {
        const result = rankSnippetsByRelevance(matches, bm25Scores)
        matches = result.snippets
        relevanceScore = result.sessionScore
      }
      ranked.push({
        sessionId,
        originalIndex: index,
        backend,
        completeness,
        snippets: matches,
        latestMatchedAt: computeSessionLatestMatchedAt(matches),
        ...(relevanceScore !== undefined ? { relevanceScore } : {}),
      })
    }
    await emit({ type: 'progress', data: { scannedSessions, totalSessions: sessions.length, matchedSessions } })
    if (signal.aborted) return null
  }

  ranked.sort((a, b) => compareRankedSessions(a, b, sort))

  for (let index = cursor.sessionIndex; index < ranked.length; index++) {
    if (signal.aborted) return null
    const entry = ranked[index]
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
      nextCursor = encodeSearchCursor(input.query, index, nextMatch, mode, cursorScope)
      break
    }
    if (emittedSnippets >= input.limit && index + 1 < ranked.length) {
      hasMore = true
      nextCursor = encodeSearchCursor(input.query, index + 1, 0, mode, cursorScope)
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

// Referenced to keep the metadata fallback aligned with live-scan snippets.
export { metadataTurnRun }