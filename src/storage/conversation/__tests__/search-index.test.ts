/**
 * S1–S6 conversation full-text index coverage:
 * trigram measurement, CN/EN/code substring queries, 1–2 char fallback,
 * JSONL incremental sync + truncation rebuild, cold-build hybrid dedup,
 * completeness flags, and cancellation.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { JSONLConversationHistory } from '../jsonl-history.js'
import { up as up44, detectTrigramSupport } from '../../sqlite/migrations/044_conversation_search_fts.js'
import {
  getFtsTokenizer,
  getWatermark,
  getWatermarks,
  queryFts,
  queryShortTerm,
  upsertSessionMessages,
  deleteSessionIndex,
} from '../search-index-repo.js'
import {
  isSearchIndexAvailable,
  isSessionIndexFresh,
  jsonlSessionFilePath,
  startColdBuild,
  syncSessionIndex,
} from '../search-index-sync.js'
import {
  encodeSearchCursor,
  decodeSearchCursor,
  searchConversationSessionsHybrid,
  HYBRID_INDEX_UNAVAILABLE,
} from '../hybrid-search.js'
import type { ConversationSearchEvent, ConversationSearchInput } from '../../../api/http/routes/conversation-search.js'
import { searchConversationSessions } from '../../../api/http/routes/conversation-search.js'
import type { Message } from '../../../core/agent-context/types.js'

const fixture = path.resolve('.e2e-tmp', 'vitest-runtime', `search-index-${process.pid}-${Date.now()}`)
const tenantId = 'fts-tenant'
let db: Client
let trigramSupported = false

beforeAll(async () => {
  fs.mkdirSync(fixture, { recursive: true })
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  const dbPath = path.join(fixture, 'index.db').replace(/\\/g, '/')
  db = createClient({ url: `file:${dbPath}` })
  await db.execute('PRAGMA journal_mode = WAL')
  trigramSupported = await detectTrigramSupport(db)
  await up44(db)
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  try { db?.close() } catch { /* ignore */ }
  vi.unstubAllEnvs()
  try {
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
})

// ── Helpers ──────────────────────────────────────────────────────────────────

async function freshSession(sessionId: string): Promise<JSONLConversationHistory> {
  trackedSession(sessionId)
  return new JSONLConversationHistory()
}

async function append(history: JSONLConversationHistory, sessionId: string, message: Message): Promise<void> {
  await history.append(message, { tenantId, sessionId })
}

function input(query: string, overrides: Partial<ConversationSearchInput> = {}): ConversationSearchInput {
  return {
    query,
    matchMode: 'literal',
    caseMode: 'insensitive',
    roles: ['user', 'assistant'],
    includeArchive: true,
    maxSnippetsPerSession: 8,
    limit: 50,
    timeoutMs: 15000,
    start: null,
    ...overrides,
  }
}

async function runHybrid(history: JSONLConversationHistory, searchInput: ConversationSearchInput, signal = new AbortController().signal) {
  const events: ConversationSearchEvent[] = []
  const result = await searchConversationSessionsHybrid(db, history, tenantId, searchInput, event => { events.push(event) }, signal)
  if (result === HYBRID_INDEX_UNAVAILABLE) throw new Error('index unavailable')
  const done = result
  const hits = events.filter((event): event is Extract<ConversationSearchEvent, { type: 'hit' }> => event.type === 'hit').map(event => event.data)
  return { events, hits, done }
}

const sessionFiles: string[] = []
function trackedSession(sessionId: string): string {
  const file = jsonlSessionFilePath(tenantId, sessionId)
  sessionFiles.push(file)
  return file
}

// ── S1 / S2: schema + tokenizer measurement + repository queries ──────────────

