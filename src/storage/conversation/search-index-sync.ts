import fs from 'node:fs'
import path from 'node:path'
import type { Client } from '@libsql/client'
import type { ConversationHistory, Message } from '../../core/agent-context/types.js'
import {
  deleteSessionIndex,
  upsertSessionMessages,
  getWatermark,
  upsertWatermark,
  getWatermarks,
  type IndexedMessage,
  type ConversationSearchWatermark,
  type SearchIndexBackend,
  type SearchIndexCompleteness,
} from './search-index-repo.js'
import { extractMessageText, metadataTurnRun, parseStoredContent } from './search-text.js'

/** Prefix rows that invalidate a byte-offset incremental pass and force a rebuild. */
const REBUILD_ROW_TYPES = new Set(['update', 'tombstone', 'summary', 'clear'])

/**
 * Resolve the JSONL archive location the same way JSONLConversationHistory does.
 * Kept as a helper so the indexer can stat files without constructing a history.
 */
export function resolveHistoryDataDir(): string {
  const dataDir = process.env.AETHER_HISTORY_DATA_DIR ?? process.env.AETHER_ASSOCIATED_DB ?? process.env.DATA_DIR ?? './data/agent.db'
  return path.resolve(dataDir)
}

export function jsonlSessionsRoot(): string {
  return path.join(path.dirname(resolveHistoryDataDir()), 'sessions')
}

export function jsonlSessionFilePath(tenantId: string, sessionId: string): string {
  return path.join(jsonlSessionsRoot(), tenantId, `${sessionId}.jsonl`)
}

export function historySearchBackend(history: ConversationHistory): SearchIndexBackend {
  return (history as { retainsArchive?: boolean }).retainsArchive === true ? 'jsonl' : 'sqlite'
}

function messageCompleteness(messages: Message[]): SearchIndexCompleteness {
  return messages.some(message => message.role === 'system' && message.metadata?.isCompactSummary)
    ? 'sqlite_compacted'
    : 'complete'
}

function toIndexedMessage(message: Message, fallbackId: string): IndexedMessage | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null
  const text = extractMessageText(message.content)
  if (!text) return null
  const conversationId = (message as Message & { conversationId?: string }).conversationId
  const ids = metadataTurnRun(message, typeof conversationId === 'string' ? conversationId : undefined)
  return {
    messageId: message.id || fallbackId,
    role: message.role,
    content: text,
    ...(ids.turnId ? { turnId: ids.turnId } : {}),
    ...(ids.runId ? { runId: ids.runId } : {}),
    ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}),
  }
}

async function loadArchiveMessages(history: ConversationHistory, tenantId: string, sessionId: string): Promise<Message[]> {
  if (typeof history.getArchive === 'function') {
    try {
      const archive = await history.getArchive({ tenantId, sessionId })
      return archive.messages
    } catch {
      // Fall through to the compact projection; completeness still reflects what we read.
    }
  }
  return history.getFullHistory({ tenantId, sessionId })
}

