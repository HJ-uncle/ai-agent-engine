import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { MAX_RESULT_ASSET_BYTES } from '../../core/final-result.js'
import { MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS } from '../../core/image-generation/verified-output.js'

export const RESULT_THUMBNAIL_EDGE = 512
export const MAX_THUMBNAIL_OUTPUT_BYTES = 2 * 1024 * 1024
const PASSTHROUGH_MAX_BYTES = 256 * 1024
const MAGIC = Buffer.from('AETHUMB1', 'ascii')
const MAX_META_BYTES = 4096
const MAX_CONCURRENT_ENCODES = 2

const SUPPORTED_INPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])
const PASSTHROUGH_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

export class ImageThumbnailError extends Error {
  constructor(
    message: string,
    readonly reason: 'unsupported' | 'dimensions' | 'corrupt' | 'decoder_unavailable',
  ) {
    super(message)
    this.name = 'ImageThumbnailError'
  }
}

export interface StoredImageThumbnail {
  bytes: Buffer
  mimeType: string
  width: number
  height: number
  thumbWidth: number
  thumbHeight: number
}

interface ThumbnailMeta {
  mimeType: string
  width: number
  height: number
  thumbWidth: number
  thumbHeight: number
}

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

export function supportsThumbnailMime(mimeType: string): boolean {
  return SUPPORTED_INPUT_MIMES.has(mimeType.toLowerCase())
}

export function thumbnailMimeForPath(filePath: string): string | undefined {
  return EXT_TO_MIME[path.extname(filePath).toLowerCase()]
}

function rasterHeader(bytes: Buffer, mime: string): { width: number; height: number; animated: boolean } | undefined {
  const ascii = (offset: number, size: number): string => bytes.subarray(offset, offset + size).toString('ascii')
  let width = 0, height = 0, animated = false
  if (mime === 'image/png' && bytes.length >= 33 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a && ascii(12, 4) === 'IHDR') {
    width = bytes.readUInt32BE(16)
    height = bytes.readUInt32BE(20)
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset)
      if (size > bytes.length - offset - 12) return undefined
      const type = ascii(offset + 4, 4)
      if (type === 'acTL') animated = true
      if (type === 'IDAT') break
      offset += size + 12
    }
  } else if (mime === 'image/jpeg' && bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8) {
    for (let offset = 2; offset + 4 <= bytes.length;) {
      if (bytes[offset++] !== 0xff) break
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset + 3 > bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xda || marker === 0xd9) break
      const size = bytes.readUInt16BE(offset)
      if (size < 2 || size > bytes.length - offset) break
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && size >= 7) {
        height = bytes.readUInt16BE(offset + 3)
        width = bytes.readUInt16BE(offset + 5)
        break
      }
      offset += size
    }
  } else if (mime === 'image/webp' && bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const type = ascii(12, 4)
    if (type === 'VP8X') {
      animated = Boolean(bytes[20] & 2)
      width = 1 + bytes[24] + bytes[25] * 256 + bytes[26] * 65536
      height = 1 + bytes[27] + bytes[28] * 256 + bytes[29] * 65536
    } else if (type === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21)
      width = 1 + (bits & 0x3fff)
      height = 1 + ((bits >>> 14) & 0x3fff)
    } else if (type === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      width = bytes.readUInt16LE(26) & 0x3fff
      height = bytes.readUInt16LE(28) & 0x3fff
    }
  } else if (mime === 'image/gif' && bytes.length >= 13 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    width = bytes.readUInt16LE(6)
    height = bytes.readUInt16LE(8)
    animated = true
  } else if (mime === 'image/bmp' && bytes.length >= 26 && ascii(0, 2) === 'BM') {
    width = Math.abs(bytes.readInt32LE(18))
    height = Math.abs(bytes.readInt32LE(22))
  }
  return width > 0 && height > 0 ? { width, height, animated } : undefined
}

let activeEncodes = 0
const encodeQueue: Array<() => void> = []

