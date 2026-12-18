import { createHash, randomUUID } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import { projectHistoricalImages } from '../image-history.js'
import { VisualJournal, type VisualReceipt } from '../visual-receipt.js'
import { VisualContext } from '../visual-context.js'

beforeEach(() => { vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'adaptive') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

const pictures = [16, 512, 32].map((edge, i) => {
  const bytes = createCanvas(edge, edge).toBuffer('image/png')
  const base64 = bytes.toString('base64')
  return {
    file: { path: `${i}.png`, expectedHash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), precision: 'standard' },
    part: { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } }, chars: base64.length,
  }
})
const scope = 'sha256:' + createHash('sha256').update('isolated-scope').digest('hex')

function fixture() {
  const events: VisualReceipt[] = []
  const keys: string[] = []
  const history = {
    readVisual: vi.fn(async (_scope: unknown, key: string) => events.filter((_, i) => keys[i] === key)),
    appendVisual: vi.fn(async (_scope: unknown, key: string, receipt: VisualReceipt) => {
      keys.push(key)
      events.push(structuredClone(receipt))
    }),
  }
  const ctx = { history, modelCaps: { vision: true }, tenantId: randomUUID(), sessionId: randomUUID(),
    turnId: randomUUID(), rootRunId: randomUUID(), userMessageId: randomUUID() } as unknown as AgentContext
  const user: Message = { role: 'user', id: ctx.userMessageId, content: '看附件',
    modelInputContent: pictures.flatMap(({ part }, i) => [{ type: 'text', text: `附件${i + 1}` }, part]),
    metadata: { turnId: ctx.turnId, rootRunId: ctx.rootRunId, initialVisionInput: true, visualScope: scope,
      initialVisionImages: pictures.map(p => p.file) } }
  const project = (limit?: number) => projectHistoricalImages([user], {
    stable: true, retentionWindow: 128000, maxBatchBase64Chars: limit,
  }).messages
  async function record(messages: Message[]) {
    const journal = VisualJournal.open(ctx, scope, false)!
    await journal.attempt(messages)
    await journal.sent()
    await journal.confirm()
  }
  async function restore(context = ctx, identity = scope) {
    const visual = new VisualContext()
    const calls = vi.spyOn(visual, 'restoreDelivery')
    await VisualJournal.open(context, identity, true)!.restore([user], visual)
    return calls.mock.calls.map(([, ordinal, file, , state]) => [ordinal, file.path, state])
  }
  return { ctx, history, events, user, project, record, restore }
}