function readByteRange(file: string, start: number, end: number): Buffer {
  const length = Math.max(0, end - start)
  const buffer = Buffer.allocUnsafe(length)
  const fd = fs.openSync(file, 'r')
  try {
    let read = 0
    while (read < length) {
      const next = fs.readSync(fd, buffer, read, length - read, start + read)
      if (!next) break
      read += next
    }
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
}

interface JsonlIndexRow {
  uuid?: string
  type?: string
  tenantId?: string
  sessionId?: string
  dbSeq?: number
  conversationId?: string
  payload?: Record<string, unknown>
}

function jsonlRowToIndexed(row: JsonlIndexRow, tenantId: string, sessionId: string, fallbackIndex: number): IndexedMessage | null {
  if (row.tenantId !== tenantId || row.sessionId !== sessionId) return null
  const payload = row.payload
  if (!payload || typeof payload !== 'object') return null
  const role = (typeof payload.role === 'string' ? payload.role : row.type) as Message['role'] | undefined
  if (role !== 'user' && role !== 'assistant') return null
  const content = parseStoredContent(role, payload.content)
  const text = extractMessageText(content)
  if (!text) return null
  const metadata = payload.metadata && typeof payload.metadata === 'object'
    ? payload.metadata as Record<string, unknown>
    : undefined
  const turnId = typeof metadata?.turnId === 'string' && metadata.turnId
    ? metadata.turnId
    : typeof payload.conversationId === 'string' && payload.conversationId
      ? payload.conversationId
      : typeof row.conversationId === 'string' && row.conversationId
        ? row.conversationId
        : undefined
  const runId = typeof metadata?.rootRunId === 'string' && metadata.rootRunId
    ? metadata.rootRunId
    : typeof metadata?.runId === 'string' && metadata.runId
      ? metadata.runId
      : undefined
  const messageId = typeof payload.id === 'string' && payload.id
    ? payload.id
    : typeof row.uuid === 'string' && row.uuid
      ? row.uuid
      : `row-${fallbackIndex}`
  return {
    messageId,
    role,
    content: text,
    ...(turnId ? { turnId } : {}),
    ...(runId ? { runId } : {}),
    ...(typeof payload.createdAt === 'number' && Number.isFinite(payload.createdAt) ? { createdAt: payload.createdAt } : {}),
  }
}

export interface SyncSessionResult {
  status: 'indexed' | 'rebuilt' | 'skipped' | 'removed'
  indexedMessages: number
  watermark?: ConversationSearchWatermark
}

async function rebuildJsonlSession(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionId: string,
  stat: fs.Stats,
): Promise<SyncSessionResult> {
  const messages = await loadArchiveMessages(history, tenantId, sessionId)
  const indexed: IndexedMessage[] = []
  messages.forEach((message, index) => {
    const item = toIndexedMessage(message, `msg-${index}`)
    if (item) indexed.push(item)
  })
  await deleteSessionIndex(db, tenantId, sessionId)
  await upsertSessionMessages(db, tenantId, sessionId, indexed)
  const watermark: ConversationSearchWatermark = {
    tenantId,
    sessionId,
    backend: 'jsonl',
    fileSize: stat.size,
    byteOffset: stat.size,
    mtimeMs: stat.mtimeMs,
    lastSeq: 0,
    completeness: messageCompleteness(messages),
    indexedAt: Date.now(),
    status: 'ok',
  }
  await upsertWatermark(db, watermark)
  return { status: 'rebuilt', indexedMessages: indexed.length, watermark }
}

/**
 * Incremental pass reads only bytes appended after the stored offset. Returns
 * null when the appended segment needs a full rebuild (edits/tombstones/etc).
 */
async function incrementalJsonlSession(
  db: Client,
  tenantId: string,
  sessionId: string,
  file: string,
  stat: fs.Stats,
  watermark: ConversationSearchWatermark,
): Promise<SyncSessionResult | null> {
  const chunk = readByteRange(file, watermark.byteOffset, stat.size)
  if (!chunk.length) return { status: 'skipped', indexedMessages: 0, watermark }
  let lastNewline = -1
  for (let index = chunk.length - 1; index >= 0; index--) {
    if (chunk[index] === 10) { lastNewline = index; break }
  }
  // A trailing partial line is left for the next pass; do not advance past it.
  if (lastNewline < 0) return { status: 'skipped', indexedMessages: 0, watermark }
  const completeBytes = chunk.subarray(0, lastNewline + 1)
  const text = completeBytes.toString('utf8')
  const lines = text.split('\n')
  const indexed: IndexedMessage[] = []
  let maxSeq = watermark.lastSeq
  let ordinal = 0
  for (const line of lines) {
    if (!line.trim()) continue
    let row: JsonlIndexRow
    try {
      row = JSON.parse(line) as JsonlIndexRow
    } catch {
      return null // corrupt/rewritten segment: rebuild from the archive
    }
    if (!row || typeof row !== 'object') continue
    if (typeof row.dbSeq === 'number' && Number.isFinite(row.dbSeq)) maxSeq = Math.max(maxSeq, row.dbSeq)
    if (row.tenantId !== tenantId || row.sessionId !== sessionId) { ordinal++; continue }
    if (row.type && REBUILD_ROW_TYPES.has(row.type)) return null
    if (row.type === 'usage') { ordinal++; continue }
    const item = jsonlRowToIndexed(row, tenantId, sessionId, watermark.byteOffset + ordinal)
    if (item) indexed.push(item)
    ordinal++
  }
  if (indexed.length) await upsertSessionMessages(db, tenantId, sessionId, indexed)
  const nextWatermark: ConversationSearchWatermark = {
    ...watermark,
    backend: 'jsonl',
    fileSize: stat.size,
    byteOffset: watermark.byteOffset + completeBytes.length,
    mtimeMs: stat.mtimeMs,
    lastSeq: maxSeq,
    indexedAt: Date.now(),
    status: 'ok',
  }
  await upsertWatermark(db, nextWatermark)
  return { status: 'indexed', indexedMessages: indexed.length, watermark: nextWatermark }
}

async function syncJsonlSession(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionId: string,
  options: { force?: boolean },
): Promise<SyncSessionResult> {
  const file = jsonlSessionFilePath(tenantId, sessionId)
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    await deleteSessionIndex(db, tenantId, sessionId)
    return { status: 'removed', indexedMessages: 0 }
  }
  const watermark = options.force ? null : await getWatermark(db, tenantId, sessionId)
  if (
    watermark && watermark.backend === 'jsonl' && watermark.status === 'ok'
    && stat.size === watermark.byteOffset && stat.size === watermark.fileSize
    && stat.mtimeMs === watermark.mtimeMs
  ) {
    return { status: 'skipped', indexedMessages: 0, watermark }
  }
  const truncated = Boolean(
    watermark && watermark.backend === 'jsonl'
    && (stat.size < watermark.byteOffset || stat.size < watermark.fileSize),
  )
  const canIncrement = Boolean(
    watermark && watermark.backend === 'jsonl' && watermark.status === 'ok' && !truncated
    && watermark.byteOffset >= 0 && watermark.byteOffset < stat.size,
  )
  if (canIncrement && watermark) {
    const incremental = await incrementalJsonlSession(db, tenantId, sessionId, file, stat, watermark)
    if (incremental) return incremental
  }
  return rebuildJsonlSession(db, history, tenantId, sessionId, stat)
}

