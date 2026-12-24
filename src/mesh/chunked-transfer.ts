import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveGlobalDir } from '../portability/storage-paths.js'
import { MeshError, type ChunkedTransferResult, type ChunkedTransferSession } from './types.js'

export const DEFAULT_CHUNK_SIZE = 512 * 1024 // 512 KiB
const MIN_CHUNK_SIZE = 4 * 1024
const MAX_CHUNK_SIZE = 4 * 1024 * 1024
const MAX_TRANSFER_BYTES = 512 * 1024 * 1024 // 512 MiB cap
const TRANSFER_TTL_MS = 24 * 60 * 60 * 1000

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function assertSafeTransferId(transferId: string): string {
  if (!/^[a-zA-Z0-9_-]{8,96}$/.test(transferId)) {
    throw new MeshError('TRANSFER_INVALID', '分片传输 ID 格式非法。', 400)
  }
  return transferId
}

/**
 * Disk-backed resumable chunk receiver for weak/flaky IoT & WAN links.
 * Stores individual verified chunks under `<globalDir>/mesh-transfers/<transferId>/`
 * so interrupted uploads resume from the exact missing chunk without retransmitting completed chunks.
 */
export class ChunkedTransferStore {
  private readonly baseDir: string

  constructor(globalDirOverride?: string) {
    const dir = globalDirOverride ? path.resolve(globalDirOverride) : resolveGlobalDir()
    this.baseDir = path.join(dir, 'mesh-transfers')
  }

  private sessionDir(transferId: string): string {
    return path.join(this.baseDir, assertSafeTransferId(transferId))
  }

  private metaPath(transferId: string): string {
    return path.join(this.sessionDir(transferId), 'meta.json')
  }

  private chunkPath(transferId: string, index: number): string {
    return path.join(this.sessionDir(transferId), `chunk-${String(index).padStart(6, '0')}.bin`)
  }

  private readMeta(transferId: string): ChunkedTransferSession | null {
    try {
      const p = this.metaPath(transferId)
      if (!fs.existsSync(p)) return null
      return JSON.parse(fs.readFileSync(p, 'utf8')) as ChunkedTransferSession
    } catch {
      return null
    }
  }