async function withEncodeSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeEncodes < MAX_CONCURRENT_ENCODES) {
    activeEncodes++
  } else {
    await new Promise<void>(resolve => encodeQueue.push(resolve))
  }
  try {
    return await work()
  } finally {
    const next = encodeQueue.shift()
    if (next) next()
    else activeEncodes--
  }
}

export async function generateImageThumbnail(bytes: Buffer, rawMime: string, maxEdge = RESULT_THUMBNAIL_EDGE): Promise<StoredImageThumbnail> {
  const mimeType = rawMime.toLowerCase()
  if (!supportsThumbnailMime(mimeType)) {
    throw new ImageThumbnailError('此图片格式暂不支持生成缩略图，可选择查看原图', 'unsupported')
  }
  if (!bytes.length || bytes.length > MAX_RESULT_ASSET_BYTES) {
    throw new ImageThumbnailError('图片大小超过缩略图处理限制，可选择查看原图', 'dimensions')
  }
  const header = rasterHeader(bytes, mimeType)
  if (!header) {
    throw new ImageThumbnailError('此图片无法生成缩略图，可选择查看原图', 'corrupt')
  }
  if (Math.max(header.width, header.height) > MAX_IMAGE_EDGE || header.width * header.height > MAX_IMAGE_PIXELS) {
    throw new ImageThumbnailError('图片尺寸超过缩略图限制，可选择查看原图', 'dimensions')
  }

  return withEncodeSlot(async () => {
    const canvasMod = await import('@napi-rs/canvas').catch(() => {
      throw new ImageThumbnailError('图片解码组件不可用', 'decoder_unavailable')
    })
    let img: Awaited<ReturnType<typeof canvasMod.loadImage>>
    try {
      img = await canvasMod.loadImage(bytes)
    } catch {
      throw new ImageThumbnailError('此图片无法解码，可选择查看原图', 'corrupt')
    }
    const width = img.width
    const height = img.height
    if (!width || !height || Math.max(width, height) > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) {
      throw new ImageThumbnailError('图片尺寸超过缩略图限制，可选择查看原图', 'dimensions')
    }
    const scale = Math.min(1, maxEdge / Math.max(width, height))
    if (scale === 1 && !header.animated && bytes.length <= PASSTHROUGH_MAX_BYTES && PASSTHROUGH_MIMES.has(mimeType)) {
      return { bytes: Buffer.from(bytes), mimeType, width, height, thumbWidth: width, thumbHeight: height }
    }
    const thumbWidth = Math.max(1, Math.round(width * scale))
    const thumbHeight = Math.max(1, Math.round(height * scale))
    const canvas = canvasMod.createCanvas(thumbWidth, thumbHeight)
    try {
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, 0, 0, thumbWidth, thumbHeight)
      const encoded = await canvas.encode('webp', 82)
      if (!encoded.length || encoded.length > MAX_THUMBNAIL_OUTPUT_BYTES) {
        throw new ImageThumbnailError('缩略图输出超过容量限制', 'corrupt')
      }
      return { bytes: encoded, mimeType: 'image/webp', width, height, thumbWidth, thumbHeight }
    } finally {
      canvas.width = canvas.height = 1
    }
  })
}