interface SqliteConversationRow {
  id?: number | bigint
  message_id?: string | null
  role?: string
  content?: string
  created_at?: number | null
  metadata?: string | null
  conversation_id?: string | null
}

function sqliteRowToIndexed(row: SqliteConversationRow): IndexedMessage | null {
  const role = row.role
  if (role !== 'user' && role !== 'assistant') return null
  const content = parseStoredContent(role, row.content)
  const text = extractMessageText(content)
  if (!text) return null
  let metadata: Record<string, unknown> | undefined
  if (typeof row.metadata === 'string' && row.metadata) {
    try { metadata = JSON.parse(row.metadata) as Record<string, unknown> } catch { /* malformed metadata */ }
  }
  const turnId = typeof metadata?.turnId === 'string' && metadata.turnId
    ? metadata.turnId
    : typeof row.conversation_id === 'string' && row.conversation_id
      ? row.conversation_id
      : undefined
  const runId = typeof metadata?.rootRunId === 'string' && metadata.rootRunId
    ? metadata.rootRunId
    : typeof metadata?.runId === 'string' && metadata.runId
      ? metadata.runId
      : undefined
  const id = typeof row.message_id === 'string' && row.message_id ? row.message_id : `sqlite-${String(row.id ?? '')}`
  return {
    messageId: id,
    role,
    content: text,
    ...(turnId ? { turnId } : {}),
    ...(runId ? { runId } : {}),
    ...(row.created_at != null && Number.isFinite(Number(row.created_at)) ? { createdAt: Number(row.created_at) * 1000 } : {}),
  }
}