describe('visual receipt combinations', () => {
  it('keeps the third source identity when the middle attachment is deferred by budget', async () => {
    const f = fixture()
    await f.record(f.project())
    const all = f.events[0].images
    expect(all).toHaveLength(3)
    const projected = f.project(pictures[0].chars + pictures[2].chars)
    expect(projected[0].metadata.initialVisionImages.map((file: { path: string }) => file.path)).toEqual(['0.png', '2.png'])
    await f.record(projected)
    expect(f.events[3].images.map(i => i.source)).toEqual([all[0].source, all[2].source])
    expect(f.user.metadata.initialVisionImages).toHaveLength(3)
  })

  it('restores only confirmed attachments at their durable ordinals, not the deferred middle one', async () => {
    const f = fixture()
    await f.record(f.project(pictures[0].chars + pictures[2].chars))
    expect(f.events[0].images.map(i => i.original)).toEqual([pictures[0], pictures[2]].map(p => p.file.expectedHash.slice(7)))
    expect(await f.restore()).toEqual([[0, '0.png', 'presented'], [2, '2.png', 'presented']])
  })

  it('retains the first confirmed attachment even if no other attachment was sent', async () => {
    const f = fixture()
    await f.record(f.project(pictures[0].chars))
    expect(f.events[0].images).toHaveLength(1)
    expect(await f.restore()).toEqual([[0, '0.png', 'presented']])
  })

  it('does not restore mismatched bytes or discard confirmed siblings', async () => {
    const f = fixture()
    await f.record(f.project())
    f.user.modelInputContent = (f.user.modelInputContent as any[]).map(part => part === pictures[1].part ? pictures[0].part : part)
    expect(await f.restore()).toEqual([[0, '0.png', 'presented'], [2, '2.png', 'presented']])
  })

  it.each(['attempt', 'sent', 'confirmed'])('never infers confirmation after a failed %s write', async stage => {
    const f = fixture()
    const save = f.history.appendVisual.getMockImplementation()!
    f.history.appendVisual.mockImplementation(async (context, key, receipt) => {
      if (receipt.stage === stage) throw new Error('isolated write failure')
      await save(context, key, receipt)
    })
    await f.record(f.project())
    expect(f.events.map(e => e.stage)).toEqual(stage === 'attempt' ? [] : stage === 'sent' ? ['attempt'] : ['attempt', 'sent'])
    expect((await f.restore()).some(([, , state]) => state === 'presented')).toBe(false)
  })

  it('pins the original generation and propagates stale writes instead of rebasing on a replacement', async () => {
    const f = fixture()
    const epoch = vi.fn(async () => 7)
    Object.assign(f.history, { visualEpoch: epoch })
    f.ctx.executionAttemptId = randomUUID()
    const journal = VisualJournal.open(f.ctx, scope, false)!
    await journal.beforeHistory()
    epoch.mockResolvedValue(8)
    f.history.appendVisual.mockRejectedValueOnce(Object.assign(new Error('expired'), { code: 'VISUAL_STALE' }))
    await expect(journal.attempt(f.project())).rejects.toMatchObject({ code: 'VISUAL_STALE' })
    expect(epoch).toHaveBeenCalledTimes(1)
    expect(f.history.appendVisual).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.anything(),
      expect.objectContaining({ epoch: 7, attemptId: f.ctx.executionAttemptId, rootRunId: f.ctx.rootRunId }))
    await journal.confirm()
    expect(f.history.appendVisual).toHaveBeenCalledTimes(1)
  })

  it('does not promote a truncated chain and keeps sparse attachment counts correct', async () => {
    const f = fixture()
    await f.record(f.project(pictures[0].chars + pictures[2].chars))
    const visual = new VisualContext()
    await VisualJournal.open(f.ctx, scope, true)!.restore([f.user], visual)
    expect(visual.metrics()?.imageReads).toBe(0)
    f.events.shift()
    expect(await f.restore()).toEqual([])
  })

  it('does not restore or rewrite evidence on a read error', async () => {
    const f = fixture()
    await f.record(f.project())
    f.history.readVisual.mockRejectedValueOnce(new Error('isolated read failure'))
    expect(await f.restore()).toEqual([])
    expect(f.history.appendVisual).toHaveBeenCalledTimes(3)
    expect(await f.restore()).toHaveLength(3)
  })

  it.each(['tenantId', 'sessionId', 'rootRunId', 'turnId'] as const)('does not bridge %s even with reused message IDs', async key => {
    const f = fixture()
    await f.record(f.project())
    expect(await f.restore()).toHaveLength(3)
    expect(await f.restore({ ...f.ctx, [key]: randomUUID() })).toEqual([])
    expect(f.history.readVisual.mock.calls[0][1]).not.toBe(f.history.readVisual.mock.calls[1][1])
  })

  it('never uses cross-scope or child receipts', async () => {
    const f = fixture()
    await f.record(f.project())
    expect(await f.restore(f.ctx, 'sha256:' + 'b'.repeat(64))).toEqual([])
    expect(VisualJournal.open({ ...f.ctx, runId: randomUUID() }, scope, true)).toBeUndefined()
    expect(VisualJournal.open({ ...f.ctx, parentSessionId: randomUUID() }, scope, true)).toBeUndefined()
  })
})
