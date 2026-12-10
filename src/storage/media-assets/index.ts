/**
 * Immutable session-scoped media asset store.
 * Stores large video/audio/image originals on disk by SHA-256 via atomic streaming writes
 * and serves them with HTTP Range (206/416) support without buffering entire files in memory.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { Client, Row } from '@libsql/client'
import { getDb } from '../sqlite/db.js'

export type MediaAssetKind = 'image' | 'video' | 'audio'
export type MediaAssetRole = 'generated' | 'uploaded' | 'export' | 'imported'

export interface MediaAssetRecord {
  assetId: string
  tenantId: string
  sessionId: string
  kind: MediaAssetKind
  role: MediaAssetRole
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  durationMs?: number
  width?: number
  height?: number
  fps?: number
  hasAudio?: boolean
  sourceJobId?: string
  sourceNodeId?: string
  sourceResultRunId?: string
  sourceResultAssetId?: string
  metadata?: Record<string, unknown>
  createdAt: number
}

export interface IngestMediaAssetInput {
  tenantId: string
  sessionId: string
  kind: MediaAssetKind
  role: MediaAssetRole
  name: string
  mimeType?: string
  expectedLength?: number
  sourceJobId?: string
  sourceNodeId?: string
  sourceResultRunId?: string
  sourceResultAssetId?: string
  durationMs?: number
  width?: number
  height?: number
  fps?: number
  hasAudio?: boolean
  metadata?: Record<string, unknown>
}

export class MediaAssetError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message)
    this.name = 'MediaAssetError'
  }
}

export const MAX_MEDIA_BYTES: Record<MediaAssetKind, number> = {
  image: 32 * 1024 * 1024,
  audio: 128 * 1024 * 1024,
  video: 512 * 1024 * 1024,
}

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
}

export function detectMediaContainer(header: Buffer, kind: MediaAssetKind): { mimeType: string; ext: string } | null {
  if (header.length < 4) return null
  if (kind === 'image') {
    if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
      return { mimeType: 'image/png', ext: '.png' }
    }
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return { mimeType: 'image/jpeg', ext: '.jpg' }
    }
    if (header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
      return { mimeType: 'image/webp', ext: '.webp' }
    }
    return null
  }

  if (kind === 'video') {
    // ISO BMFF / MP4 / MOV: box size (4 bytes) + 'ftyp' (4 bytes)
    if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp') {
      const brand = header.toString('ascii', 8, 12)
      if (brand === 'qt  ') return { mimeType: 'video/quicktime', ext: '.mov' }
      return { mimeType: 'video/mp4', ext: '.mp4' }
    }
    // WebM / Matroska EBML header
    if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
      return { mimeType: 'video/webm', ext: '.webm' }
    }
    return null
  }

  if (kind === 'audio') {
    // WAV: RIFF....WAVE
    if (header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE') {
      return { mimeType: 'audio/wav', ext: '.wav' }
    }
    // MP3: ID3 tag or MPEG audio frame sync (0xFF 0xE0..0xFF, excluding 0xFF 0xFF JPEG-like)
    if (header.toString('ascii', 0, 3) === 'ID3') {
      return { mimeType: 'audio/mpeg', ext: '.mp3' }
    }
    if (header[0] === 0xff && header[1] !== 0xff && (header[1] & 0xe0) === 0xe0 && (header[1] & 0x06) !== 0x00) {
      // ADTS AAC has layer bits == 00; MP3 has layer bits != 00
      return { mimeType: 'audio/mpeg', ext: '.mp3' }
    }
    if (header[0] === 0xff && (header[1] & 0xf6) === 0xf0) {
      return { mimeType: 'audio/aac', ext: '.aac' }
    }
    // OGG: OggS
    if (header.toString('ascii', 0, 4) === 'OggS') {
      return { mimeType: 'audio/ogg', ext: '.ogg' }
    }
    // FLAC: fLaC
    if (header.toString('ascii', 0, 4) === 'fLaC') {
      return { mimeType: 'audio/flac', ext: '.flac' }
    }
    // M4A / MP4 audio: ....ftyp
    if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp') {
      return { mimeType: 'audio/mp4', ext: '.m4a' }
    }
    return null
  }

  return null
}

function sanitizeFilename(name: string, fallbackExt: string): string {
  const base = path.basename(name || '').replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').trim()
  const clean = base && base !== '.' && base !== '..' ? base.slice(0, 120) : `media-${Date.now()}${fallbackExt}`
  if (!path.extname(clean)) return `${clean}${fallbackExt}`
  return clean
}

export interface ParsedByteRange {
  start: number
  end: number
}

/**
 * Parse a single HTTP byte Range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
 * Returns `'none'` if absent, `'unsatisfiable'` if invalid/out-of-bounds, or `{ start, end }`.
 */