async function maxSqliteSeq(db: Client, tenantId: string, sessionId: string): Promise<number> {
  const result = await db.execute({
    sql: 'SELECT COALESCE(MAX(id), 0) AS max_id FROM conversations WHERE tenant_id = ? AND session_id = ?',
    args: [tenantId, sessionId],
  })
  return Number(result.rows[0]?.max_id ?? 0)
}

async function syncSqliteSession(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionId: string,
  options: { force?: boolean },
): Promise<SyncSessionResult> {
  const maxSeq = await maxSqliteSeq(db, tenantId, sessionId)
  const watermark = options.force ? null : await getWatermark(db, tenantId, sessionId)
  if (watermark && watermark.backend === 'sqlite' && watermark.status === 'ok' && watermark.lastSeq >= maxSeq) {
    return { status: 'skipped', indexedMessages: 0, watermark }
  }
  if (watermark && watermark.backend === 'sqlite' && watermark.status === 'ok' && watermark.lastSeq < maxSeq) {
    const result = await db.execute({
      sql: `SELECT id, message_id, role, content, created_at, metadata, conversation_id
        FROM conversations WHERE tenant_id = ? AND session_id = ? AND id > ? ORDER BY id`,
      args: [tenantId, sessionId, watermark.lastSeq],
    })
    const indexed: IndexedMessage[] = []
    for (const row of result.rows) {
      const item = sqliteRowToIndexed(row as unknown as SqliteConversationRow)
      if (item) indexed.push(item)
    }
    await upsertSessionMessages(db, tenantId, sessionId, indexed)
    const nextWatermark: ConversationSearchWatermark = {
      ...watermark,
      backend: 'sqlite',
      lastSeq: maxSeq,
      indexedAt: Date.now(),
      status: 'ok',
    }
    await upsertWatermark(db, nextWatermark)
    return { status: 'indexed', indexedMessages: indexed.length, watermark: nextWatermark }
  }
  const messages = await loadArchiveMessages(history, tenantId, sessionId)
  const indexed: IndexedMessage[] = []
  messages.forEach((message, index) => {
    const item = toIndexedMessage(message, `msg-${index}`)
    if (item) indexed.push(item)
  })
  await deleteSessionIndex(db, tenantId, sessionId)
  await upsertSessionMessages(db, tenantId, sessionId, indexed)
  const fullWatermark: ConversationSearchWatermark = {
    tenantId,
    sessionId,
    backend: 'sqlite',
    fileSize: 0,
    byteOffset: 0,
    mtimeMs: 0,
    lastSeq: maxSeq,
    completeness: messageCompleteness(messages),
    indexedAt: Date.now(),
    status: 'ok',
  }
  await upsertWatermark(db, fullWatermark)
  return { status: 'rebuilt', indexedMessages: indexed.length, watermark: fullWatermark }
}

/** Sync one session: incremental when watermarks are usable, otherwise full rebuild. */
export async function syncSessionIndex(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionId: string,
  options: { force?: boolean } = {},
): Promise<SyncSessionResult> {
  const backend = historySearchBackend(history)
  if (backend === 'jsonl') return syncJsonlSession(db, history, tenantId, sessionId, options)
  return syncSqliteSession(db, history, tenantId, sessionId, options)
}