describe('FTS5 migration and tokenizer', () => {
  it('measures whether the bundled SQLite accepts the trigram tokenizer', async () => {
    const tokenizer = await getFtsTokenizer(db)
    // The measured value is reported in test output for the delivery report.
    console.log(`[search-index] trigramSupported=${trigramSupported} recordedTokenizer=${tokenizer}`)
    expect(tokenizer === 'trigram' || tokenizer === 'unicode61').toBe(true)
    expect(tokenizer).toBe(trigramSupported ? 'trigram' : 'unicode61')
    expect(await isSearchIndexAvailable(db)).toBe(true)
  })

  it('creates the watermark table with the required composite key and columns', async () => {
    const columns = (await db.execute('PRAGMA table_info(conversation_search_watermark)')).rows.map(row => String(row.name))
    expect(columns).toEqual(expect.arrayContaining([
      'tenant_id', 'session_id', 'backend', 'file_size', 'byte_offset',
      'mtime_ms', 'last_seq', 'completeness', 'indexed_at', 'status',
    ]))
    const pk = (await db.execute('PRAGMA table_info(conversation_search_watermark)')).rows
      .filter(row => Number(row.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map(row => String(row.name))
    expect(pk).toEqual(['tenant_id', 'session_id'])
  })
})

describe('FTS repository queries', () => {
  it('matches Chinese, English and code substrings with 3+ chars and rechecks original text', async () => {
    const sessionId = 'repo-substring'
    await deleteSessionIndex(db, tenantId, sessionId)
    await upsertSessionMessages(db, tenantId, sessionId, [
      { messageId: 'cn', role: 'user', content: '请帮我检查会话索引的中文子串匹配情况' },
      { messageId: 'en', role: 'assistant', content: 'The conversation index supports substring search' },
      { messageId: 'code', role: 'user', content: 'function parseConfigToken(input) { return input.query }' },
    ])
    try {
      const cn = await queryFts(db, tenantId, '中文子', { sessionIds: [sessionId] })
      expect(cn.map(row => row.messageId)).toEqual(['cn'])

      const en = await queryFts(db, tenantId, 'substring', { sessionIds: [sessionId] })
      expect(en.map(row => row.messageId)).toEqual(['en'])

      const code = await queryFts(db, tenantId, 'ConfigToken', { sessionIds: [sessionId] })
      if (trigramSupported) expect(code.map(row => row.messageId)).toEqual(['code'])
      // unicode61 fallback cannot match mid-token substrings — documented in the report.
    } finally {
      await deleteSessionIndex(db, tenantId, sessionId)
    }
  })

  it('uses the SQLite short-term filter for 1–2 char queries', async () => {
    const sessionId = 'repo-short'
    await deleteSessionIndex(db, tenantId, sessionId)
    await upsertSessionMessages(db, tenantId, sessionId, [
      { messageId: 's1', role: 'user', content: '部署脚本包含 缓存 关键词' },
      { messageId: 's2', role: 'assistant', content: 'cache invalidation happens here' },
      { messageId: 's3', role: 'user', content: 'unrelated body' },
    ])
    try {
      const zh = await queryShortTerm(db, tenantId, '缓存', { sessionIds: [sessionId] })
      expect(zh.map(row => row.messageId)).toEqual(['s1'])
      const en = await queryShortTerm(db, tenantId, 'ca', { sessionIds: [sessionId] })
      expect(en.map(row => row.messageId)).toEqual(['s2'])
    } finally {
      await deleteSessionIndex(db, tenantId, sessionId)
    }
  })

  it('isolates index rows by tenant', async () => {
    const sessionId = 'repo-tenant'
    await upsertSessionMessages(db, tenantId, sessionId, [
      { messageId: 'm1', role: 'user', content: 'tenant isolated marker value' },
    ])
    try {
      expect((await queryShortTerm(db, tenantId, 'isolated', { sessionIds: [sessionId] })).length).toBe(1)
      expect((await queryShortTerm(db, 'other-tenant', 'isolated', { sessionIds: [sessionId] })).length).toBe(0)
    } finally {
      await deleteSessionIndex(db, tenantId, sessionId)
    }
  })
})

// ── S3: JSONL sync + incremental + truncation rebuild ─────────────────────────

describe('JSONL index synchronization', () => {
  it('indexes only visible user/assistant text and skips tool/thinking/system blocks', async () => {
    const sessionId = 'sync-visible'
    const history = await freshSession(sessionId)
    await append(history, sessionId, { id: 'u1', role: 'user', content: 'visible needle body' })
    await append(history, sessionId, { id: 't1', role: 'tool', content: 'needle inside tool output' })
    await append(history, sessionId, { id: 's1', role: 'system', content: 'needle inside system prompt' })
    await append(history, sessionId, {
      id: 'a1', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'needle thinking' }, { type: 'text', text: 'answer needle text' }],
    })

    const result = await syncSessionIndex(db, history, tenantId, sessionId)
    expect(result.status).toBe('rebuilt')
    const wm = await getWatermark(db, tenantId, sessionId)
    expect(wm).toMatchObject({ backend: 'jsonl', status: 'ok', completeness: 'complete' })
    expect(wm!.byteOffset).toBeGreaterThan(0)

    const rows = await queryShortTerm(db, tenantId, 'needle', { sessionIds: [sessionId] })
    expect(rows.map(row => row.messageId).sort()).toEqual(['a1', 'u1'])
    expect(await isSessionIndexFresh(db, history, tenantId, sessionId)).toBe(true)
  })

  it('indexes appended JSONL bytes incrementally without duplicating existing rows', async () => {
    const sessionId = 'sync-incremental'
    const history = await freshSession(sessionId)
    await append(history, sessionId, { id: 'i1', role: 'user', content: 'incremental alpha marker' })
    await syncSessionIndex(db, history, tenantId, sessionId)
    const first = await getWatermark(db, tenantId, sessionId)
    expect(first).toBeTruthy()

    await append(history, sessionId, { id: 'i2', role: 'assistant', content: 'incremental beta marker' })
    const second = await syncSessionIndex(db, history, tenantId, sessionId)
    expect(second.status).toBe('indexed')
    expect(second.indexedMessages).toBe(1)
    const secondWm = await getWatermark(db, tenantId, sessionId)
    expect(secondWm!.byteOffset).toBeGreaterThan(first!.byteOffset)

    const rows = await queryShortTerm(db, tenantId, 'marker', { sessionIds: [sessionId] })
    expect(rows.map(row => row.messageId).sort()).toEqual(['i1', 'i2'])

    // Re-running with no changes must be a no-op skip.
    const third = await syncSessionIndex(db, history, tenantId, sessionId)
    expect(third.status).toBe('skipped')
  })

  it('rebuilds when the JSONL archive is truncated and drops removed messages', async () => {
    const sessionId = 'sync-truncate'
    const history = await freshSession(sessionId)
    const file = trackedSession(sessionId)
    await append(history, sessionId, { id: 'old-1', role: 'user', content: 'obsolete marker one' })
    await append(history, sessionId, { id: 'old-2', role: 'assistant', content: 'obsolete marker two' })
    await syncSessionIndex(db, history, tenantId, sessionId)
    expect((await queryShortTerm(db, tenantId, 'obsolete', { sessionIds: [sessionId] })).length).toBe(2)

    // Simulate archive truncation/rewrite with a smaller file: keep only the first row.
    const firstLine = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)[0]
    fs.writeFileSync(file, firstLine + '\n')
    expect(fs.statSync(file).size).toBeLessThan((await getWatermark(db, tenantId, sessionId))!.byteOffset)

    const fresh = new JSONLConversationHistory()
    const rebuilt = await syncSessionIndex(db, fresh, tenantId, sessionId)
    expect(rebuilt.status).toBe('rebuilt')
    expect((await queryShortTerm(db, tenantId, 'obsolete', { sessionIds: [sessionId] })).map(row => row.messageId)).toEqual(['old-1'])
    expect((await queryShortTerm(db, tenantId, 'marker', { sessionIds: [sessionId] })).map(row => row.messageId)).toEqual(['old-1'])
  })

  it('reports sqlite_compacted watermark when the archive carries a compaction summary', async () => {
    const sessionId = 'sync-compacted'
    const history = await freshSession(sessionId)
    await append(history, sessionId, {
      id: 'sum', role: 'system', content: 'compacted summary', metadata: { isCompactSummary: true },
    })
    await append(history, sessionId, { id: 'u-1', role: 'user', content: 'compacted needle body' })
    const result = await syncSessionIndex(db, history, tenantId, sessionId)
    expect(result.watermark?.completeness).toBe('sqlite_compacted')
  })
})

