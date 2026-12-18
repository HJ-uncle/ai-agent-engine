import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import {
  clearImagePreparationCache,
  getImagePreparationCacheStats,
  prepareImageForAnalysis,
} from '../image-preparation.js'

// Fixed shapes only: no external assets, fonts or randomness.
function syntheticPng(): Buffer {
  const canvas = createCanvas(3200, 1800)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#172033'
  ctx.fillRect(0, 0, 3200, 1800)
  for (let row = 0; row < 90; row++) {
    ctx.fillStyle = row % 3 ? '#87cefa' : '#fffacd'
    for (let col = 0; col < 20; col++) {
      ctx.fillRect(col * 160, row * 20, 40 + 2 * ((row * 17 + col * 31) % 55), 12)
    }
  }
  return canvas.toBuffer('image/png')
}

/** Run serially in a dedicated process. Cold means an empty variant cache, not process startup. */
export async function preparationSample(): Promise<{
  coldMs: number; warmMs: number; cacheBytes: number; sourceBytes: number; outputBytes: number
}> {
  const source = syntheticPng()
  const repeat = Buffer.from(source)
  assert.equal(getImagePreparationCacheStats().inFlight, 0, 'preparation benchmark requires an idle cache')
  clearImagePreparationCache()
  try {
    assert.deepEqual(getImagePreparationCacheStats(), { entries: 0, bytes: 0, inFlight: 0 })
    const start = performance.now()
    const cold = await prepareImageForAnalysis(source, 'image/png', 'standard')
    const coldMs = performance.now() - start
    const cached = getImagePreparationCacheStats()
    assert.equal(cold.isAnalysisVariant, true)
    assert.equal(cold.precision, 'standard')
    assert.equal(cold.mime, 'image/png')
    assert.deepEqual(cached, { entries: 1, bytes: cold.buffer.length, inFlight: 0 })

    // A separate buffer forces a content-based lookup. Both timings include hashing.
    const next = performance.now()
    const warm = await prepareImageForAnalysis(repeat, 'image/png', 'standard')
    const warmMs = performance.now() - next
    assert.equal(warm, cold, 'expected reuse of the cached variant')
    assert.deepEqual(getImagePreparationCacheStats(), cached)
    const decoded = await loadImage(warm.buffer)
    assert.deepEqual([decoded.width, decoded.height, warm.width, warm.height], [1600, 900, 1600, 900])
    assert.ok(warm.buffer.length > 0 && warm.buffer.length < source.length)
    return { coldMs, warmMs, cacheBytes: cached.bytes, sourceBytes: source.length, outputBytes: warm.buffer.length }
  } finally {
    clearImagePreparationCache()
  }
}