export function parseSingleByteRange(rangeHeader: string | undefined, totalSize: number): 'none' | 'unsatisfiable' | ParsedByteRange {
  if (!rangeHeader || !rangeHeader.trim()) return 'none'
  const match = /^bytes=([^,]+)$/i.exec(rangeHeader.trim())
  if (!match) return 'unsatisfiable'
  const spec = match[1].trim()
  const dash = spec.indexOf('-')
  if (dash < 0) return 'unsatisfiable'
  const startRaw = spec.slice(0, dash).trim()
  const endRaw = spec.slice(dash + 1).trim()
  if (totalSize <= 0) return 'unsatisfiable'

  if (!startRaw) {
    if (!/^\d+$/.test(endRaw)) return 'unsatisfiable'
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    const start = Math.max(0, totalSize - suffix)
    return { start, end: totalSize - 1 }
  }

  if (!/^\d+$/.test(startRaw)) return 'unsatisfiable'
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return 'unsatisfiable'

  if (!endRaw) {
    return { start, end: totalSize - 1 }
  }
  if (!/^\d+$/.test(endRaw)) return 'unsatisfiable'
  const rawEnd = Number(endRaw)
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return 'unsatisfiable'
  return { start, end: Math.min(rawEnd, totalSize - 1) }
}

const schemas = new WeakMap<Client, Promise<void>>()

async function ready(db: Client): Promise<void> {
  let promise = schemas.get(db)
  if (!promise) {
    promise = db.batch([
      `CREATE TABLE IF NOT EXISTS session_media_assets (
        asset_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('image', 'video', 'audio')),
        role TEXT NOT NULL CHECK(role IN ('generated', 'uploaded', 'export', 'imported')),
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        duration_ms INTEGER,
        width INTEGER,
        height INTEGER,
        fps REAL,
        has_audio INTEGER,
        source_job_id TEXT,
        source_node_id TEXT,
        source_result_run_id TEXT,
        source_result_asset_id TEXT,
        metadata TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_media_assets_session ON session_media_assets(tenant_id, session_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_media_assets_job ON session_media_assets(tenant_id, source_job_id)`,
    ], 'write').then(() => {})
    schemas.set(db, promise)
    promise.catch(() => { if (schemas.get(db) === promise) schemas.delete(db) })
  }
  await promise
}

