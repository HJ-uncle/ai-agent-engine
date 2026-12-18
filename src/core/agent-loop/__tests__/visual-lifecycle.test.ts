import { createHash, randomUUID } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import type { VisualReceipt } from '../visual-receipt.js'
import { VisualContext } from '../visual-context.js'
import { ReActStrategy } from '../react.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
beforeEach(() => { vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'adaptive') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

const bytes = createCanvas(2048, 1024).toBuffer('image/png')
const url = 'data:image/png;base64,' + bytes.toString('base64')
const image = { path: 'a.png', expectedHash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), precision: 'high' as const }
const input = [{ type: 'text', text: '分析截图' }, { type: 'image_url', image_url: { url } }]
const rejected = Object.assign(new Error('payload too large'), { status: 413 })
const complete = { done: true, content: '已处理', finishReason: 'stop' as const }

function fixture(stream: LLMAdapter['stream']) {
  const messages: Message[] = []
  const events: VisualReceipt[] = []
  const keys: string[] = []
  const ctx = {
    tenantId: randomUUID(), sessionId: randomUUID(), rootRunId: randomUUID(), turnId: randomUUID(),
    userMessageId: randomUUID(), assistantMessageId: randomUUID(), workspaceDir: '/scratch', projectRoot: '/project',
    tokenBudget: 100000, resolvedModel: { provider: 'fixture', model: 'vision', baseUrl: 'https://example.invalid/v1' },
    modelCaps: { vision: true, contextWindow: 100000 },
    history: {
      getHistory: async () => [...messages], getFullHistory: async () => [...messages],
      append: async (m: Message) => { messages.push(m); return m.id },
      readVisual: vi.fn(async (_scope, key: string) => events.filter((_, index) => keys[index] === key)),
      appendVisual: async (_scope: unknown, key: string, receipt: VisualReceipt) => { keys.push(key); events.push(receipt) },
    },
    tools: { list: () => [], listForModel: () => [], has: () => false },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onRequestAttempt: vi.fn(),
  }
  const llm: LLMAdapter = { model: 'vision', provider: 'fixture', complete: vi.fn(), countTokens: () => 0, stream }
  async function run(resume?: 'root' | 'bare') {
    const strategy = new ReActStrategy(llm, { maxIterations: 3, maxOutputTokens: 100,
      ...(!resume ? { displayContent: '分析截图', initialVisionImages: [image] } : {}) })
    const executionContinuation = resume === 'root' ? { kind: 'root', previousAttemptId: randomUUID(), attemptId: randomUUID() } : undefined
    for await (const _ of strategy.run(resume ? null : input, { ...ctx, executionContinuation } as unknown as AgentContext)) { /* drain */ }
  }
  return { run, ctx, keys, messages, events, stages: () => events.map(e => e.stage) }
}

