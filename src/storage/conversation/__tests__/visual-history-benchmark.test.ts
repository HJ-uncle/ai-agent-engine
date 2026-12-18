import { expect, it } from 'vitest'
import { historySample } from './visual-history-benchmark.js'

it.each(['sqlite', 'jsonl'] as const)('%s measures synthetic image history in independent stores', async backend => {
  const before = [process.env.DATA_DIR, process.env.AETHER_ASSOCIATED_DB, process.env.AETHER_HISTORY_DATA_DIR]
  const [one, two] = await Promise.all([historySample(backend, 1), historySample(backend, 2)])
  expect(one.messages).toBe(1)
  expect(two.messages).toBe(2)
  expect(one.materializedBytes).toBeGreaterThan(48 * 1024)
  expect(two.materializedBytes).toBeGreaterThan(one.materializedBytes + 48 * 1024)
  for (const sample of [one, two]) {
    expect(Number.isFinite(sample.readMs)).toBe(true)
    expect(sample.readMs).toBeGreaterThanOrEqual(0)
  }
  expect([process.env.DATA_DIR, process.env.AETHER_ASSOCIATED_DB, process.env.AETHER_HISTORY_DATA_DIR]).toEqual(before)
}, 30_000)

it('rejects invalid counts before allocating a fixture', async () => {
  await expect(historySample('sqlite', -1)).rejects.toThrow(RangeError)
})