/** True when the watermark still matches the live source (no pending appends/edits). */
export async function isSessionIndexFresh(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionId: string,
  watermark?: ConversationSearchWatermark | null,
): Promise<boolean> {
  const wm = watermark === undefined ? await getWatermark(db, tenantId, sessionId) : watermark
  if (!wm || wm.status !== 'ok') return false
  const backend = historySearchBackend(history)
  if (wm.backend !== backend) return false
  if (backend === 'jsonl') {
    let stat: fs.Stats
    try {
      stat = fs.statSync(jsonlSessionFilePath(tenantId, sessionId))
    } catch {
      return false
    }
    return stat.size === wm.byteOffset && stat.size === wm.fileSize && stat.mtimeMs === wm.mtimeMs
  }
  return wm.lastSeq >= await maxSqliteSeq(db, tenantId, sessionId)
}

/** Returns the session ids whose index is currently fresh for this tenant. */
export async function listFreshIndexedSessions(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionIds: string[],
): Promise<Set<string>> {
  const fresh = new Set<string>()
  if (!sessionIds.length) return fresh
  const watermarks = await getWatermarks(db, tenantId, sessionIds)
  for (const sessionId of sessionIds) {
    const wm = watermarks.get(sessionId)
    if (!wm) continue
    if (await isSessionIndexFresh(db, history, tenantId, sessionId, wm)) fresh.add(sessionId)
  }
  return fresh
}

export interface ColdBuildOptions {
  batchSize?: number
  signal?: AbortSignal
  onProgress?: (progress: {
    scannedSessions: number
    totalSessions: number
    indexedSessions: number
    skippedSessions: number
  }) => void
}

export interface ColdBuildResult {
  totalSessions: number
  scannedSessions: number
  indexedSessions: number
  skippedSessions: number
  aborted: boolean
}

export interface ColdBuildHandle {
  stop: () => void
  done: Promise<ColdBuildResult>
}

/**
 * Background cold build: indexes sessions in batches and yields to the event
 * loop between batches so interactive requests stay responsive.
 */
export function startColdBuild(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  options: ColdBuildOptions = {},
): ColdBuildHandle {
  const internal = new AbortController()
  if (options.signal) {
    if (options.signal.aborted) internal.abort()
    else options.signal.addEventListener('abort', () => internal.abort(), { once: true })
  }
  const stop = () => internal.abort()
  const batchSize = Math.max(1, options.batchSize ?? 20)
  const done = (async (): Promise<ColdBuildResult> => {
    const sessions = (await history.listSessions(tenantId)).map(item => item.sessionId)
    const totalSessions = sessions.length
    let scannedSessions = 0
    let indexedSessions = 0
    let skippedSessions = 0
    const snapshot = (aborted: boolean): ColdBuildResult => ({
      totalSessions, scannedSessions, indexedSessions, skippedSessions, aborted,
    })
    for (let offset = 0; offset < sessions.length; offset += batchSize) {
      if (internal.signal.aborted) return snapshot(true)
      const batch = sessions.slice(offset, offset + batchSize)
      for (const sessionId of batch) {
        if (internal.signal.aborted) return snapshot(true)
        try {
          const result = await syncSessionIndex(db, history, tenantId, sessionId)
          if (result.status === 'indexed' || result.status === 'rebuilt') indexedSessions++
          else if (result.status === 'skipped') skippedSessions++
        } catch {
          // One unreadable session must not abort the whole cold build.
        }
        scannedSessions++
        options.onProgress?.({ scannedSessions, totalSessions, indexedSessions, skippedSessions })
      }
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    return snapshot(false)
  })()
  return { stop, done }
}

export async function runColdBuild(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  options: ColdBuildOptions = {},
): Promise<ColdBuildResult> {
  return startColdBuild(db, history, tenantId, options).done
}

/** Schema preflight used before preferring the hybrid search path. */
export async function isSearchIndexAvailable(db: Client): Promise<boolean> {
  try {
    const result = await db.execute(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('conversation_messages_fts', 'conversation_search_watermark', 'conversation_search_meta')",
    )
    const names = new Set(result.rows.map(row => String(row.name)))
    return names.has('conversation_messages_fts') && names.has('conversation_search_watermark') && names.has('conversation_search_meta')
  } catch {
    return false
  }
}