import type { Client, InStatement } from '@libsql/client'
import type { MessageRole } from '../../core/agent-context/types.js'

export type SearchIndexBackend = 'jsonl' | 'sqlite'
export type SearchIndexCompleteness = 'complete' | 'sqlite_compacted' | 'partial_read'

export interface IndexedMessage {
  messageId: string
  role: 'user' | 'assistant'
  content: string
  turnId?: string
  runId?: string
  createdAt?: number
}

export interface ConversationSearchWatermark {
  tenantId: string
  sessionId: string
  backend: SearchIndexBackend
  fileSize: number
  byteOffset: number
  mtimeMs: number
  lastSeq: number
  completeness: SearchIndexCompleteness
  indexedAt: number
  status: string
}

export interface IndexQueryRow extends IndexedMessage {
  sessionId: string
  /** Positive relevance score derived from FTS5 -bm25() when available. */
  bm25Score?: number
}

export interface QueryScope {
  sessionIds?: string[]
  roles?: MessageRole[]
  sinceMs?: number
  untilMs?: number
  includeBm25?: boolean
  limit?: number
}

const FTS_COLUMNS = 'message_id, session_id, turn_id, run_id, role, created_at, content'
const FTS_COLUMNS_WITH_BM25 = `${FTS_COLUMNS}, bm25(conversation_messages_fts) AS bm25_score`
const MAX_QUERY_ROWS = 100000
const INSERT_CHUNK = 200

function textOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

function rowToIndexQueryRow(row: Record<string, unknown>): IndexQueryRow {
  const rawBm25 = numberOrUndefined(row.bm25_score)
  // SQLite FTS5 bm25() returns lower (typically negative) values for better matches.
  const bm25Score = rawBm25 !== undefined ? -rawBm25 : undefined
  return {
    sessionId: String(row.session_id),
    messageId: String(row.message_id),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: typeof row.content === 'string' ? row.content : '',
    ...(textOrUndefined(row.turn_id) ? { turnId: textOrUndefined(row.turn_id) } : {}),
    ...(textOrUndefined(row.run_id) ? { runId: textOrUndefined(row.run_id) } : {}),
    ...(numberOrUndefined(row.created_at) !== undefined ? { createdAt: numberOrUndefined(row.created_at) } : {}),
    ...(bm25Score !== undefined ? { bm25Score } : {}),
  }
}

function appendScopeClauses(clauses: string[], args: Array<string | number>, options: QueryScope): boolean {
  if (options.sessionIds) {
    if (!options.sessionIds.length) return false
    clauses.push(`session_id IN (${options.sessionIds.map(() => '?').join(', ')})`)
    args.push(...options.sessionIds)
  }
  if (options.roles) {
    if (!options.roles.length) return false
    clauses.push(`role IN (${options.roles.map(() => '?').join(', ')})`)
    args.push(...options.roles)
  }
  if (options.sinceMs !== undefined) {
    clauses.push('created_at IS NOT NULL AND created_at >= ?')
    args.push(options.sinceMs)
  }
  if (options.untilMs !== undefined) {
    clauses.push('created_at IS NOT NULL AND created_at <= ?')
    args.push(options.untilMs)
  }
  return true
}

/**
 * Replace a session's indexed rows. Used by full rebuilds so removed messages
 * (tombstones, compaction, clear) disappear from the index too.
 */
export async function deleteSessionIndex(db: Client, tenantId: string, sessionId: string): Promise<void> {
  await db.execute({ sql: 'DELETE FROM conversation_messages_fts WHERE tenant_id = ? AND session_id = ?', args: [tenantId, sessionId] })
}