describe('visual lifecycle at the model boundary', () => {
  it('records once before dispatch, once on first response, and only confirms after terminal success', async () => {
    const f = fixture(async function* () {
      expect(f.stages()).toEqual(['attempt'])
      yield { done: false, capacityRetry: 1 }
      expect(f.stages()).toEqual(['attempt'])
      yield { done: false, content: '开始' }
      expect(f.stages()).toEqual(['attempt', 'sent'])
      yield complete
      expect(f.stages()).toEqual(['attempt', 'sent'])
    })
    await f.run()
    expect(f.stages()).toEqual(['attempt', 'sent', 'confirmed'])
    expect(new Set(f.events.map(e => e.request)).size).toBe(1)
    expect(f.events[0].images[0].original).toBe(image.expectedHash.slice(7))
    expect(JSON.stringify(f.events)).not.toContain('data:image')
    expect(f.ctx.history.readVisual).not.toHaveBeenCalled()
  })

  it('separates a rejected request and its smaller successful retry', async () => {
    let calls = 0
    const f = fixture(async function* () {
      if (++calls === 1) throw rejected
      yield complete
    })
    await f.run()
    expect(f.stages()).toEqual(['attempt', 'rejected', 'attempt', 'sent', 'confirmed'])
    expect(f.events[0].images[0].variant).not.toBe(f.events[2].images[0].variant)
    expect(f.events[0].request).not.toBe(f.events[2].request)
  })

  it.each(['root', 'approval'] as const)('never resends the rejected representation on %s resume after a successful downgrade', async mode => {
    const requests: string[][] = []
    const f = fixture(async function* (messages) {
      const urls = messages.flatMap(m => {
        const content = m.modelInputContent ?? m.content
        return Array.isArray(content) ? content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []
      })
      requests.push(urls)
      if (requests.length === 1) throw rejected
      yield complete
    })
    await f.run()
    expect(f.stages()).toEqual(['attempt', 'rejected', 'attempt', 'sent', 'confirmed'])
    expect(requests[0]).toEqual([url])
    expect(requests[1]).toHaveLength(1)
    expect(requests[1][0].length).toBeLessThan(url.length)
    if (mode === 'approval') {
      const toolCall = { id: randomUUID(), name: 'read_file', args: { path: 'a.png' } }
      const messageId = randomUUID()
      f.messages.push({ id: messageId, role: 'assistant', content: '', toolCall })
      Object.assign(f.ctx, { resumeToolCalls: [{ messageId, toolCall, decision: 'rejected', output: 'rejected' }] })
    }
    await f.run(mode === 'approval' ? 'bare' : 'root')
    expect(f.ctx.history.readVisual).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(3)
    expect(requests[2].includes(url)).toBe(false)
    expect(f.events.slice(5).some(event => event.images.some(i => i.variant === f.events[0].images[0].variant))).toBe(false)
  })

  it('records adapter-level retries while forwarding physical attempt accounting', async () => {
    const f = fixture(async function* (_, options) {
      for (const requestAttemptId of ['a', 'b']) {
        await options?.onRequestAttempt?.({ type: 'start', requestAttemptId, provider: 'fixture', model: 'vision' })
        if (requestAttemptId === 'a') yield { done: false, capacityRetry: 1 }
      }
      yield complete
    })
    await f.run()
    expect(f.ctx.onRequestAttempt).toHaveBeenCalledTimes(2)
    expect(f.stages()).toEqual(['attempt', 'attempt', 'sent', 'confirmed'])
  })

  it.each(['unknown', 'empty', 'partial', 'error', 'late413'])('does not falsely confirm %s', async mode => {
    const f = fixture(async function* (): AsyncGenerator<LLMStreamChunk> {
      if (mode === 'unknown') throw new Error('unknown failure')
      if (mode === 'empty') { yield { done: true, content: '' }; return }
      yield { done: false, content: '部分' }
      if (mode === 'late413') throw rejected
      if (mode === 'error') yield { done: true, finishReason: 'error' }
    })
    await f.run()
    expect(f.stages()).toEqual(mode === 'empty' || mode === 'unknown' ? ['attempt']
      : mode === 'late413' ? ['attempt', 'sent', 'rejected'] : ['attempt', 'sent'])
  })

  it.each(['usageOnly', 'length', 'invalidArgs', 'mixedInvalidArgs', 'interrupted'] as const)('does not confirm incomplete output: %s', async mode => {
    let count = 0
    const f = fixture(async function* (): AsyncGenerator<LLMStreamChunk> {
      if (++count > 1) throw new Error('end of isolated fixture')
      if (mode === 'usageOnly') yield { done: true, promptTokens: 5, content: ' ' }
      else if (mode === 'length') yield { done: true, content: '未完成', finishReason: 'length' }
      else if (mode === 'interrupted') {
        yield { done: false, content: '开始' }
        throw new Error('provider stopped before terminal')
      } else yield { done: true, finishReason: 'tool_calls', content: mode === 'mixedInvalidArgs' ? '正在处理' : '',
        toolCalls: [{ id: randomUUID(), name: 'read_file', args: '{"path": @@@}', index: 0 }] }
    })
    await f.run()
    expect(f.stages().slice(0, 2)).toEqual(['attempt', 'sent'])
    expect(f.stages()).not.toContain('confirmed')
  })

  it('restores for an approval answer but never executes a rejected tool', async () => {
    const restore = vi.spyOn(VisualContext.prototype, 'restoreDelivery')
    const f = fixture(async function* () { yield complete })
    await f.run()
    const toolCall = { id: randomUUID(), name: 'read_file', args: { path: 'a.png' } }
    const messageId = randomUUID()
    f.messages.push({ id: messageId, role: 'assistant', content: '', toolCall })
    const execute = vi.fn()
    Object.assign(f.ctx.tools, { execute })
    Object.assign(f.ctx, { resumeToolCalls: [{ messageId, toolCall, decision: 'rejected', output: 'rejected' }] })
    await f.run('bare')
    expect(f.ctx.history.readVisual).toHaveBeenCalledTimes(1)
    expect(restore).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('restores from authorized history once on explicit continuation only', async () => {
    const restore = vi.spyOn(VisualContext.prototype, 'restoreDelivery')
    const f = fixture(async function* () { yield complete })
    await f.run()
    await f.run('bare')
    expect(f.ctx.history.readVisual).not.toHaveBeenCalled()
    await f.run('root')
    expect(f.ctx.history.readVisual).toHaveBeenCalledTimes(1)
    expect(f.ctx.history.readVisual).toHaveBeenCalledWith({ tenantId: f.ctx.tenantId, sessionId: f.ctx.sessionId }, f.keys[0])
    expect(restore).toHaveBeenCalledWith(f.ctx.userMessageId, 0, expect.objectContaining({ expectedHash: image.expectedHash }), 'high', 'presented')
    restore.mockClear()
    f.messages[0].metadata.rootRunId = randomUUID()
    await f.run('root')
    expect(restore).not.toHaveBeenCalled()
  })
})
