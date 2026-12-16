import { createHash } from 'node:crypto'
import { imageDimensionsFromHeader } from './multimodal-context.js'

export type ImagePrecision = 'original' | 'high' | 'standard' | 'overview'

export interface PreparedImage {
  buffer: Buffer
  mime: string
  width?: number
  height?: number
  precision: ImagePrecision
  isAnalysisVariant: boolean
}

export interface PrepareImageOptions {
  originalHash?: string
}

const MAX_EDGE: Record<Exclude<ImagePrecision, 'original'>, number> = {
  high: 2048,
  standard: 1600,
  overview: 1280,
}

const ANALYSIS_BYTE_THRESHOLD = 1024 * 1024
const RESIZABLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

// Cap decoded pixel area (matches Codex's 10.24M px guard) so tiny compressed
// images with huge dimensions cannot blow up canvas memory during decode.
export const MAX_DECODED_PIXELS = 10_240_000
export const MAX_ANALYSIS_CACHE_ENTRIES = 8
export const MAX_ANALYSIS_CACHE_BYTES = 8 * 1024 * 1024
const ANALYSIS_CACHE_TTL_MS = 10 * 60 * 1000

interface CacheEntry {
  result: PreparedImage
  bytes: number
  expiresAt: number
}

const analysisCache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<PreparedImage>>()
let cachedBytes = 0