/** Insert or refresh individual messages, keeping unrelated rows untouched. */
export async function upsertSessionMessages(
  db: Client,
  tenantId: string,
  sessionId: string,
  messages: IndexedMessage[],
): Promise<number> {
  if (!messages.length) return 0
  const statements: InStatement[] = []
  for (const message of messages) {
    statements.push({
      sql: 'DELETE FROM conversation_messages_fts WHERE tenant_id = ? AND session_id = ? AND message_id = ?',
      args: [tenantId, sessionId, message.messageId],
    })
    statements.push({
      sql: `INSERT INTO conversation_messages_fts
        (content, tenant_id, session_id, message_id, turn_id, run_id, role, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        message.content,
        tenantId,
        sessionId,
        message.messageId,
        message.turnId ?? null,
        message.runId ?? null,
        message.role,
        message.createdAt ?? null,
      ],
    })
  }
  for (let offset = 0; offset < statements.length; offset += INSERT_CHUNK * 2) {
    await db.batch(statements.slice(offset, offset + INSERT_CHUNK * 2), 'write')
  }
  return messages.length
}

/** Full-text query for 3+ character queries (trigram substring semantics). */
export async function queryFts(
  db: Client,
  tenantId: string,
  query: string,
  options: QueryScope = {},
): Promise<IndexQueryRow[]> {
  const phrase = `"${query.replace(/"/g, '""')}"`
  const clauses = ['conversation_messages_fts MATCH ?', 'tenant_id = ?']
  const args: Array<string | number> = [phrase, tenantId]
  if (!appendScopeClauses(clauses, args, options)) return []
  const limit = Math.min(Math.max(1, options.limit ?? MAX_QUERY_ROWS), MAX_QUERY_ROWS)
  const columns = options.includeBm25 ? FTS_COLUMNS_WITH_BM25 : FTS_COLUMNS
  const orderBy = options.includeBm25 ? 'bm25_score ASC, rowid ASC' : 'rowid'
  const result = await db.execute({
    sql: `SELECT ${columns} FROM conversation_messages_fts WHERE ${clauses.join(' AND ')} ORDER BY ${orderBy} LIMIT ?`,
    args: [...args, limit],
  })
  return result.rows.map(row => rowToIndexQueryRow(row as Record<string, unknown>))
}

/**
 * SQLite-side filter for short (1-2 char) queries or builds without trigram.
 * instr() avoids LIKE wildcard escaping surprises on user input.
 */
export async function queryShortTerm(
  db: Client,
  tenantId: string,
  query: string,
  options: QueryScope = {},
): Promise<IndexQueryRow[]> {
  const clauses = ['tenant_id = ?', 'instr(lower(content), lower(?)) > 0']
  const args: Array<string | number> = [tenantId, query]
  if (!appendScopeClauses(clauses, args, options)) return []
  const limit = Math.min(Math.max(1, options.limit ?? MAX_QUERY_ROWS), MAX_QUERY_ROWS)
  const result = await db.execute({
    sql: `SELECT ${FTS_COLUMNS} FROM conversation_messages_fts WHERE ${clauses.join(' AND ')} ORDER BY rowid LIMIT ?`,
    args: [...args, limit],
  })
  return result.rows.map(row => rowToIndexQueryRow(row as Record<string, unknown>))
}

/**
 * Scan indexed message bodies directly when a regex query has no sound 3+ char
 * literal anchor for FTS5 prefiltering. Still avoids re-reading JSONL archives.
 */
export async function queryIndexedRows(
  db: Client,
  tenantId: string,
  options: QueryScope = {},
): Promise<IndexQueryRow[]> {
  const clauses = ['tenant_id = ?']
  const args: Array<string | number> = [tenantId]
  if (!appendScopeClauses(clauses, args, options)) return []
  const limit = Math.min(Math.max(1, options.limit ?? MAX_QUERY_ROWS), MAX_QUERY_ROWS)
  const result = await db.execute({
    sql: `SELECT ${FTS_COLUMNS} FROM conversation_messages_fts WHERE ${clauses.join(' AND ')} ORDER BY rowid LIMIT ?`,
    args: [...args, limit],
  })
  return result.rows.map(row => rowToIndexQueryRow(row as Record<string, unknown>))
}

function rowToWatermark(row: Record<string, unknown>): ConversationSearchWatermark {
  return {
    tenantId: String(row.tenant_id),
    sessionId: String(row.session_id),
    backend: row.backend === 'sqlite' ? 'sqlite' : 'jsonl',
    fileSize: Number(row.file_size ?? 0),
    byteOffset: Number(row.byte_offset ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    lastSeq: Number(row.last_seq ?? 0),
    completeness: row.completeness === 'partial_read' || row.completeness === 'sqlite_compacted'
      ? row.completeness as SearchIndexCompleteness
      : 'complete',
    indexedAt: Number(row.indexed_at ?? 0),
    status: String(row.status ?? 'ok'),
  }
}

export async function getWatermarks(
  db: Client,
  tenantId: string,
  sessionIds?: string[],
): Promise<Map<string, ConversationSearchWatermark>> {
  const clauses = ['tenant_id = ?']
  const args: string[] = [tenantId]
  if (sessionIds) {
    if (!sessionIds.length) return new Map()
    clauses.push(`session_id IN (${sessionIds.map(() => '?').join(', ')})`)
    args.push(...sessionIds)
  }
  const result = await db.execute({
    sql: `SELECT tenant_id, session_id, backend, file_size, byte_offset, mtime_ms, last_seq, completeness, indexed_at, status
      FROM conversation_search_watermark WHERE ${clauses.join(' AND ')}`,
    args,
  })
  const out = new Map<string, ConversationSearchWatermark>()
  for (const row of result.rows) {
    const watermark = rowToWatermark(row as Record<string, unknown>)
    out.set(watermark.sessionId, watermark)
  }
  return out
}

export async function getWatermark(
  db: Client,
  tenantId: string,
  sessionId: string,
): Promise<ConversationSearchWatermark | null> {
  const map = await getWatermarks(db, tenantId, [sessionId])
  return map.get(sessionId) ?? null
}

export async function upsertWatermark(db: Client, watermark: ConversationSearchWatermark): Promise<void> {
  await db.execute({
    sql: `INSERT INTO conversation_search_watermark
      (tenant_id, session_id, backend, file_size, byte_offset, mtime_ms, last_seq, completeness, indexed_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, session_id) DO UPDATE SET
        backend = excluded.backend,
        file_size = excluded.file_size,
        byte_offset = excluded.byte_offset,
        mtime_ms = excluded.mtime_ms,
        last_seq = excluded.last_seq,
        completeness = excluded.completeness,
        indexed_at = excluded.indexed_at,
        status = excluded.status`,
    args: [
      watermark.tenantId,
      watermark.sessionId,
      watermark.backend,
      watermark.fileSize,
      watermark.byteOffset,
      watermark.mtimeMs,
      watermark.lastSeq,
      watermark.completeness,
      watermark.indexedAt,
      watermark.status,
    ],
  })
}

export async function deleteWatermark(db: Client, tenantId: string, sessionId: string): Promise<void> {
  await db.execute({ sql: 'DELETE FROM conversation_search_watermark WHERE tenant_id = ? AND session_id = ?', args: [tenantId, sessionId] })
}

export async function getFtsTokenizer(db: Client): Promise<'trigram' | 'unicode61' | null> {
  try {
    const result = await db.execute({ sql: 'SELECT value FROM conversation_search_meta WHERE key = ?', args: ['fts_tokenizer'] })
    const value = result.rows[0]?.value
    if (value === 'trigram' || value === 'unicode61') return value
    return null
  } catch {
    return null
  }
}