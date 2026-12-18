import { expect, it } from 'vitest'
import { getImagePreparationCacheStats } from '../image-preparation.js'
import { preparationSample } from './visual-preparation-benchmark.js'

it('measures reproducible synthetic variants and leaves the cache empty after each sample', async () => {
  const first = await preparationSample()
  expect(getImagePreparationCacheStats()).toEqual({ entries: 0, bytes: 0, inFlight: 0 })
  const second = await preparationSample()
  expect(getImagePreparationCacheStats()).toEqual({ entries: 0, bytes: 0, inFlight: 0 })
  for (const sample of [first, second]) {
    // Scheduling noise can invert timings; the sample verifies cache hits by identity.
    for (const ms of [sample.coldMs, sample.warmMs]) {
      expect(Number.isFinite(ms)).toBe(true)
      expect(ms).toBeGreaterThanOrEqual(0)
    }
    expect(sample.outputBytes).toBeGreaterThan(0)
    expect(sample.outputBytes).toBeLessThan(sample.sourceBytes)
    expect(sample.cacheBytes).toBe(sample.outputBytes)
  }
  expect(second.sourceBytes).toBe(first.sourceBytes)
  expect(second.outputBytes).toBe(first.outputBytes)
})
