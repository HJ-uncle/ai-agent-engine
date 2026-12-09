import { describe, expect, it } from 'vitest'
import { mergeRootRunOutputMetrics, parseRootRunOutputMetricsInput } from './turn-output.js'

describe('root run output metrics contract', () => {
  it('rejects malformed measurements and client-owned identity fields', () => {
    for (const input of [
      { firstOutputMs: -1, measuredAt: 1 },
      { firstOutputMs: Number.POSITIVE_INFINITY, measuredAt: 1 },
      { firstOutputMs: 1, measuredAt: -1 },
      { sampleTokens: 0, sampleDurationMs: 1, measuredAt: 1 },
      { sampleTokens: 1.5, sampleDurationMs: 1, measuredAt: 1 },
      { sampleTokens: 1, measuredAt: 1 },
      { sampleDurationMs: 1, measuredAt: 1 },
      { measuredAt: 1 },
      { firstOutputMs: 1, measuredAt: 1, reporter: 'other' },
      { firstOutputMs: 1, measuredAt: 1, schemaVersion: 1 },
    ]) expect(() => parseRootRunOutputMetricsInput(input)).toThrow(expect.objectContaining({ code: 'OUTPUT_METRICS_INVALID' }))
  })

  it('merges stages without allowing a late request or a different retry to overwrite the terminal sample', () => {
    const first = mergeRootRunOutputMetrics(undefined, { firstOutputMs: 25, measuredAt: 100 })
    const complete = mergeRootRunOutputMetrics(first, { sampleTokens: 12, sampleDurationMs: 200, measuredAt: 300 })
    expect(complete).toEqual({ schemaVersion: 1, reporter: 'aether-renderer', firstOutputMs: 25, sampleTokens: 12, sampleDurationMs: 200, measuredAt: 300 })
    expect(mergeRootRunOutputMetrics(complete, { firstOutputMs: 25, sampleTokens: 12, sampleDurationMs: 200, measuredAt: 300 })).toBe(complete)
    expect(mergeRootRunOutputMetrics(complete, { firstOutputMs: 25, measuredAt: 999 })).toBe(complete)
    for (const input of [
      { firstOutputMs: 30, measuredAt: 999 },
      { firstOutputMs: 25, sampleTokens: 13, sampleDurationMs: 200, measuredAt: 300 },
      { firstOutputMs: 25, sampleTokens: 12, sampleDurationMs: 201, measuredAt: 300 },
      { firstOutputMs: 25, sampleTokens: 12, sampleDurationMs: 200, measuredAt: 301 },
    ]) expect(() => mergeRootRunOutputMetrics(complete, input)).toThrow(expect.objectContaining({ code: 'OUTPUT_METRICS_CONFLICT' }))
  })
})
