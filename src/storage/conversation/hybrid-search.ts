import { createHash, randomUUID } from 'node:crypto'
import type { Client } from '@libsql/client'
import type { ConversationHistory, Message } from '../../core/agent-context/types.js'
import type {
  ConversationSearchEvent,
  ConversationSearchInput,
  SearchBackend,
  SearchCompleteness,
  SearchDonePayload,
  SearchHitPayload,
  SearchSnippet,
} from '../../api/http/routes/conversation-search.js'
import {
  getWatermarks,
  queryFts,
  queryShortTerm,
  type ConversationSearchWatermark,
  type IndexQueryRow,
} from './search-index-repo.js'
import { isSearchIndexAvailable, isSessionIndexFresh } from './search-index-sync.js'
import {
  buildSnippet,
  collectMessageMatches,
  metadataTurnRun,
  type ExtractedSearchSnippet,
} from './search-text.js'

export type HybridSearchMode = 'fts' | 'hybrid' | 'scan'

// ── Opaque cursor (shared with the pure-scan route) ───────────────────────────

function queryDigest(query: string): string {
  return createHash('sha256').update(query).digest('hex').slice(0, 16)
}

function isHybridMode(value: unknown): value is HybridSearchMode {
  return value === 'fts' || value === 'hybrid' || value === 'scan'
}

export function encodeSearchCursor(
  query: string,
  sessionIndex: number,
  messageOffset: number,
  mode?: HybridSearchMode,
): string {
  const payload: Record<string, unknown> = { v: 1, q: queryDigest(query), s: sessionIndex, m: messageOffset }
  if (mode) payload.k = mode
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeSearchCursor(
  cursor: string,
  query: string,
): { sessionIndex: number; messageOffset: number; mode?: HybridSearchMode } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 4096) return null
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (!parsed || parsed.v !== 1 || parsed.q !== queryDigest(query)) return null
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

function snippetFromIndexRow(row: IndexQueryRow, needleLower: string): SearchSnippet | null {
  const snippet = buildSnippet(row.content, needleLower)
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

/**
 * Query the index for all bucket-A sessions at once. The index stores only
 * visible user/assistant text, so FTS hits are rechecked against the original
 * stored text to produce exact match ranges and drop tokenizer false positives.
 */
async function collectBucketAMatches(
  db: Client,
  tenantId: string,
  bucketA: string[],
  input: ConversationSearchInput,
): Promise<Map<string, SearchSnippet[]>> {
  const grouped = new Map<string, SearchSnippet[]>()
  if (!bucketA.length) return grouped
  const needleLower = input.query.toLowerCase()
  const useFts = input.query.trim().length >= 3
  const rows = useFts
    ? await queryFts(db, tenantId, input.query.trim(), { sessionIds: bucketA, roles: input.roles })
    : await queryShortTerm(db, tenantId, input.query, { sessionIds: bucketA, roles: input.roles })
  for (const row of rows) {
    const snippet = snippetFromIndexRow(row, needleLower)
    if (!snippet) continue
    let list = grouped.get(row.sessionId)
    if (!list) { list = []; grouped.set(row.sessionId, list) }
    list.push(snippet)
  }
  return grouped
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

  // Query bucket A before emitting anything so an index failure can fall back
  // to the pure scan without a partially written SSE stream.
  const bucketAMatches = await collectBucketAMatches(db, tenantId, bucketA, input)
  if (signal.aborted) return null

  const hasBucketB = sessions.some(sessionId => !bucketASet.has(sessionId))
  const usesFts = input.query.trim().length >= 3
  const mode: HybridSearchMode = bucketA.length === 0 ? 'scan' : hasBucketB ? 'hybrid' : usesFts ? 'fts' : 'hybrid'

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
      nextCursor = encodeSearchCursor(input.query, index, index === cursor.sessionIndex ? cursor.messageOffset : 0, mode)
      break
    }
    const sessionId = sessions[index]
    const startMatch = index === cursor.sessionIndex ? cursor.messageOffset : 0
    let matches: SearchSnippet[]
    let backend: SearchBackend
    let completeness: SearchCompleteness

    if (bucketASet.has(sessionId)) {
      const watermark = watermarks.get(sessionId)!
      matches = bucketAMatches.get(sessionId) ?? []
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
      if (read.partial) incompleteSessions.push(sessionId)
      matches = collectMessageMatches(read.messages, input.query, input.roles) as ExtractedSearchSnippet[]
      backend = read.backend
      completeness = read.completeness
    }

    scannedSessions++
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
        backend,
        completeness,
        snippets: available.slice(0, take),
      }
      await emit({ type: 'hit', data: hit })
      if (signal.aborted) return null
      emittedSnippets += take
    }
    const nextMatch = startMatch + take
    if (nextMatch < matches.length) {
      hasMore = true
      nextCursor = encodeSearchCursor(input.query, index, nextMatch, mode)
      break
    }
    if (emittedSnippets >= input.limit && index + 1 < sessions.length) {
      hasMore = true
      nextCursor = encodeSearchCursor(input.query, index + 1, 0, mode)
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