  private writeMeta(session: ChunkedTransferSession): void {
    const dir = this.sessionDir(session.transferId)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.metaPath(session.transferId)}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.metaPath(session.transferId))
  }

  /** Initialize or resume an existing transfer matching the same transferId & wholeSha256. */
  initOrResume(input: {
    transferId?: string
    sessionId: string
    kind: ChunkedTransferSession['kind']
    totalBytes: number
    chunkSize?: number
    wholeSha256: string
  }): ChunkedTransferSession {
    if (!Number.isInteger(input.totalBytes) || input.totalBytes < 0 || input.totalBytes > MAX_TRANSFER_BYTES) {
      throw new MeshError('TRANSFER_INVALID', `传输大小超出限制（0 ~ ${MAX_TRANSFER_BYTES} 字节）。`, 400)
    }
    if (!/^[a-f0-9]{64}$/i.test(input.wholeSha256)) {
      throw new MeshError('TRANSFER_INVALID', '整体 SHA-256 校验值格式无效。', 400)
    }

    const transferId = input.transferId
      ? assertSafeTransferId(input.transferId)
      : `xfer_${input.wholeSha256.slice(0, 20)}`

    const existing = this.readMeta(transferId)
    if (existing && existing.wholeSha256 === input.wholeSha256 && existing.totalBytes === input.totalBytes) {
      // Re-scan disk to guarantee accurate receivedChunks bitmap
      const received: number[] = []
      for (let i = 0; i < existing.totalChunks; i++) {
        if (fs.existsSync(this.chunkPath(transferId, i))) received.push(i)
      }
      existing.receivedChunks = received
      existing.updatedAt = Date.now()
      this.writeMeta(existing)
      return existing
    }

    const chunkSize = Math.min(
      MAX_CHUNK_SIZE,
      Math.max(MIN_CHUNK_SIZE, Math.trunc(input.chunkSize ?? DEFAULT_CHUNK_SIZE)),
    )
    const totalChunks = input.totalBytes === 0 ? 1 : Math.ceil(input.totalBytes / chunkSize)
    const now = Date.now()
    const session: ChunkedTransferSession = {
      transferId,
      sessionId: input.sessionId,
      kind: input.kind,
      totalBytes: input.totalBytes,
      chunkSize,
      totalChunks,
      wholeSha256: input.wholeSha256.toLowerCase(),
      receivedChunks: [],
      createdAt: now,
      updatedAt: now,
    }
    this.writeMeta(session)
    return session
  }

  putChunk(input: {
    transferId: string
    chunkIndex: number
    chunkSha256: string
    data: Buffer
  }): { receivedChunks: number[]; totalChunks: number; complete: boolean } {
    const meta = this.readMeta(input.transferId)
    if (!meta) {
      throw new MeshError('TRANSFER_INVALID', `分片传输会话 ${input.transferId} 不存在。`, 404)
    }
    if (!Number.isInteger(input.chunkIndex) || input.chunkIndex < 0 || input.chunkIndex >= meta.totalChunks) {
      throw new MeshError('TRANSFER_INVALID', `分片索引 ${input.chunkIndex} 越界（total=${meta.totalChunks}）。`, 400)
    }
    if (input.data.byteLength > meta.chunkSize) {
      throw new MeshError('TRANSFER_INVALID', `分片大小 ${input.data.byteLength} 超过约定 chunkSize=${meta.chunkSize}。`, 400)
    }
    const actualSha = sha256Hex(input.data)
    if (actualSha !== input.chunkSha256.toLowerCase()) {
      throw new MeshError('TRANSFER_INVALID', `分片 #${input.chunkIndex} SHA-256 校验失败，请重传该分片。`, 400)
    }

    const dst = this.chunkPath(meta.transferId, input.chunkIndex)
    const tmp = `${dst}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, input.data)
    fs.renameSync(tmp, dst)

    const set = new Set(meta.receivedChunks)
    set.add(input.chunkIndex)
    meta.receivedChunks = Array.from(set).sort((a, b) => a - b)
    meta.updatedAt = Date.now()
    this.writeMeta(meta)

    return {
      receivedChunks: meta.receivedChunks,
      totalChunks: meta.totalChunks,
      complete: meta.receivedChunks.length === meta.totalChunks,
    }
  }

  getStatus(transferId: string): ChunkedTransferSession | null {
    return this.readMeta(transferId)
  }

  /** Reassemble all verified chunks into a complete Buffer, validate whole-file SHA-256, and clean up. */
  assemble(transferId: string, cleanupAfter = true): { session: ChunkedTransferSession; buffer: Buffer } {
    const meta = this.readMeta(transferId)
    if (!meta) {
      throw new MeshError('TRANSFER_INVALID', `分片传输会话 ${transferId} 不存在。`, 404)
    }
    const parts: Buffer[] = []
    for (let i = 0; i < meta.totalChunks; i++) {
      const p = this.chunkPath(transferId, i)
      if (!fs.existsSync(p)) {
        throw new MeshError('TRANSFER_INVALID', `缺少分片 #${i}，无法完成重组。`, 400)
      }
      parts.push(fs.readFileSync(p))
    }
    const whole = Buffer.concat(parts)
    if (whole.byteLength !== meta.totalBytes) {
      throw new MeshError('TRANSFER_INVALID', `重组字节数 ${whole.byteLength} 与声明 ${meta.totalBytes} 不一致。`, 400)
    }
    const actualSha = sha256Hex(whole)
    if (actualSha !== meta.wholeSha256) {
      throw new MeshError('TRANSFER_INVALID', '重组后整体 SHA-256 校验不匹配。', 400)
    }
    if (cleanupAfter) {
      this.cleanup(transferId)
    }
    return { session: meta, buffer: whole }
  }

  cleanup(transferId: string): void {
    try {
      fs.rmSync(this.sessionDir(transferId), { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  pruneExpired(now = Date.now()): number {
    if (!fs.existsSync(this.baseDir)) return 0
    let pruned = 0
    for (const name of fs.readdirSync(this.baseDir)) {
      const meta = this.readMeta(name)
      if (!meta || now - meta.updatedAt > TRANSFER_TTL_MS) {
        this.cleanup(name)
        pruned += 1
      }
    }
    return pruned
  }
}

export interface ChunkSlice {
  index: number
  data: Buffer
  sha256: string
}

export function sliceBufferToChunks(buffer: Buffer, chunkSize = DEFAULT_CHUNK_SIZE): {
  wholeSha256: string
  chunkSize: number
  chunks: ChunkSlice[]
} {
  const safeSize = Math.min(MAX_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, Math.trunc(chunkSize)))
  const wholeSha256 = sha256Hex(buffer)
  if (buffer.byteLength === 0) {
    return {
      wholeSha256,
      chunkSize: safeSize,
      chunks: [{ index: 0, data: Buffer.alloc(0), sha256: sha256Hex(Buffer.alloc(0)) }],
    }
  }
  const chunks: ChunkSlice[] = []
  let index = 0
  for (let offset = 0; offset < buffer.byteLength; offset += safeSize) {
    const slice = buffer.subarray(offset, Math.min(buffer.byteLength, offset + safeSize))
    chunks.push({ index, data: slice, sha256: sha256Hex(slice) })
    index += 1
  }
  return { wholeSha256, chunkSize: safeSize, chunks }
}

/**
 * Weak-network resumable uploader with per-chunk verification & optional bandwidth throttling.
 */
export async function sendChunkedBufferWithResume(input: {
  buffer: Buffer
  sessionId: string
  kind: ChunkedTransferSession['kind']
  chunkSize?: number
  maxBandwidthBps?: number
  initTransfer: (req: {
    transferId: string
    sessionId: string
    kind: ChunkedTransferSession['kind']
    totalBytes: number
    chunkSize: number
    wholeSha256: string
  }) => Promise<ChunkedTransferSession>
  uploadChunk: (req: {
    transferId: string
    chunkIndex: number
    chunkSha256: string
    data: Buffer
  }) => Promise<void>
}): Promise<ChunkedTransferResult> {
  const startedAt = Date.now()
  const { wholeSha256, chunkSize, chunks } = sliceBufferToChunks(input.buffer, input.chunkSize)
  const transferId = `xfer_${wholeSha256.slice(0, 20)}`

  const session = await input.initTransfer({
    transferId,
    sessionId: input.sessionId,
    kind: input.kind,
    totalBytes: input.buffer.byteLength,
    chunkSize,
    wholeSha256,
  })

  const alreadyDone = new Set(session.receivedChunks)
  let uploadedChunks = 0
  const maxBps = input.maxBandwidthBps && input.maxBandwidthBps > 0 ? input.maxBandwidthBps : 0

  for (const chunk of chunks) {
    if (alreadyDone.has(chunk.index)) continue
    const chunkStart = Date.now()
    await input.uploadChunk({
      transferId: session.transferId,
      chunkIndex: chunk.index,
      chunkSha256: chunk.sha256,
      data: chunk.data,
    })
    uploadedChunks += 1

    if (maxBps > 0 && chunk.data.byteLength > 0) {
      const targetMs = Math.ceil((chunk.data.byteLength / maxBps) * 1000)
      const elapsed = Date.now() - chunkStart
      if (targetMs > elapsed) {
        await new Promise(resolve => setTimeout(resolve, targetMs - elapsed))
      }
    }
  }

  return {
    transferId: session.transferId,
    totalBytes: input.buffer.byteLength,
    totalChunks: chunks.length,
    resumedChunks: alreadyDone.size,
    uploadedChunks,
    durationMs: Date.now() - startedAt,
    wholeSha256,
  }
}
