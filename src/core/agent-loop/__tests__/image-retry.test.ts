import { createCanvas } from '@napi-rs/canvas'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import { ImageRetry } from '../image-retry.js'
import { ReActStrategy } from '../react.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
afterEach(() => vi.unstubAllEnvs())

const url = 'data:image/png;base64,' + createCanvas(2048, 1024).toBuffer('image/png').toString('base64')
const attachment = { path: 'a.png', expectedHash: 'sha256:' + 'a'.repeat(64), precision: 'high' as const, exact: false }
const rejected = Object.assign(new Error('payload too large'), { status: 413 })
const input = [{ type: 'text', text: '查看图片' }, { type: 'image_url', image_url: { url } }]

async function run(mode: 'success' | 'failed' | 'partial' | 'legacy' | 'ambiguous' | 'tool') {
  vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', mode === 'legacy' ? 'legacy' : 'stable')
  const history: Message[] = []
  const requests: Message[][] = []
  const llm: LLMAdapter = {
    provider: 'fixture', model: 'fixture', countTokens: () => 0, complete: vi.fn(),
    async *stream(messages: Message[]): AsyncGenerator<LLMStreamChunk> {
      requests.push(messages)
      if (mode === 'ambiguous') throw new Error('payload too large')
      if (mode === 'partial') yield { done: false, content: '已输出' }
      if (requests.length === 1 || (mode !== 'success' && mode !== 'tool')) throw rejected
      if (mode === 'tool' && requests.length === 2) {
        yield { done: true, content: '', toolCalls: [{ id: 'once', name: 'read_file', args: '{"path":"a.txt"}', index: 0 }] }
        return
      }
      yield { done: true, content: '已处理', promptTokens: 12, completionTokens: 5 }
    },
  }
  const execute = vi.fn(async () => ({ success: true, output: 'file contents' }))
  const tools = mode === 'tool' ? [{ name: 'read_file', description: 'Read file', parameters: { type: 'object' }, execute }] : []
  const ctx = {
    tenantId: 't', sessionId: 's', rootRunId: 'r', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'asst',
    workspaceDir: '.', tokenBudget: 100000, modelCaps: { vision: true, contextWindow: 100000 },
    history: {
      getHistory: async () => [...history], getFullHistory: async () => [...history],
      append: async (message: Message) => { history.push(message); return message.id },
    },
    tools: { list: () => tools, listForModel: () => tools, has: (name: string) => tools.some(t => t.name === name),
      executionMode: () => 'readonly', preflight: async () => undefined, execute },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as AgentContext
  const frames = []
  const strategy = new ReActStrategy(llm, { maxIterations: 4, maxOutputTokens: 100, initialVisionImages: [attachment] })
  for await (const frame of strategy.run(input, ctx)) frames.push(frame)
  return { history, requests, execute, output: frames.join('') }
}

describe('HTTP 413 image recovery', () => {
  it('retries exactly once with smaller pixels and keeps initial input immutable', async () => {
    const { history, requests, output } = await run('success')
    expect(requests).toHaveLength(2)
    expect(output).toContain('已处理')
    expect(history[0].metadata?.initialVisionImages).toEqual([attachment])
    expect(history[0].content).toEqual(input)
    const original = requests[0][0].content as any[]
    expect(original.slice(0, 2)).toEqual(input)
    expect(original[2].text).toContain('[Turn runtime context]')
    expect((requests[1][0].content as any[]).slice(2)).toEqual(original.slice(2))
    expect(requests[1][0].metadata?.initialVisionImages[0].precision).toBe('overview')
    expect((requests[1][0].content as any[])[1].image_url.url.length).toBeLessThan(url.length * 0.9)
  })
  it('keeps the smaller attachment through the next tool step without replaying the tool', async () => {
    const { requests, execute } = await run('tool')
    expect(requests).toHaveLength(3)
    expect(execute).toHaveBeenCalledTimes(1)
    const pixels = requests.map(messages => (messages[0].content as any[])[1].image_url.url)
    expect(pixels[1].length).toBeLessThan(pixels[0].length)
    expect(pixels[2]).toBe(pixels[1])
  })
  it('persists the original rejection anchors if the smaller request also fails', async () => {
    const { history, requests, output } = await run('failed')
    expect(requests).toHaveLength(2)
    expect(output).toContain('HTTP 413')
    expect(history.find(m => m.metadata?.imagePayloadRejectedBy413)?.metadata?.rejectedMessageIds).toEqual(['user'])
  })
  it.each(['partial', 'legacy', 'ambiguous'] as const)('does not replay %s', async mode => {
    expect((await run(mode)).requests).toHaveLength(1)
  })
  it('reuses a tool variant on later steps but never replaces exact copies or unmarked originals', async () => {
    const retry = new ImageRetry()
    const tool = (meta: object): Message => ({ role: 'tool', content: JSON.stringify({ ...meta, dataUrl: url }) })
    const message = tool({ precision: 'original', exact: false })
    const protectedImages = [tool({}), tool({ precision: 'original' }), tool({ precision: 'high', exact: true })]
    const reduced = await retry.reduce([message, ...protectedImages])
    expect(reduced?.slice(1)).toEqual(protectedImages)
    expect(retry.apply(message)).toEqual(reduced?.[0])
    expect(JSON.parse(String(reduced?.[0].content))).toMatchObject({ width: 1280, precision: 'overview' })
    expect(await retry.reduce([message])).toBeUndefined()
    expect(await new ImageRetry().reduce(protectedImages)).toBeUndefined()
    expect(await new ImageRetry().reduce([message], AbortSignal.abort())).toBeUndefined()
    const tiny = createCanvas(16, 16).toBuffer('image/png').toString('base64')
    const small = { ...message, content: JSON.stringify({ precision: 'standard', dataUrl: `data:image/png;base64,${tiny}` }) }
    expect(await new ImageRetry().reduce([small])).toBeUndefined()
  })
})
