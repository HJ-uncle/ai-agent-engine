import { createHash } from 'node:crypto'
import { strict as assert } from 'node:assert'
import type { Message } from '../../agent-context/types.js'
import { collectRequestImageStats, projectHistoricalImages } from '../image-history.js'
import { VisualContext } from '../visual-context.js'
import { adaptiveImages } from '../../utils/image-policy.js'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDdwAAAAASUVORK5CYII='
const expectedHash = 'sha256:' + createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')

export function summarize(samples: number[]) {
  assert(samples.length && samples.every(n => Number.isFinite(n) && n >= 0), 'Invalid sample')
  const sorted = [...samples].sort((a, b) => a - b)
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]
  return { n: samples.length, p50: percentile(.5), p95: percentile(.95), max: sorted[sorted.length - 1] }
}

// Deliberately repeat one version: this measures message projection, not image decoding.
export function projectionSample(count: number) {
  assert(adaptiveImages(), 'Run with the default adaptive policy')
  const messages: Message[] = []
  for (let i = 0; i < count; i++) {
    messages.push({ id: `u${i}`, createdAt: 2 * i, role: 'user',
      content: [{ type: 'text', text: '描述图片' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }],
      metadata: { initialVisionInput: true, initialVisionImages: [{ path: '/fixture.png', expectedHash }],
        visualScope: 'fixture', visualIntent: '描述图片', turnId: `t${i}` } })
    if (i + 1 < count) messages.push({ role: 'assistant', content: '已完成', createdAt: 2 * i + 1 })
  }
  if (!count) messages.push({ role: 'user', content: '你好', createdAt: 1 })
  const before = JSON.stringify(messages)
  const run = () => projectHistoricalImages(messages, { stable: true, adaptiveScope: 'fixture',
    retentionWindow: 128000, visual: new VisualContext() })
  const reference = run()
  const stats = collectRequestImageStats(reference.messages)
  assert.equal(stats.totalImages, Math.min(count, 1))
  assert.equal(reference.unloadedImages, Math.max(0, count - 1))
  const times = Array.from({ length: 50 }, () => {
    const start = performance.now()
    const result = run()
    const elapsed = performance.now() - start
    assert.equal(result.unloadedImages, reference.unloadedImages)
    return elapsed
  })
  assert.equal(JSON.stringify(messages), before)
  return { count, projectedImages: stats.totalImages, unloaded: reference.unloadedImages,
    inputBytes: Buffer.byteLength(before), projectedBytes: Buffer.byteLength(JSON.stringify(reference.messages)),
    projectionMs: summarize(times) }
}
