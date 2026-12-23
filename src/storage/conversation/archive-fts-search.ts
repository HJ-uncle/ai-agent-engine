import fs from 'node:fs'
import type { Client } from '@libsql/client'
import type { HistorySearchOptions, HistorySearchResult, Message } from '../../core/agent-context/types.js'
import * as searchIndexRepo from './search-index-repo.js'
import { isSearchIndexAvailable } from './search-index-sync.js'

const CHUNK_SIZE = 1024 * 1024
const MAX_TAIL_BYTES = 4 * 1024 * 1024
const MAX_FTS_CANDIDATES = 5000
const MAX_CHUNK_UUID_SCAN = 64

const BUF_UUID_PREFIX = Buffer.from('"uuid":"')
const BUF_TYPE_UPDATE = Buffer.from('"type":"update"')
const BUF_TYPE_TOMBSTONE = Buffer.from('"type":"tombstone"')
const BUF_TYPE_TOOL = Buffer.from('"type":"tool"')
const BUF_TYPE_SYSTEM = Buffer.from('"type":"system"')
const BUF_MODEL_INPUT = Buffer.from('"modelInputContent"')

export interface ArchiveJsonlRow {
  uuid: string
  type: string
  dbSeq: number
  conversationId?: string
  targetUuid?: string
  scope?: string
  afterSeq?: number
  payload?: unknown
}

export interface ArchiveFtsSearchInput<TRow extends ArchiveJsonlRow> {
  db: Client
  file: string
  ctx: { tenantId: string; sessionId: string }
  options: HistorySearchOptions
  parseScopedRow: (line: string) => TRow | undefined
  hydrateRow: (row: TRow) => TRow
  rowToMessage: (row: TRow) => Message
  collectUpdate: (updates: Map<string, TRow>, row: TRow) => void
  applyUpdate: (message: Message, update: TRow, archive: boolean) => void
  truncateFilter: (cuts: Array<{ ordinal: number; afterSeq: number }>) => (seq: number, ordinal: number) => boolean
}

function isNonBlankAscii(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const b = buf[i]
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) return true
  }
  return false
}

function extractLineUuid(lineBuf: Buffer): string | undefined {
  const headEnd = Math.min(lineBuf.length, 256)
  const head = lineBuf.subarray(0, headEnd)
  const pos = head.indexOf(BUF_UUID_PREFIX)
  if (pos === -1) return undefined
  const valueStart = pos + BUF_UUID_PREFIX.length
  const quoteEnd = head.indexOf(0x22, valueStart)
  if (quoteEnd === -1 || quoteEnd <= valueStart) return undefined
  return head.toString('latin1', valueStart, quoteEnd)
}

function matchesArchiveMessage(message: Message, queryLower: string): boolean {
  const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
  if (text.toLocaleLowerCase().includes(queryLower)) return true
  const inputText = typeof message.modelInputContent === 'string'
    ? message.modelInputContent
    : JSON.stringify(message.modelInputContent ?? '')
  return inputText.toLocaleLowerCase().includes(queryLower)
}