function packThumbnail(thumb: StoredImageThumbnail): Buffer {
  const meta = Buffer.from(JSON.stringify({
    mimeType: thumb.mimeType,
    width: thumb.width,
    height: thumb.height,
    thumbWidth: thumb.thumbWidth,
    thumbHeight: thumb.thumbHeight,
  } satisfies ThumbnailMeta), 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(meta.length, 0)
  return Buffer.concat([MAGIC, length, meta, thumb.bytes])
}

function unpackThumbnail(raw: Buffer): StoredImageThumbnail | undefined {
  if (raw.length < MAGIC.length + 4 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) return undefined
  const metaLength = raw.readUInt32BE(MAGIC.length)
  if (!metaLength || metaLength > MAX_META_BYTES || MAGIC.length + 4 + metaLength >= raw.length) return undefined
  const payloadOffset = MAGIC.length + 4 + metaLength
  const payloadLength = raw.length - payloadOffset
  if (payloadLength <= 0 || payloadLength > MAX_THUMBNAIL_OUTPUT_BYTES) return undefined
  try {
    const meta = JSON.parse(raw.subarray(MAGIC.length + 4, payloadOffset).toString('utf8')) as Partial<ThumbnailMeta>
    if (
      typeof meta.mimeType !== 'string' || !PASSTHROUGH_MIMES.has(meta.mimeType) ||
      !Number.isSafeInteger(meta.width) || (meta.width ?? 0) <= 0 ||
      !Number.isSafeInteger(meta.height) || (meta.height ?? 0) <= 0 ||
      !Number.isSafeInteger(meta.thumbWidth) || (meta.thumbWidth ?? 0) <= 0 ||
      !Number.isSafeInteger(meta.thumbHeight) || (meta.thumbHeight ?? 0) <= 0
    ) return undefined
    return {
      bytes: Buffer.from(raw.subarray(payloadOffset)),
      mimeType: meta.mimeType,
      width: meta.width!,
      height: meta.height!,
      thumbWidth: meta.thumbWidth!,
      thumbHeight: meta.thumbHeight!,
    }
  } catch {
    return undefined
  }
}

export class ImageThumbnailCache {
  private readonly inflight = new Map<string, Promise<StoredImageThumbnail>>()

  constructor(private readonly getRoot: () => string) {}

  private async cacheFile(tenantId: string, hash: string, create = false): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid thumbnail cache hash')
    const root = this.getRoot()
    const tenant = digest(tenantId)
    const directory = path.join(root, tenant, hash.slice(0, 2))
    if (create) await fs.mkdir(path.dirname(root), { recursive: true })
    for (const current of [root, path.join(root, tenant), directory]) {
      if (create) {
        await fs.mkdir(current, { mode: 0o700 }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        })
      }
      const stat = await fs.lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid thumbnail cache directory')
    }
    return path.join(directory, `${hash}.v1.thumb`)
  }

  async read(tenantId: string, hash: string): Promise<StoredImageThumbnail | undefined> {
    try {
      const file = await this.cacheFile(tenantId, hash)
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_THUMBNAIL_OUTPUT_BYTES + MAX_META_BYTES + 16) return undefined
      const raw = await fs.readFile(file)
      return unpackThumbnail(raw)
    } catch {
      return undefined
    }
  }

  async write(tenantId: string, hash: string, thumb: StoredImageThumbnail): Promise<void> {
    const file = await this.cacheFile(tenantId, hash, true)
    const temporary = `${file}.${randomUUID()}.tmp`
    const packed = packThumbnail(thumb)
    const handle = await fs.open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(packed)
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await fs.link(temporary, file).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      })
    } finally {
      await fs.unlink(temporary).catch(() => {})
    }
  }

  async getOrCreate(
    tenantId: string,
    hash: string,
    mimeType: string,
    loadSource: () => Promise<Buffer>,
  ): Promise<StoredImageThumbnail> {
    const cached = await this.read(tenantId, hash)
    if (cached) return cached
    const key = `${tenantId}:${hash}`
    const pending = this.inflight.get(key)
    if (pending) return pending
    const task = (async () => {
      const again = await this.read(tenantId, hash)
      if (again) return again
      const source = await loadSource()
      const generated = await generateImageThumbnail(source, mimeType)
      await this.write(tenantId, hash, generated).catch(() => {})
      return generated
    })()
    this.inflight.set(key, task)
    try {
      return await task
    } finally {
      if (this.inflight.get(key) === task) this.inflight.delete(key)
    }
  }

  async warm(tenantId: string, hash: string, mimeType: string, bytes: Buffer): Promise<void> {
    if (!supportsThumbnailMime(mimeType)) return
    const existing = await this.read(tenantId, hash)
    if (existing) return
    await this.getOrCreate(tenantId, hash, mimeType, async () => bytes).catch(() => {})
  }
}

export const workspaceThumbnailCache = new ImageThumbnailCache(() =>
  path.join(path.dirname(path.resolve(process.env.DATA_DIR ?? './data/agent.db')), 'workspace-thumbnails'),
)
