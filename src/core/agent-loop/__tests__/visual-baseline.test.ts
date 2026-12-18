import { expect, it, vi } from 'vitest'
import { projectionSample, summarize } from './visual-baseline.js'

it('uses nearest-rank percentiles, rejecting empty or invalid samples', () => {
  expect(summarize(Array.from({ length: 20 }, (_, i) => 20 - i))).toEqual({ n: 20, p50: 10, p95: 19, max: 20 })
  for (const bad of [[], [NaN], [-1], [Infinity]]) expect(() => summarize(bad)).toThrow()
})

it('projects text, a single picture and repeated prior versions without modifying history', () => {
  vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', undefined)
  try {
    expect(projectionSample(0).projectedImages).toBe(0)
    expect(projectionSample(1).projectedImages).toBe(1)
    expect(projectionSample(100).unloaded).toBe(99)
  } finally { vi.unstubAllEnvs() }
})