function sha256(buffer: Buffer): string {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`
}

function headerDimensions(buffer: Buffer, mime: string): { width: number; height: number } | undefined {
  if (mime === 'image/png') return imageDimensionsFromHeader(buffer)
  if (mime === 'image/jpeg' && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let i = 2
    while (i + 3 < buffer.length) {
      if (buffer[i] !== 0xff) break
      while (i < buffer.length && buffer[i] === 0xff) i++
      if (i >= buffer.length) break
      const marker = buffer[i++]
      if (marker === 0xd8 || marker === 0x01) continue
      if (marker === 0xd9 || marker === 0xda) break
      if (i + 1 >= buffer.length) break
      const segLen = buffer.readUInt16BE(i)
      if (segLen < 2 || i + segLen > buffer.length) break
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15 carry image dimensions.
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen >= 7) {
          const height = buffer.readUInt16BE(i + 3)
          const width = buffer.readUInt16BE(i + 5)
          if (width > 0 && height > 0) return { width, height }
        }
        break
      }
      i += segLen
    }
  }
  if (
    mime === 'image/webp' &&
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buffer.toString('ascii', 12, 16)
    if (chunk === 'VP8X') {
      const width = 1 + buffer[24] + (buffer[25] << 8) + (buffer[26] << 16)
      const height = 1 + buffer[27] + (buffer[28] << 8) + (buffer[29] << 16)
      if (width > 0 && height > 0) return { width, height }
    } else if (chunk === 'VP8 ' && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff
      const height = buffer.readUInt16LE(28) & 0x3fff
      if (width > 0 && height > 0) return { width, height }
    } else if (chunk === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      if (width > 0 && height > 0) return { width, height }
    }
  }
  return undefined
}

function evictExpired(now: number): void {
  for (const [key, entry] of analysisCache) {
    if (entry.expiresAt <= now) {
      analysisCache.delete(key)
      cachedBytes -= entry.bytes
    }
  }
}

function getCachedVariant(key: string): PreparedImage | undefined {
  const entry = analysisCache.get(key)
  if (!entry) return undefined
  const now = Date.now()
  if (entry.expiresAt <= now) {
    analysisCache.delete(key)
    cachedBytes -= entry.bytes
    return undefined
  }
  // Refresh LRU recency by reinserting at Map tail.
  analysisCache.delete(key)
  analysisCache.set(key, entry)
  return entry.result
}

function putCachedVariant(key: string, result: PreparedImage): void {
  const bytes = result.buffer.length
  if (!result.isAnalysisVariant || bytes === 0 || bytes > MAX_ANALYSIS_CACHE_BYTES) return
  const now = Date.now()
  evictExpired(now)
  const existing = analysisCache.get(key)
  if (existing) {
    analysisCache.delete(key)
    cachedBytes -= existing.bytes
  }
  while (
    analysisCache.size >= MAX_ANALYSIS_CACHE_ENTRIES ||
    cachedBytes + bytes > MAX_ANALYSIS_CACHE_BYTES
  ) {
    const oldestKey = analysisCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = analysisCache.get(oldestKey)!
    analysisCache.delete(oldestKey)
    cachedBytes -= oldest.bytes
  }
  analysisCache.set(key, { result, bytes, expiresAt: now + ANALYSIS_CACHE_TTL_MS })
  cachedBytes += bytes
}

/** Test/diagnostic helper to inspect current analysis cache footprint. */
export function getImagePreparationCacheStats(): { entries: number; bytes: number; inFlight: number } {
  evictExpired(Date.now())
  return { entries: analysisCache.size, bytes: cachedBytes, inFlight: inFlight.size }
}

/** Clear cached analysis variants (used by tests or explicit reset). */
export function clearImagePreparationCache(): void {
  analysisCache.clear()
  cachedBytes = 0
}

/**
 * Prepare a temporary analysis variant for large images without touching the
 * original file on disk. Uses a bounded in-memory LRU cache keyed by
 * (originalHash, precision, mime) with in-flight deduplication and a maximum
 * decoded pixel guard. Falls back to the original buffer on any error, guard
 * trip, or when resizing provides no dimension/size benefit.
 */
export async function prepareImageForAnalysis(
  buffer: Buffer,
  mime: string,
  precision: ImagePrecision,
  options?: PrepareImageOptions,
): Promise<PreparedImage> {
  const original: PreparedImage = { buffer, mime, precision: 'original', isAnalysisVariant: false }
  if (precision === 'original' || !RESIZABLE_MIMES.has(mime) || !buffer.length) return original

  const maxEdge = MAX_EDGE[precision]
  const probed = headerDimensions(buffer, mime)
  if (probed) {
    if (probed.width * probed.height > MAX_DECODED_PIXELS) {
      return { ...original, width: probed.width, height: probed.height }
    }
    if (Math.max(probed.width, probed.height) <= maxEdge && buffer.length <= ANALYSIS_BYTE_THRESHOLD) {
      return { ...original, width: probed.width, height: probed.height }
    }
  }

  const hash = options?.originalHash ?? sha256(buffer)
  const cacheKey = `${hash}:${precision}:${mime}`

  const cached = getCachedVariant(cacheKey)
  if (cached) return cached

  const pending = inFlight.get(cacheKey)
  if (pending) return pending

  const task = (async (): Promise<PreparedImage> => {
    try {
      const { createCanvas, loadImage } = await import('@napi-rs/canvas')
      const img = await loadImage(buffer)
      const width = img.width
      const height = img.height
      if (!width || !height) return original
      if (width * height > MAX_DECODED_PIXELS) {
        return { ...original, width, height }
      }

      const longest = Math.max(width, height)
      if (longest <= maxEdge && buffer.length <= ANALYSIS_BYTE_THRESHOLD) {
        return { ...original, width, height }
      }

      const scale = Math.min(1, maxEdge / longest)
      const targetWidth = Math.max(1, Math.round(width * scale))
      const targetHeight = Math.max(1, Math.round(height * scale))

      const canvas = createCanvas(targetWidth, targetHeight)
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0, targetWidth, targetHeight)

      const encoded = mime === 'image/jpeg'
        ? canvas.toBuffer('image/jpeg', 85)
        : mime === 'image/webp'
          ? canvas.toBuffer('image/webp', 85)
          : canvas.toBuffer('image/png')

      const shrankDimensions = targetWidth < width || targetHeight < height
      const shrankBytes = encoded.length < buffer.length
      if (!shrankBytes && (!shrankDimensions || encoded.length > buffer.length)) {
        return { ...original, width, height }
      }

      const prepared: PreparedImage = {
        buffer: encoded,
        mime,
        width: targetWidth,
        height: targetHeight,
        precision,
        isAnalysisVariant: true,
      }
      putCachedVariant(cacheKey, prepared)
      return prepared
    } catch {
      return original
    }
  })()

  inFlight.set(cacheKey, task)
  try {
    return await task
  } finally {
    if (inFlight.get(cacheKey) === task) inFlight.delete(cacheKey)
  }
}