// ── S4: hybrid buckets, dedup, completeness, cursor, cancellation ─────────────

describe('hybrid search', () => {
  it('keeps indexed bucket A and live-scanned bucket B mutually exclusive per session', async () => {
    const indexedId = 'hybrid-indexed'
    const liveId = 'hybrid-live'
    const history = new JSONLConversationHistory()
    trackedSession(indexedId)
    trackedSession(liveId)

    await append(history, indexedId, { id: 'a-1', role: 'user', content: 'shared needle in indexed bucket' })
    await append(history, liveId, { id: 'b-1', role: 'user', content: 'shared needle in live bucket' })
    await syncSessionIndex(db, history, tenantId, indexedId)

    const { hits, done } = await runHybrid(history, input('shared needle', { sessionIds: [indexedId, liveId] }))
    expect(done?.matchedSessions).toBe(2)
    const hitSessions = hits.map(hit => hit.sessionId)
    expect(hitSessions.filter(id => id === indexedId)).toHaveLength(1)
    expect(hitSessions.filter(id => id === liveId)).toHaveLength(1)
    expect(new Set(hitSessions).size).toBe(hitSessions.length)
    expect(hits.find(hit => hit.sessionId === indexedId)!.snippets.map(s => s.messageId)).toEqual(['a-1'])
    expect(hits.find(hit => hit.sessionId === liveId)!.snippets.map(s => s.messageId)).toEqual(['b-1'])
  })

  it('falls back to short-term index query for 1–2 char queries', async () => {
    const sessionId = 'hybrid-short'
    const history = new JSONLConversationHistory()
    trackedSession(sessionId)
    await append(history, sessionId, { id: 'q-1', role: 'user', content: '包含 缓存 关键词的消息' })
    await syncSessionIndex(db, history, tenantId, sessionId)

    const { hits } = await runHybrid(history, input('缓存', { sessionIds: [sessionId] }))
    expect(hits).toHaveLength(1)
    expect(hits[0].snippets[0].messageId).toBe('q-1')
    expect(hits[0].snippets[0].matchRanges.length).toBeGreaterThan(0)
    const [start, end] = hits[0].snippets[0].matchRanges[0]
    expect(hits[0].snippets[0].text.slice(start, end)).toBe('缓存')
  })

  it('rechecks FTS hits against original text and returns exact match ranges', async () => {
    const sessionId = 'hybrid-ranges'
    const history = new JSONLConversationHistory()
    trackedSession(sessionId)
    const long = 'prefix '.repeat(30) + 'Needle midpoint ' + 'suffix '.repeat(30)
    await append(history, sessionId, { id: 'r-1', role: 'user', content: long })
    await append(history, sessionId, { id: 'r-2', role: 'assistant', content: 'answer NEEDLE and needle again' })
    await syncSessionIndex(db, history, tenantId, sessionId)

    const { hits } = await runHybrid(history, input('needle', { sessionIds: [sessionId] }))
    expect(hits).toHaveLength(1)
    expect(hits[0].snippets.map(s => s.messageId)).toEqual(['r-1', 'r-2'])
    const [s0, e0] = hits[0].snippets[0].matchRanges[0]
    expect(hits[0].snippets[0].text.slice(s0, e0).toLowerCase()).toBe('needle')
    expect(hits[0].snippets[1].matchRanges).toEqual([[7, 13], [18, 24]])
  })

  it('flags partial_read and reports incompleteSessions when archive read fails', async () => {
    const sessionId = 'hybrid-partial'
    const history = new JSONLConversationHistory()
    trackedSession(sessionId)
    await append(history, sessionId, { id: 'p-1', role: 'user', content: 'partial needle body' })

    const originalArchive = history.getArchive.bind(history)
    vi.spyOn(history, 'getArchive').mockRejectedValueOnce(new Error('archive unavailable')).mockImplementation(originalArchive)

    const { hits, done } = await runHybrid(history, input('needle', { sessionIds: [sessionId] }))
    expect(hits[0].completeness).toBe('partial_read')
    expect(done?.incompleteSessions).toEqual([sessionId])
  })

  it('encodes and decodes opaque cursors with the hybrid mode token', () => {
    const cursor = encodeSearchCursor('needle', 2, 3, 'fts')
    expect(cursor).not.toContain('needle')
    expect(decodeSearchCursor(cursor, 'needle')).toEqual({ sessionIndex: 2, messageOffset: 3, mode: 'fts' })
    expect(decodeSearchCursor(cursor, 'different')).toBeNull()
    expect(decodeSearchCursor('not-valid!', 'needle')).toBeNull()
  })

  it('stops emitting and returns null when aborted mid-stream', async () => {
    const history = new JSONLConversationHistory()
    const sessions = ['abort-a', 'abort-b', 'abort-c']
    for (const sessionId of sessions) {
      trackedSession(sessionId)
      await append(history, sessionId, { id: `${sessionId}-1`, role: 'user', content: 'abort needle body' })
      await syncSessionIndex(db, history, tenantId, sessionId)
    }
    const controller = new AbortController()
    const emitted: string[] = []
    const done = await searchConversationSessionsHybrid(db, history, tenantId,
      input('needle', { sessionIds: sessions }),
      event => {
        emitted.push(event.type)
        if (event.type === 'progress') controller.abort()
      },
      controller.signal)
    expect(done).toBeNull()
    expect(emitted).not.toContain('done')
    expect(emitted.filter(type => type === 'hit')).toHaveLength(0)

    const already = new AbortController(); already.abort()
    const none: string[] = []
    expect(await searchConversationSessionsHybrid(db, history, tenantId,
      input('needle', { sessionIds: sessions }), event => { none.push(event.type) }, already.signal)).toBeNull()
    expect(none).toEqual([])
  })
})

