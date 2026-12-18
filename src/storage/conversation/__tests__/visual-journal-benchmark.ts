import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { AgentContext, Message } from '../../../core/agent-context/types.js'
import { VisualJournal } from '../../../core/agent-loop/visual-receipt.js'
import { VisualContext } from '../../../core/agent-loop/visual-context.js'

// Called only from the history benchmark's isolated, environment-allowlisted child.
export async function journalBenchmark(backend: 'sqlite' | 'jsonl') {
  const db = path.resolve('synthetic.db')
  assert(process.send && path.basename(path.dirname(process.cwd())) === 'visual-history')
  assert([process.env.DATA_DIR, process.env.AETHER_HISTORY_DATA_DIR, process.env.AETHER_ASSOCIATED_DB].every(p => p === db))
  const { initDb, closeDb } = await import('../../sqlite/db.js')
  const History = backend === 'sqlite' ? (await import('../history.js')).SQLiteConversationHistory
    : (await import('../jsonl-history.js')).JSONLConversationHistory
  const { createCanvas } = await import('@napi-rs/canvas')
  const canvas = createCanvas(256, 256)
  const ctx = canvas.getContext('2d')
  const pixels = ctx.createImageData(256, 256)
  let seed = 42
  for (let i = 0; i < pixels.data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24
  }
  ctx.putImageData(pixels, 0, 0)
  const bytes = canvas.toBuffer('image/png')
  const url = 'data:image/png;base64,' + bytes.toString('base64')
  const file = { path: '/fixture.png', expectedHash: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }
  try {
    await initDb()
    const history = new History()
    let serial = 0
    const request = (sessionId: string, image: boolean) => {
      const turnId = `t${++serial}`
      const task = { turnId, rootRunId: `r${serial}` }
      const agent = { tenantId: 'synthetic', sessionId, ...task, history, modelCaps: { vision: true } } as unknown as AgentContext
      const message: Message = { id: `u${serial}`, role: 'user', content: '描述', metadata: task }
      if (image) {
        message.modelInputContent = [{ type: 'image_url', image_url: { url } }]
        message.metadata = { ...task, initialVisionInput: true, initialVisionImages: [file] }
      }
      const input = [message]
      const journal = VisualJournal.open(agent, 'fixture', false)
      assert(journal)
      const run = async () => {
        const start = performance.now()
        await journal.attempt(input)
        const sent = performance.now()
        await journal.sent()
        const terminal = performance.now()
        await journal.confirm()
        const end = performance.now()
        return { preRequestMs: sent - start, firstResponseMs: terminal - sent, endMs: end - terminal,
          firstVisibleProxyMs: terminal - start, totalMs: end - start }
      }
      const verify = async () => {
        const visual = new VisualContext()
        const reader = VisualJournal.open(agent, 'fixture', true)
        assert(reader)
        await reader.restore(input, visual)
        if (image) assert.equal(visual.state(visual.initialId(message.id, 0)), 'presented', 'missing persisted confirmation')
        else assert.equal(visual.metrics(), undefined, 'text must not create an image receipt')
      }
      return { run, verify }
    }
    const scenario = async (name: string, image: boolean, width: number) => {
      const batches = []
      for (let i = -1; i < 20; i++) {
        // Fresh session per batch; all four concurrent turns share that session's queue.
        const group = Array.from({ length: width }, () => request(`${name}-${i}`, image))
        const start = performance.now()
        const requests = await Promise.all(group.map(r => r.run()))
        const batchMs = performance.now() - start
        for (const r of group) await r.verify()
        if (i >= 0) batches.push({ batchMs, requests })
      }
      return batches
    }
    return { imageBytes: bytes.length, text: await scenario('text', false, 1),
      single: await scenario('single', true, 1), concurrent: await scenario('parallel', true, 4) }
  } finally { await closeDb() }
}