function isFtsQueryEligible(rawQuery: string, options: HistorySearchOptions): boolean {
  if (!rawQuery) return false
  if (options.messageId || options.messageIds !== undefined) return false
  if (options.role === 'tool' || options.role === 'system') return false
  // JSON syntax punctuation may match serialized array-content keys that FTS plain-text extraction does not index.
  if (/[{}"]/.test(rawQuery)) return false
  // SQLite built-in lower() only folds ASCII letters; non-ASCII case-sensitive letters fall back to JS scan.
  if (/[^\x00-\x7f]/.test(rawQuery) && rawQuery.toLocaleLowerCase() !== rawQuery.toLocaleUpperCase()) return false
  return true
}

/**
 * Single-session FTS5 + incremental JSONL tail hybrid search for `searchArchive`.
 *
 * Returns `null` whenever FTS5 is unavailable, stale beyond safe bounds, or cannot
 * guarantee 100% parity with full JSONL archive scan so caller can transparently fall back.
 */
export async function trySearchArchiveWithFts<TRow extends ArchiveJsonlRow>(
  input: ArchiveFtsSearchInput<TRow>,
): Promise<HistorySearchResult | null> {
  const { db, file, ctx, options } = input
  const rawQuery = options.query ?? ''
  if (!isFtsQueryEligible(rawQuery, options)) return null

  let available = false
  try {
    available = await isSearchIndexAvailable(db)
  } catch {
    return null
  }
  if (!available) return null

  let wm: Awaited<ReturnType<typeof searchIndexRepo.getWatermark>>
  try {
    wm = await searchIndexRepo.getWatermark(db, ctx.tenantId, ctx.sessionId)
  } catch {
    return null
  }
  if (
    !wm ||
    wm.backend !== 'jsonl' ||
    wm.status !== 'ok' ||
    wm.completeness !== 'complete' ||
    wm.byteOffset <= 0 ||
    wm.byteOffset !== wm.fileSize
  ) {
    return null
  }

  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(file, 'r')
    const stat = await handle.stat()
    if (stat.size < wm.byteOffset) return null
    if (stat.size === wm.byteOffset && Math.abs(stat.mtimeMs - wm.mtimeMs) > 2) {
      // Same size with changed mtime may indicate in-place rewrite rather than append-only growth.
      return null
    }
    const tailBytes = stat.size - wm.byteOffset
    if (tailBytes > MAX_TAIL_BYTES) return null

    const tokenizer = await searchIndexRepo.getFtsTokenizer(db)
    const roles = options.role ? [options.role] : undefined
    const ftsHits = tokenizer === 'trigram' && rawQuery.length >= 3
      ? await searchIndexRepo.queryFts(db, ctx.tenantId, rawQuery, {
          sessionIds: [ctx.sessionId],
          roles,
          limit: MAX_FTS_CANDIDATES,
        })
      : await searchIndexRepo.queryShortTerm(db, ctx.tenantId, rawQuery, {
          sessionIds: [ctx.sessionId],
          roles,
          limit: MAX_FTS_CANDIDATES,
        })
    if (ftsHits.length >= MAX_FTS_CANDIDATES) return null

    const candidateIds = new Set<string>(ftsHits.map(hit => hit.messageId))

    // 1. Scan the unindexed incremental tail [wm.byteOffset, stat.size) first so newly appended
    //    messages, updates, deletes, and clears are guaranteed 100% visible with zero missed hits.
    const tailRows: TRow[] = []
    let tailClearIdx = -1
    let tailHasTruncate = false

    if (tailBytes > 0) {
      const tailBuf = Buffer.allocUnsafe(tailBytes)
      let readTotal = 0
      while (readTotal < tailBytes) {
        const { bytesRead } = await handle.read(tailBuf, readTotal, tailBytes - readTotal, wm.byteOffset + readTotal)
        if (bytesRead <= 0) break
        readTotal += bytesRead
      }
      const tailText = tailBuf.subarray(0, readTotal).toString('utf8')
      const lines = tailText.split(/\r?\n/)
      for (const line of lines) {
        if (!line.trim()) continue
        const row = input.parseScopedRow(line)
        if (!row) continue
        const idx = tailRows.length
        tailRows.push(row)
        if (row.type === 'update' && row.targetUuid) {
          // An unindexed tail update might mutate an earlier message so it now matches the query.
          candidateIds.add(row.targetUuid)
        } else if (row.type === 'tombstone') {
          if (row.scope === 'clear') tailClearIdx = idx
          else if (row.scope === 'truncate' && typeof row.afterSeq === 'number') tailHasTruncate = true
        }
      }
    }

    // 2. Scan indexed prefix [0, wm.byteOffset) with chunk-level SIMD prefiltering to hydrate only
    //    FTS-matched rows, historical updates/tombstones, and any unindexed roles/modelInputContent.
    //    If a clear tombstone occurred in the incremental tail, everything in the prefix is cleared.
    const updates = new Map<string, TRow>()
    const deleted = new Set<string>()
    const deletedTurns = new Set<string>()
    const truncations: Array<{ ordinal: number; afterSeq: number }> = []
    let clearAfter = -1
    const extractedRows: Array<{ row: TRow; ordinal: number }> = []
    let ordinal = 0

    if (tailClearIdx === -1) {
      const remainingCandidateBufs = candidateIds.size > 0 && candidateIds.size <= MAX_CHUNK_UUID_SCAN
        ? new Map<string, Buffer>(Array.from(candidateIds, id => [id, Buffer.from(id, 'ascii')]))
        : null
      const readBuf = Buffer.allocUnsafe(CHUNK_SIZE)
      let carry: Buffer = Buffer.alloc(0)
      let pos = 0

      const processChunkBuffer = (buf: Buffer) => {
        const hasControl = buf.includes(BUF_TYPE_UPDATE) || buf.includes(BUF_TYPE_TOMBSTONE)
        const hasUnindexedRole = !options.role && (buf.includes(BUF_TYPE_TOOL) || buf.includes(BUF_TYPE_SYSTEM))
        const hasModelInput = buf.includes(BUF_MODEL_INPUT)
        let hasCandidate = false
        if (remainingCandidateBufs) {
          for (const idBuf of remainingCandidateBufs.values()) {
            if (buf.includes(idBuf)) {
              hasCandidate = true
              break
            }
          }
        } else {
          hasCandidate = candidateIds.size > 0
        }

        if (!hasControl && !hasUnindexedRole && !hasModelInput && !hasCandidate) {
          // Fast skip: only advance ordinal if we might need accurate ordinals for clear/truncate.
          if (tailHasTruncate) {
            let lineStart = 0
            while (lineStart < buf.length) {
              const nl = buf.indexOf(0x0a, lineStart)
              const lineEnd = nl === -1 ? buf.length : nl
              if (isNonBlankAscii(buf, lineStart, lineEnd)) ordinal++
              if (nl === -1) break
              lineStart = nl + 1
            }
          }
          return
        }

        let lineStart = 0
        while (lineStart < buf.length) {
          const nl = buf.indexOf(0x0a, lineStart)
          const lineEnd = nl === -1 ? buf.length : nl
          const trimmedEnd = lineEnd > lineStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd
          if (isNonBlankAscii(buf, lineStart, trimmedEnd)) {
            const lineBuf = buf.subarray(lineStart, trimmedEnd)
            const curOrdinal = ordinal++
            let needParse = false
            let matchedUuid: string | undefined
            if (hasCandidate) {
              const uuid = extractLineUuid(lineBuf)
              if (uuid && candidateIds.has(uuid)) {
                needParse = true
                matchedUuid = uuid
              }
            }
            if (!needParse && hasControl && (lineBuf.includes(BUF_TYPE_UPDATE) || lineBuf.includes(BUF_TYPE_TOMBSTONE))) {
              needParse = true
            }
            if (!needParse && hasUnindexedRole && (lineBuf.includes(BUF_TYPE_TOOL) || lineBuf.includes(BUF_TYPE_SYSTEM))) {
              needParse = true
            }
            if (!needParse && hasModelInput && lineBuf.includes(BUF_MODEL_INPUT)) {
              needParse = true
            }
            if (needParse) {
              const row = input.parseScopedRow(lineBuf.toString('utf8'))
              if (row) {
                if (row.type === 'update' && row.targetUuid) {
                  input.collectUpdate(updates, input.hydrateRow(row))
                } else if (row.type === 'tombstone') {
                  if (row.scope === 'clear') clearAfter = Math.max(clearAfter, curOrdinal)
                  else if (row.scope === 'truncate' && typeof row.afterSeq === 'number') {
                    truncations.push({ ordinal: curOrdinal, afterSeq: row.afterSeq })
                  } else if (row.scope === 'message' && row.targetUuid) deleted.add(row.targetUuid)
                  else if (row.scope === 'conversation' && row.conversationId) deletedTurns.add(row.conversationId)
                } else if (row.payload && (row.type === 'user' || row.type === 'assistant' || row.type === 'tool' || row.type === 'system')) {
                  extractedRows.push({ row, ordinal: curOrdinal })
                  if (matchedUuid && remainingCandidateBufs) remainingCandidateBufs.delete(matchedUuid)
                }
              }
            }
          }
          if (nl === -1) break
          lineStart = nl + 1
        }
      }

      while (pos < wm.byteOffset) {
        const toRead = Math.min(CHUNK_SIZE, wm.byteOffset - pos)
        const { bytesRead } = await handle.read(readBuf, 0, toRead, pos)
        if (bytesRead <= 0) break
        pos += bytesRead
        const chunk = carry.length > 0
          ? Buffer.concat([carry, readBuf.subarray(0, bytesRead)])
          : readBuf.subarray(0, bytesRead)
        const lastNl = chunk.lastIndexOf(0x0a)
        if (lastNl === -1) {
          carry = Buffer.from(chunk)
        } else {
          processChunkBuffer(chunk.subarray(0, lastNl + 1))
          carry = lastNl + 1 < chunk.length ? Buffer.from(chunk.subarray(lastNl + 1)) : Buffer.alloc(0)
        }
      }
      if (carry.length > 0) processChunkBuffer(carry)
    }

    // 3. Merge tail metadata and message rows in exact chronological order.
    for (let i = 0; i < tailRows.length; i++) {
      const row = tailRows[i]
      const curOrdinal = ordinal++
      if (row.type === 'update' && row.targetUuid) {
        input.collectUpdate(updates, input.hydrateRow(row))
      } else if (row.type === 'tombstone') {
        if (row.scope === 'clear') clearAfter = Math.max(clearAfter, curOrdinal)
        else if (row.scope === 'truncate' && typeof row.afterSeq === 'number') {
          truncations.push({ ordinal: curOrdinal, afterSeq: row.afterSeq })
        } else if (row.scope === 'message' && row.targetUuid) deleted.add(row.targetUuid)
        else if (row.scope === 'conversation' && row.conversationId) deletedTurns.add(row.conversationId)
      } else if (row.payload && (row.type === 'user' || row.type === 'assistant' || row.type === 'tool' || row.type === 'system')) {
        extractedRows.push({ row, ordinal: curOrdinal })
      }
    }

    // 4. Re-verify exact query semantics, apply updates/tombstones/truncations, and paginate.
    const isTruncated = input.truncateFilter(truncations)
    const queryLower = rawQuery.toLocaleLowerCase()
    const offset = options.offset ?? 0
    const limit = options.limit ?? 10
    const messages: Message[] = []
    let totalMatches = 0

    for (const { row, ordinal: rowOrdinal } of extractedRows) {
      if (
        rowOrdinal <= clearAfter ||
        isTruncated(row.dbSeq, rowOrdinal) ||
        deleted.has(row.uuid) ||
        (row.conversationId && deletedTurns.has(row.conversationId))
      ) {
        continue
      }
      if (options.role && row.type !== options.role) continue
      const message = input.rowToMessage(row)
      const update = updates.get(row.uuid)
      if (update) input.applyUpdate(message, update, true)
      if (!matchesArchiveMessage(message, queryLower)) continue
      if (totalMatches >= offset && messages.length < limit) messages.push(message)
      totalMatches++
    }

    return {
      messages,
      totalMatches,
      nextOffset: offset + messages.length < totalMatches ? offset + messages.length : null,
      backend: 'jsonl',
    }
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}