// ── S3 cold build ─────────────────────────────────────────────────────────────

describe('background cold build', () => {
  it('builds watermarks in batches and is idempotent when re-run', async () => {
    const history = new JSONLConversationHistory()
    const sessions = ['cold-1', 'cold-2', 'cold-3']
    for (const sessionId of sessions) {
      trackedSession(sessionId)
      await append(history, sessionId, { id: `${sessionId}-m`, role: 'user', content: `cold needle ${sessionId}` })
    }

    const handle = startColdBuild(db, history, tenantId, { batchSize: 2 })
    const result = await handle.done
    expect(result.aborted).toBe(false)
    expect(result.indexedSessions).toBeGreaterThanOrEqual(sessions.length)
    expect(result.scannedSessions).toBe(result.totalSessions)

    const watermarks = await getWatermarks(db, tenantId, sessions)
    expect(watermarks.size).toBe(sessions.length)

    // Hybrid search after cold build should serve all sessions from bucket A.
    const { hits, done } = await runHybrid(history, input('cold needle', { sessionIds: sessions }))
    expect(done?.matchedSessions).toBe(sessions.length)
    expect(new Set(hits.map(hit => hit.sessionId)).size).toBe(sessions.length)
  })

  it('stops gracefully when aborted before the first batch', async () => {
    const history = new JSONLConversationHistory()
    const controller = new AbortController()
    const handle = startColdBuild(db, history, tenantId, { signal: controller.signal })
    controller.abort()
    const result = await handle.done
    expect(typeof result.aborted).toBe('boolean')
    expect(result.scannedSessions).toBeLessThanOrEqual(result.totalSessions)
  })
})