function rowToRecord(row: Row): MediaAssetRecord {
  let metadata: Record<string, unknown> | undefined
  if (typeof row['metadata'] === 'string' && row['metadata']) {
    try { metadata = JSON.parse(row['metadata']) as Record<string, unknown> } catch { metadata = undefined }
  }
  return {
    assetId: String(row['asset_id']),
    tenantId: String(row['tenant_id']),
    sessionId: String(row['session_id']),
    kind: String(row['kind']) as MediaAssetKind,
    role: String(row['role']) as MediaAssetRole,
    name: String(row['name']),
    mimeType: String(row['mime_type']),
    sizeBytes: Number(row['size_bytes']),
    sha256: String(row['sha256']),
    ...(row['duration_ms'] != null ? { durationMs: Number(row['duration_ms']) } : {}),
    ...(row['width'] != null ? { width: Number(row['width']) } : {}),
    ...(row['height'] != null ? { height: Number(row['height']) } : {}),
    ...(row['fps'] != null ? { fps: Number(row['fps']) } : {}),
    ...(row['has_audio'] != null ? { hasAudio: Number(row['has_audio']) === 1 } : {}),
    ...(row['source_job_id'] != null ? { sourceJobId: String(row['source_job_id']) } : {}),
    ...(row['source_node_id'] != null ? { sourceNodeId: String(row['source_node_id']) } : {}),
    ...(row['source_result_run_id'] != null ? { sourceResultRunId: String(row['source_result_run_id']) } : {}),
    ...(row['source_result_asset_id'] != null ? { sourceResultAssetId: String(row['source_result_asset_id']) } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: Number(row['created_at']),
  }
}

export interface MediaAssetStreamResult {
  status: 200 | 206 | 416
  headers: Record<string, string | number>
  stream?: fs.ReadStream
  record: MediaAssetRecord
}

export class SessionMediaAssetStore {
  constructor(private readonly options: { db?: Client; root?: string } = {}) {}

  private get db(): Client { return this.options.db ?? getDb() }

  get root(): string {
    if (this.options.root) return this.options.root
    const globalDir = process.env.AETHER_GLOBAL_DIR?.trim()
    if (globalDir) return path.join(path.resolve(globalDir), 'media-assets')
    return path.join(path.dirname(path.resolve(process.env.DATA_DIR ?? './data/agent.db')), 'media-assets')
  }

  private blobPath(sha256: string): string {
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new MediaAssetError('INVALID_ASSET_HASH', '资产校验和无效。', 500)
    }
    return path.join(this.root, 'blobs', sha256.slice(0, 2), sha256)
  }

  private async moveAtomically(tempPath: string, targetPath: string): Promise<void> {
    await fsp.mkdir(path.dirname(targetPath), { recursive: true })
    try {
      await fsp.stat(targetPath)
      // Content-addressed blob already exists; remove temp copy.
      await fsp.unlink(tempPath).catch(() => {})
      return
    } catch {
      // Proceed to atomic rename.
    }
    try {
      await fsp.rename(tempPath, targetPath)
    } catch (err: any) {
      if (err?.code === 'EEXIST' || err?.code === 'EPERM') {
        try {
          await fsp.stat(targetPath)
          await fsp.unlink(tempPath).catch(() => {})
          return
        } catch {
          // Fall through to copy+unlink for cross-device move
        }
      }
      if (err?.code === 'EXDEV') {
        await fsp.copyFile(tempPath, targetPath)
        await fsp.unlink(tempPath).catch(() => {})
        return
      }
      throw err
    }
  }

  /**
   * Stream bytes into a temp file while hashing and verifying container magic bytes,
   * size limits, and optional expected content-length, then atomically archive and index.
   */
  async ingestStream(
    source: AsyncIterable<Uint8Array>,
    input: IngestMediaAssetInput,
  ): Promise<MediaAssetRecord> {
    const maxBytes = MAX_MEDIA_BYTES[input.kind]
    if (input.expectedLength !== undefined && input.expectedLength > maxBytes) {
      throw new MediaAssetError('MEDIA_TOO_LARGE', `媒体文件超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MiB）。`, 413)
    }

    const tmpDir = path.join(this.root, 'tmp')
    await fsp.mkdir(tmpDir, { recursive: true })
    const tempPath = path.join(tmpDir, `${randomUUID()}.part`)
    const out = fs.createWriteStream(tempPath, { flags: 'wx' })
    let writeError: Error | null = null
    out.on('error', (err) => {
      if (!writeError) writeError = err
    })
    const hash = createHash('sha256')
    let totalBytes = 0
    const headerChunks: Buffer[] = []
    let headerBytes = 0

    try {
      for await (const raw of source) {
        if (writeError) throw writeError
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        if (!chunk.length) continue
        totalBytes += chunk.length
        if (totalBytes > maxBytes) {
          throw new MediaAssetError('MEDIA_TOO_LARGE', `媒体文件超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MiB）。`, 413)
        }
        if (headerBytes < 64) {
          const take = Math.min(64 - headerBytes, chunk.length)
          headerChunks.push(chunk.subarray(0, take))
          headerBytes += take
        }
        hash.update(chunk)
        if (!out.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            if (writeError) { reject(writeError); return }
            const onDrain = () => { out.off('error', onErr); resolve() }
            const onErr = (err: Error) => { out.off('drain', onDrain); reject(err) }
            out.once('drain', onDrain)
            out.once('error', onErr)
          })
        }
      }

      if (writeError) throw writeError
      await new Promise<void>((resolve, reject) => {
        if (writeError) { reject(writeError); return }
        const onFinish = () => { out.off('error', onErr); resolve() }
        const onErr = (err: Error) => { out.off('finish', onFinish); reject(err) }
        out.once('finish', onFinish)
        out.once('error', onErr)
        out.end()
      })

      if (totalBytes <= 0) {
        throw new MediaAssetError('MEDIA_EMPTY', '媒体文件内容为空，未归档。', 422)
      }
      if (input.expectedLength !== undefined && input.expectedLength > 0 && totalBytes !== input.expectedLength) {
        throw new MediaAssetError(
          'DOWNLOAD_TRUNCATED',
          `媒体文件传输不完整：预期 ${input.expectedLength} 字节，实际仅收到 ${totalBytes} 字节。`,
          502,
        )
      }

      const header = Buffer.concat(headerChunks)
      const detected = detectMediaContainer(header, input.kind)
      if (!detected) {
        throw new MediaAssetError(
          'INVALID_MEDIA_CONTAINER',
          `文件头不符合受支持的 ${input.kind} 容器格式，已拒绝归档。`,
          422,
        )
      }

      const sha256 = hash.digest('hex')
      const blob = this.blobPath(sha256)
      await this.moveAtomically(tempPath, blob)

      const mimeType = input.mimeType && MIME_TO_EXT[input.mimeType.split(';', 1)[0].trim().toLowerCase()]
        ? input.mimeType.split(';', 1)[0].trim().toLowerCase()
        : detected.mimeType
      const fallbackExt = MIME_TO_EXT[mimeType] ?? detected.ext
      const name = sanitizeFilename(input.name, fallbackExt)

      await ready(this.db)
      const assetId = `ma_${randomUUID().replace(/-/g, '')}`
      const createdAt = Date.now()
      await this.db.execute({
        sql: `INSERT INTO session_media_assets (
          asset_id, tenant_id, session_id, kind, role, name, mime_type, size_bytes, sha256,
          duration_ms, width, height, fps, has_audio,
          source_job_id, source_node_id, source_result_run_id, source_result_asset_id, metadata, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          assetId,
          input.tenantId,
          input.sessionId,
          input.kind,
          input.role,
          name,
          mimeType,
          totalBytes,
          sha256,
          input.durationMs ?? null,
          input.width ?? null,
          input.height ?? null,
          input.fps ?? null,
          input.hasAudio === undefined ? null : input.hasAudio ? 1 : 0,
          input.sourceJobId ?? null,
          input.sourceNodeId ?? null,
          input.sourceResultRunId ?? null,
          input.sourceResultAssetId ?? null,
          input.metadata ? JSON.stringify(input.metadata) : null,
          createdAt,
        ],
      })

      return {
        assetId,
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        kind: input.kind,
        role: input.role,
        name,
        mimeType,
        sizeBytes: totalBytes,
        sha256,
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        ...(input.width !== undefined ? { width: input.width } : {}),
        ...(input.height !== undefined ? { height: input.height } : {}),
        ...(input.fps !== undefined ? { fps: input.fps } : {}),
        ...(input.hasAudio !== undefined ? { hasAudio: input.hasAudio } : {}),
        ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
        ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
        ...(input.sourceResultRunId ? { sourceResultRunId: input.sourceResultRunId } : {}),
        ...(input.sourceResultAssetId ? { sourceResultAssetId: input.sourceResultAssetId } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
        createdAt,
      }
    } catch (err) {
      // The destination can still hold the file open on Windows after destroy().
      if (!out.destroyed) out.destroy()
      await new Promise<void>((resolve) => {
        if (out.closed) { resolve(); return }
        out.once('close', resolve)
      })
      await fsp.unlink(tempPath).catch(() => {})
      throw err
    }
  }

  async ingestBuffer(bytes: Buffer, input: IngestMediaAssetInput): Promise<MediaAssetRecord> {
    return this.ingestStream(Readable.from([bytes]), { ...input, expectedLength: input.expectedLength ?? bytes.length })
  }

  async ingestFile(filePath: string, input: IngestMediaAssetInput): Promise<MediaAssetRecord> {
    const stat = await fsp.stat(filePath)
    return this.ingestStream(fs.createReadStream(filePath), { ...input, expectedLength: stat.size })
  }

  async listBySession(tenantId: string, sessionId: string): Promise<MediaAssetRecord[]> {
    await ready(this.db)
    const result = await this.db.execute({
      sql: `SELECT * FROM session_media_assets WHERE tenant_id = ? AND session_id = ? ORDER BY created_at DESC`,
      args: [tenantId, sessionId],
    })
    return result.rows.map(rowToRecord)
  }

  async getById(tenantId: string, sessionId: string, assetId: string): Promise<MediaAssetRecord | null> {
    await ready(this.db)
    const result = await this.db.execute({
      sql: `SELECT * FROM session_media_assets WHERE tenant_id = ? AND session_id = ? AND asset_id = ?`,
      args: [tenantId, sessionId, assetId],
    })
    return result.rows.length ? rowToRecord(result.rows[0]) : null
  }

  async findByResultOrigin(tenantId: string, sessionId: string, runId: string, resultAssetId: string): Promise<MediaAssetRecord | null> {
    await ready(this.db)
    const result = await this.db.execute({
      sql: `SELECT * FROM session_media_assets
            WHERE tenant_id = ? AND session_id = ? AND source_result_run_id = ? AND source_result_asset_id = ?
            ORDER BY created_at DESC LIMIT 1`,
      args: [tenantId, sessionId, runId, resultAssetId],
    })
    return result.rows.length ? rowToRecord(result.rows[0]) : null
  }

  async cloneRecordForSession(
    tenantId: string,
    sourceSessionId: string,
    sourceAssetId: string,
    targetSessionId: string,
    overrides: { sourceResultRunId?: string; sourceResultAssetId?: string } = {},
  ): Promise<MediaAssetRecord | null> {
    await ready(this.db)
    const source = await this.getById(tenantId, sourceSessionId, sourceAssetId)
    if (!source) return null
    const assetId = randomUUID()
    const createdAt = Date.now()
    const sourceResultRunId = overrides.sourceResultRunId ?? source.sourceResultRunId
    const sourceResultAssetId = overrides.sourceResultAssetId ?? source.sourceResultAssetId
    await this.db.execute({
      sql: `INSERT INTO session_media_assets (
        asset_id, tenant_id, session_id, kind, role, name, mime_type, size_bytes, sha256,
        duration_ms, width, height, fps, has_audio, source_job_id, source_node_id,
        source_result_run_id, source_result_asset_id, metadata, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        assetId,
        tenantId,
        targetSessionId,
        source.kind,
        source.role,
        source.name,
        source.mimeType,
        source.sizeBytes,
        source.sha256,
        source.durationMs ?? null,
        source.width ?? null,
        source.height ?? null,
        source.fps ?? null,
        source.hasAudio === undefined ? null : Number(source.hasAudio),
        source.sourceJobId ?? null,
        source.sourceNodeId ?? null,
        sourceResultRunId ?? null,
        sourceResultAssetId ?? null,
        source.metadata ? JSON.stringify(source.metadata) : null,
        createdAt,
      ],
    })
    return {
      ...source,
      assetId,
      sessionId: targetSessionId,
      ...(sourceResultRunId ? { sourceResultRunId } : {}),
      ...(sourceResultAssetId ? { sourceResultAssetId } : {}),
      createdAt,
    }
  }

  async deleteForSession(tenantId: string, sessionId: string): Promise<void> {
    await ready(this.db)
    await this.db.execute({
      sql: `DELETE FROM session_media_assets WHERE tenant_id = ? AND session_id = ?`,
      args: [tenantId, sessionId],
    })
  }

  async resolveLocalFile(tenantId: string, sessionId: string, assetId: string): Promise<{ record: MediaAssetRecord; filePath: string }> {
    const record = await this.getById(tenantId, sessionId, assetId)
    if (!record) {
      throw new MediaAssetError('MEDIA_ASSET_NOT_FOUND', '媒体资产不存在或不属于当前会话。', 404)
    }
    const filePath = this.blobPath(record.sha256)
    let stat: fs.Stats
    try {
      stat = await fsp.stat(filePath)
    } catch {
      throw new MediaAssetError('MEDIA_ASSET_MISSING_BLOB', '媒体资产文件缺失，无法读取。', 404)
    }
    if (stat.size !== record.sizeBytes) {
      throw new MediaAssetError('MEDIA_ASSET_CORRUPTED', '媒体资产文件大小与归档记录不一致。', 500)
    }
    return { record, filePath }
  }

  async readVerifiedBuffer(tenantId: string, sessionId: string, assetId: string, maxBytes = 32 * 1024 * 1024): Promise<{ record: MediaAssetRecord; bytes: Buffer }> {
    const { record, filePath } = await this.resolveLocalFile(tenantId, sessionId, assetId)
    if (record.sizeBytes > maxBytes) {
      throw new MediaAssetError('MEDIA_TOO_LARGE', '资产体积超过内存读取限制。', 413)
    }
    const bytes = await fsp.readFile(filePath)
    const actualHash = createHash('sha256').update(bytes).digest('hex')
    if (actualHash !== record.sha256) {
      throw new MediaAssetError('MEDIA_ASSET_CORRUPTED', '媒体资产校验和不匹配。', 500)
    }
    return { record, bytes }
  }

  async openStream(
    tenantId: string,
    sessionId: string,
    assetId: string,
    rangeHeader?: string,
    headOnly = false,
  ): Promise<MediaAssetStreamResult> {
    const { record, filePath } = await this.resolveLocalFile(tenantId, sessionId, assetId)
    const parsed = parseSingleByteRange(rangeHeader, record.sizeBytes)
    const rawDispositionName = record.name.replace(/["\\\r\n]/g, '_')
    const asciiDispositionName = rawDispositionName.replace(/[^\x20-\x7e]/g, '_').replace(/^_+$/, '') || `asset${path.extname(record.name) || ''}`
    const encodedDispositionName = encodeURIComponent(rawDispositionName)
    const baseHeaders: Record<string, string | number> = {
      'Content-Type': record.mimeType || EXT_TO_MIME[path.extname(record.name).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'ETag': `"sha256-${record.sha256}"`,
      'X-Content-SHA256': record.sha256,
      'Cache-Control': 'private, max-age=3600, immutable',
      'Content-Disposition': `inline; filename="${asciiDispositionName}"; filename*=UTF-8''${encodedDispositionName}`,
    }

    if (parsed === 'unsatisfiable') {
      return {
        status: 416,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes */${record.sizeBytes}`,
          'Content-Length': 0,
        },
        record,
      }
    }

    if (parsed === 'none') {
      return {
        status: 200,
        headers: {
          ...baseHeaders,
          'Content-Length': record.sizeBytes,
        },
        ...(headOnly ? {} : { stream: fs.createReadStream(filePath) }),
        record,
      }
    }

    const chunkLength = parsed.end - parsed.start + 1
    return {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${record.sizeBytes}`,
        'Content-Length': chunkLength,
      },
      ...(headOnly ? {} : { stream: fs.createReadStream(filePath, { start: parsed.start, end: parsed.end }) }),
      record,
    }
  }
}

export const sessionMediaAssets = new SessionMediaAssetStore()
