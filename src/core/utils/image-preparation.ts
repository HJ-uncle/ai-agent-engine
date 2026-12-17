import { createHash } from 'node:crypto'
import { stableImages } from './image-policy.js'
import { imageDimensionsFromHeader, MAX_NATIVE_IMAGE_BYTES } from './multimodal-context.js'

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

const MiB = 1024 * 1024
const TARGETS = {
  overview: { pixels: 1_200_000, bytes: MiB / 2 },
  standard: { pixels: 2_000_000, bytes: MiB },
  high: { pixels: 3_000_000, bytes: 2 * MiB },
}
const RESIZABLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

// Cap decoded pixel area (matches Codex's 10.24M px guard) so tiny compressed
// images with huge dimensions cannot blow up canvas memory during decode.
export const MAX_DECODED_PIXELS = 10_240_000
export const MAX_ANALYSIS_CACHE_ENTRIES = stableImages() ? 24 : 8
export const MAX_ANALYSIS_CACHE_BYTES = (stableImages() ? 32 : 8) * MiB
const ANALYSIS_CACHE_TTL_MS = (stableImages() ? 15 : 10) * 60 * 1000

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
 * decoded pixel guard. Stable mode rejects inputs above the native byte cap;
 * decode failures and unknown headers preserve the original without caching.
 */
export async function prepareImageForAnalysis(
  buffer: Buffer,
  mime: string,
  precision: ImagePrecision,
  options?: PrepareImageOptions,
): Promise<PreparedImage> {
  const stable = stableImages()
  if (stable && buffer.length > MAX_NATIVE_IMAGE_BYTES) throw new RangeError('Image exceeds 9 MiB limit')
  const original: PreparedImage = { buffer, mime, precision: 'original', isAnalysisVariant: false }
  if (precision === 'original' || !RESIZABLE_MIMES.has(mime) || !buffer.length) return original

  const maxEdge = MAX_EDGE[precision]
  const target = stable ? TARGETS[precision] : { pixels: Infinity, bytes: MiB }
  const probed = imageDimensionsFromHeader(buffer)
  // Never pass unknown dimensions to a native decoder: the post-decode guard is too late.
  if (!probed || (mime === 'image/png' && buffer[0] !== 0x89)
    || (mime === 'image/jpeg' && buffer[0] !== 0xff)
    || (mime === 'image/webp' && buffer[0] !== 0x52)) return original
  const pixels = probed.width * probed.height
  if (pixels > MAX_DECODED_PIXELS || (Math.max(probed.width, probed.height) <= maxEdge
    && pixels <= target.pixels && buffer.length <= target.bytes)) return { ...original, ...probed }

  const hash = options?.originalHash ?? sha256(buffer)
  const cacheKey = `${stable}:${hash}:${precision}:${mime}`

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
      let scale = Math.min(1, maxEdge / longest, Math.sqrt(target.pixels / (width * height)))
      const round = stable ? Math.floor : Math.round
      // Keep PNG transparency and text edges; retry from the source, not the previous variant.
      for (let attempt = 0; attempt < 3; attempt++) {
        const w = Math.max(1, round(width * scale))
        const h = Math.max(1, round(height * scale))
        const canvas = createCanvas(w, h)
        canvas.getContext('2d').drawImage(img, 0, 0, w, h)
        const encoded = mime === 'image/jpeg' ? canvas.toBuffer('image/jpeg', 85)
          : mime === 'image/webp' ? canvas.toBuffer('image/webp', 85) : canvas.toBuffer('image/png')
        if (!stable && (encoded.length > buffer.length || (encoded.length === buffer.length && scale === 1))) break
        if (stable && encoded.length > target.bytes) {
          scale *= 0.9 * Math.sqrt(target.bytes / encoded.length)
          continue
        }
        const prepared = { buffer: encoded, mime, width: w, height: h, precision, isAnalysisVariant: true }
        putCachedVariant(cacheKey, prepared)
        return prepared
      }
      return { ...original, width, height }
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