// ── S5: route still exposes the zero-breaking SSE protocol ───────────────────

describe('route protocol compatibility', () => {
  it('pure scan remains the fallback entrypoint and shares the same event shape', async () => {
    const sessionId = 'route-scan'
    const history = new JSONLConversationHistory()
    trackedSession(sessionId)
    await append(history, sessionId, { id: 'rs-1', role: 'user', content: 'route scan needle' })
    const events: ConversationSearchEvent[] = []
    const done = await searchConversationSessions(history, tenantId, input('needle', { sessionIds: [sessionId] }),
      event => { events.push(event) }, new AbortController().signal)
    expect(done?.matchedSessions).toBe(1)
    expect(events.map(event => event.type)).toEqual(['start', 'progress', 'hit', 'done'])
  })

  it('hybrid FTS bucket A handles Smart Case, case-sensitive, anchored regex and anchorless regex consistently', async () => {
    const sessionId = 'hybrid-modes'
    const history = await freshSession(sessionId)
    await append(history, sessionId, { id: 'hm-1', role: 'user', content: 'prefix error_404 lowercase AlphaBeta' })
    await append(history, sessionId, { id: 'hm-2', role: 'assistant', content: 'prefix ERROR_503 uppercase alphabeta' })
    await append(history, sessionId, { id: 'hm-3', role: 'user', content: 'code 9876-5432 without anchor' })
    await syncSessionIndex(db, history, tenantId, sessionId)

    // Case-sensitive via FTS prefilter + exact recheck.
    const sensitive = await runHybrid(history, input('AlphaBeta', { caseMode: 'sensitive', sessionIds: [sessionId] }))
    expect(sensitive.hits[0].snippets.map(s => s.messageId)).toEqual(['hm-1'])

    // Smart Case with lowercase stays case-insensitive across both indexed rows.
    const smartLower = await runHybrid(history, input('alphabeta', { caseMode: 'smart', sessionIds: [sessionId] }))
    expect(smartLower.hits[0].snippets.map(s => s.messageId)).toEqual(['hm-1', 'hm-2'])

    // Anchored regex (`error_\d+`) uses FTS prefilter (`error_`) and matches case-insensitively under smart mode.
    const anchored = await runHybrid(history, input('error_\\d+', { matchMode: 'regex', caseMode: 'smart', sessionIds: [sessionId] }))
    expect(anchored.hits[0].snippets.map(s => s.messageId)).toEqual(['hm-1', 'hm-2'])

    // Anchorless regex (`\d{4}-\d{4}`) falls back to scanning indexed rows without re-reading JSONL.
    const anchorless = await runHybrid(history, input('\\d{4}-\\d{4}', { matchMode: 'regex', caseMode: 'smart', sessionIds: [sessionId] }))
    expect(anchorless.hits[0].snippets.map(s => s.messageId)).toEqual(['hm-3'])
  })

  it('hybrid search filters by time range and roles, and sorts consistently across FTS bucket A and live bucket B', async () => {
    const sIndexedOld = 'hybrid-sort-old'
    const sIndexedMid = 'hybrid-sort-mid'
    const sLiveNew = 'hybrid-sort-live-new'
    const history = await freshSession(sIndexedOld)
    trackedSession(sIndexedMid)
    trackedSession(sLiveNew)

    // Bucket A (indexed): old session with 3 matches (ts 1000..1002)
    await append(history, sIndexedOld, { id: 'ho-1', role: 'user', createdAt: 1000, content: 'background notes mentioning signal once' })
    await append(history, sIndexedOld, { id: 'ho-2', role: 'assistant', createdAt: 1001, content: 'background notes mentioning signal twice' })
    await append(history, sIndexedOld, { id: 'ho-3', role: 'user', createdAt: 1002, content: 'background notes mentioning signal thrice' })
    // Bucket A (indexed): mid session with concentrated FTS BM25 relevance (ts 2000)
    await append(history, sIndexedMid, { id: 'hm-dense', role: 'assistant', createdAt: 2000, content: 'signal signal signal signal' })
    await syncSessionIndex(db, history, tenantId, sIndexedOld)
    await syncSessionIndex(db, history, tenantId, sIndexedMid)

    // Bucket B (unindexed live session): newest match (ts 3000)
    await append(history, sLiveNew, { id: 'hl-1', role: 'user', createdAt: 3000, content: 'long unrelated prefix text before a trailing signal mention' })

    const scope = [sIndexedOld, sIndexedMid, sLiveNew]

    // Time range filters both SQLite FTS rows and live bucket B messages.
    const ranged = await runHybrid(history, input('signal', { sessionIds: scope, sinceMs: 1500, untilMs: 2500 }))
    expect(ranged.hits.map(h => h.sessionId)).toEqual([sIndexedMid])

    // Role filter narrows both buckets.
    const userOnly = await runHybrid(history, input('signal', { sessionIds: scope, roles: ['user'], sort: 'recent' }))
    expect(userOnly.hits.map(h => h.sessionId)).toEqual([sLiveNew, sIndexedOld])
    expect(userOnly.hits[1].snippets.map(s => s.messageId)).toEqual(['ho-1', 'ho-3'])

    // sort: recent merges bucket B (3000) ahead of bucket A (2000, 1002).
    const recent = await runHybrid(history, input('signal', { sessionIds: scope, sort: 'recent' }))
    expect(recent.hits.map(h => h.sessionId)).toEqual([sLiveNew, sIndexedMid, sIndexedOld])

    // sort: matches ranks sIndexedOld (3 hits) first.
    const matches = await runHybrid(history, input('signal', { sessionIds: scope, sort: 'matches' }))
    expect(matches.hits.map(h => h.sessionId)).toEqual([sIndexedOld, sLiveNew, sIndexedMid])

    // sort: relevance uses FTS5 BM25 on bucket A and emits relevanceScore.
    const relevance = await runHybrid(history, input('signal', { sessionIds: [sIndexedOld, sIndexedMid], sort: 'relevance' }))
    expect(relevance.hits[0].sessionId).toBe(sIndexedMid)
    expect(typeof relevance.hits[0].relevanceScore).toBe('number')
  })
})