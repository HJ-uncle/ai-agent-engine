import { createCanvas } from '@napi-rs/canvas'
import { imageAllowance, imageDimensionsFromHeader, MAX_NATIVE_IMAGE_BYTES } from '../multimodal-context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VisualContext } from '../../agent-loop/visual-context.js'
import {
  clearImagePreparationCache,
  getImagePreparationCacheStats,
  MAX_ANALYSIS_CACHE_ENTRIES,
  prepareImageForAnalysis,
} from '../image-preparation.js'

function makePng(width: number, height: number, seed = 0): Buffer {
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#1e293b'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#38bdf8'
  for (let i = 0; i < 40; i++) {
    ctx.fillRect(((i + seed) * 73) % width, ((i + seed) * 59) % height, 60, 40)
  }
  return canvas.toBuffer('image/png')
}

function makeFakePngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('prepareImageForAnalysis', () => {
  beforeEach(() => {
    clearImagePreparationCache()
  })

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

  it.each([
    ['overview', 1_200_000, 512 * 1024], ['standard', 2_000_000, 1024 * 1024], ['high', 3_000_000, 2 * 1024 * 1024],
  ] as const)('bounds area and encoded bytes for %s', async (detail, area, bytes) => {
    const canvas = createCanvas(1800, 1800)
    const ctx = canvas.getContext('2d')
    const noise = ctx.createImageData(1800, 1800)
    let n = 12345
    for (let i = 0; i < noise.data.length; i += 4) {
      n = Math.imul(n, 1664525) + 1013904223
      noise.data[i] = n >>> 24
      noise.data[i + 3] = 255
    }
    ctx.putImageData(noise, 0, 0)
    const result = await prepareImageForAnalysis(canvas.toBuffer('image/png'), 'image/png', detail)
    expect(result.precision).toBe(detail)
    expect(result.width! * result.height!).toBeLessThanOrEqual(area)
    expect(result.buffer.length).toBeLessThanOrEqual(bytes)
  })

  it('keeps the original byte cap, expires after fifteen minutes, and separates legacy variants', async () => {
    await expect(prepareImageForAnalysis(Buffer.alloc(MAX_NATIVE_IMAGE_BYTES + 1), 'image/png', 'original')).rejects.toThrow('9 MiB')
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)
    const source = makePng(1500, 1500)
    const prepared = await prepareImageForAnalysis(source, 'image/png', 'standard')
    expect(prepared.width).toBe(1414)
    now.mockReturnValue(899999)
    expect(getImagePreparationCacheStats().entries).toBe(1)
    now.mockReturnValue(900000)
    expect(getImagePreparationCacheStats().entries).toBe(0)
    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'legacy')
    expect((await prepareImageForAnalysis(source, 'image/png', 'standard')).buffer).toBe(source)
  })

  it.each(['image/jpeg', 'image/webp'] as const)('uses bounded header facts for %s allowance', mime => {
    const canvas = createCanvas(640, 480)
    const buffer = mime === 'image/jpeg' ? canvas.toBuffer('image/jpeg', 85) : canvas.toBuffer('image/webp', 85)
    expect(imageDimensionsFromHeader(buffer)).toEqual({ width: 640, height: 480 })
    const url = `data:${mime};base64,${buffer.toString('base64')}`
    expect(imageAllowance({ url })).toBe(1712)
    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'legacy')
    expect(imageAllowance({ url })).toBe(8192)
  })

  it('keeps small images as original without upscaling and does not occupy analysis cache', async () => {
    const small = makePng(400, 300)
    const result = await prepareImageForAnalysis(small, 'image/png', 'standard')
    expect(result.isAnalysisVariant).toBe(false)
    expect(result.precision).toBe('original')
    expect(result.buffer).toBe(small)
    expect(result.width).toBe(400)
    expect(result.height).toBe(300)
    expect(getImagePreparationCacheStats()).toEqual({ entries: 0, bytes: 0, inFlight: 0 })
  })

  it('downscales oversized PNGs to the requested analysis precision while preserving original when requested', async () => {
    const large = makePng(3200, 1800)
    const standard = await prepareImageForAnalysis(large, 'image/png', 'standard')
    expect(standard.isAnalysisVariant).toBe(true)
    expect(standard.precision).toBe('standard')
    expect(standard.width).toBe(1600)
    expect(standard.height).toBe(900)
    expect(standard.buffer.length).toBeLessThan(large.length)

    const exact = await prepareImageForAnalysis(large, 'image/png', 'original')
    expect(exact.isAnalysisVariant).toBe(false)
    expect(exact.precision).toBe('original')
    expect(exact.buffer).toBe(large)
  })

  it('reuses cached analysis variants by originalHash, precision, and mime', async () => {
    const large = makePng(3200, 1800, 1)
    const first = await prepareImageForAnalysis(large, 'image/png', 'standard')
    const second = await prepareImageForAnalysis(large, 'image/png', 'standard')
    expect(second).toBe(first)
    expect(second.buffer).toBe(first.buffer)

    // Different precision produces a distinct cache entry.
    const overview = await prepareImageForAnalysis(large, 'image/png', 'overview')
    expect(overview).not.toBe(first)
    expect(overview.width).toBe(1280)
    expect(overview.height).toBe(720)
    expect(getImagePreparationCacheStats().entries).toBe(2)

    // Modified image bytes (different hash) never hit the stale variant.
    const modified = makePng(3200, 1800, 2)
    const third = await prepareImageForAnalysis(modified, 'image/png', 'standard')
    expect(third).not.toBe(first)
    expect(getImagePreparationCacheStats().entries).toBe(3)
  })

  it('deduplicates concurrent preparation calls for the same image and precision', async () => {
    const large = makePng(2400, 1350, 7)
    const [a, b, c] = await Promise.all([
      prepareImageForAnalysis(large, 'image/png', 'standard'),
      prepareImageForAnalysis(large, 'image/png', 'standard'),
      prepareImageForAnalysis(large, 'image/png', 'standard'),
    ])
    expect(a.isAnalysisVariant).toBe(true)
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(getImagePreparationCacheStats()).toMatchObject({ entries: 1, inFlight: 0 })
  })

  it('evicts least-recently-used entries when cache exceeds its bounded entry limit', async () => {
    const firstImg = makePng(2000, 1200, 10)
    const firstVariant = await prepareImageForAnalysis(firstImg, 'image/png', 'standard')
    const secondImg = makePng(2000, 1200, 11)
    const secondVariant = await prepareImageForAnalysis(secondImg, 'image/png', 'standard')

    // Touch firstImg so secondImg becomes the least-recently-used entry.
    expect(await prepareImageForAnalysis(firstImg, 'image/png', 'standard')).toBe(firstVariant)

    for (let i = 0; i < MAX_ANALYSIS_CACHE_ENTRIES - 1; i++) {
      await prepareImageForAnalysis(makePng(2000, 1200, 20 + i), 'image/png', 'standard')
    }

    const stats = getImagePreparationCacheStats()
    expect(stats.entries).toBe(MAX_ANALYSIS_CACHE_ENTRIES)
    expect(stats.bytes).toBeGreaterThan(0)

    // firstImg stayed warm; secondImg was evicted and must re-encode.
    expect(await prepareImageForAnalysis(firstImg, 'image/png', 'standard')).toBe(firstVariant)
    expect(await prepareImageForAnalysis(secondImg, 'image/png', 'standard')).not.toBe(secondVariant)
  })

  it('skips decoding and falls back to original when header dimensions exceed MAX_DECODED_PIXELS', async () => {
    // 5000 x 5000 = 25,000,000 px > 10,240,000 px guard (header-only synthetic PNG bomb).
    const bomb = makeFakePngHeader(5000, 5000)
    const result = await prepareImageForAnalysis(bomb, 'image/png', 'standard')
    expect(result.isAnalysisVariant).toBe(false)
    expect(result.precision).toBe('original')
    expect(result.buffer).toBe(bomb)
    expect(result.width).toBe(5000)
    expect(result.height).toBe(5000)
    expect(getImagePreparationCacheStats().entries).toBe(0)
  })

  it('falls back to original on unsupported MIME types or invalid bytes', async () => {
    const fake = Buffer.from('not-a-valid-png')
    const gif = await prepareImageForAnalysis(fake, 'image/gif', 'standard')
    expect(gif.isAnalysisVariant).toBe(false)
    expect(gif.buffer).toBe(fake)

    const invalid = await prepareImageForAnalysis(fake, 'image/png', 'standard')
    expect(invalid.isAnalysisVariant).toBe(false)
    expect(invalid.buffer).toBe(fake)
  })

  it('treats reading the original after an analysis variant as a precision upgrade rather than a duplicate repeat', () => {
    const visual = new VisualContext()
    const file = { path: 'screen.png', expectedHash: 'sha256:' + 'a'.repeat(64) }
    visual.registerInitial('u1', [{ ...file, precision: 'standard' }])
    visual.beginProjection(128000)
    visual.projectInitial('u1', 0, 'live')
    visual.finish([{ id: 'u1', role: 'user', content: 'check' }], 'success')

    visual.recordRead('tool-orig', { ...file, encoding: 'binary-or-non-utf8', lineEnding: 'none', utf8Bom: false }, 'original')
    expect(visual.reminder()).toBeUndefined()
    expect(visual.metrics()).toMatchObject({ analysisVariants: 1, precisionUpgrades: 1, duplicateReads: 0 })
  })
})
