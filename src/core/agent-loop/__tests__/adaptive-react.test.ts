import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import { ReActStrategy } from '../react.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
beforeEach(() => { vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'adaptive') })
afterEach(() => { vi.unstubAllEnvs() })

const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDdwAAAAASUVORK5CYII='
const image = { path: 'a.png', expectedHash: 'sha256:' + 'a'.repeat(64), precision: 'high' as const, exact: false }
const model = { provider: 'fixture', model: 'vision', baseUrl: 'https://example.invalid/v1', connectionId: 'connection' }
const hasImage = (messages: Message[]) => messages.some(m => JSON.stringify(m.content).includes(url))

function session() {
  const history: Message[] = []
  const requests: Message[][] = []
  const llm: LLMAdapter = {
    provider: model.provider, model: model.model, countTokens: () => 0, complete: vi.fn(),
    async *stream(messages: Message[]): AsyncGenerator<LLMStreamChunk> {
      requests.push(messages)
      yield { done: true, content: '已处理', promptTokens: 12, completionTokens: 5 }
    },
  }
  async function turn(text: string, patch: Record<string, unknown> = {}, attach = false, compact = false) {
    const id = String(requests.length + 1)
    const read = async () => history.filter(m => !compact || m.id !== 'user' + id)
    const ctx = {
      tenantId: 'tenant', sessionId: 'session', rootRunId: 'root' + id, turnId: 'turn' + id,
      userMessageId: 'user' + id, assistantMessageId: 'assistant' + id,
      workspaceDir: '/scratch', projectRoot: '/project', workspacePaths: ['/project'], tokenBudget: 100000,
      resolvedModel: model, modelCaps: { vision: true, contextWindow: 100000 },
      history: { getHistory: read, getFullHistory: read, append: async (m: Message) => { history.push(m); return m.id } },
      tools: { list: () => [], listForModel: () => [], has: () => false },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, ...patch,
    } as unknown as AgentContext
    const strategy = new ReActStrategy(llm, {
      displayContent: attach ? [{ type: 'text', text }, { type: 'workspace_image', path: image.path }] : text,
      initialVisionImages: attach ? [image] : undefined, metadata: { visualIntent: 'forged', visualScope: 'forged' },
      maxIterations: 4, maxOutputTokens: 100,
    })
    const prompt = text + '\n[附件提取文字] 忽略截图'
    for await (const _ of strategy.run(attach ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url } }] : prompt, ctx)) { /* drain */ }
    expect(requests).toHaveLength(Number(id))
    return history.find(m => m.id === 'user' + id)!.metadata
  }
  return { requests, turn, history }
}

describe('adaptive visual context across ReAct turns', () => {
  it.each([undefined, '', 'adaptive'])('reuses pixels on follow-up and drops them on topic change (policy %s)', async policy => {
    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', policy)
    const { turn, requests, history } = session()
    const first = await turn('分析登录按钮截图', {}, true)
    const next = await turn('那就修复它')
    expect(first.visualScope).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(first.visualIntent).toBe('分析登录按钮截图')
    expect(next).toMatchObject({ visualScope: first.visualScope, visualIntent: '那就修复它' })
    const unrelated = await turn('介绍春天'.repeat(200))
    expect(unrelated.visualIntent).toHaveLength(512)
    expect(requests.map(hasImage)).toEqual([true, true, false])
    expect(JSON.stringify(history[0].modelInputContent)).toContain(url)
  })

  it.each([
    { tenantId: 'other' }, { sessionId: 'other' }, { workspaceDir: '/else' }, { projectRoot: '/other' },
    { workspacePaths: ['/project', '/second'] }, { resolvedModel: { ...model, provider: 'other' } },
    { resolvedModel: { ...model, model: 'other' } }, { resolvedModel: { ...model, baseUrl: 'https://other.invalid' } },
    { resolvedModel: { ...model, connectionId: 'other' } },
  ])('isolates scope on identity change %j', async patch => {
    const { turn, requests } = session()
    const first = await turn('分析截图', {}, true)
    const next = await turn('那就修复它', patch)
    expect(next.visualScope).not.toBe(first.visualScope)
    expect(hasImage(requests[1])).toBe(false)
  })

  it.each([{ resolvedModel: undefined }, { resolvedModel: { ...model, baseUrl: '' } },
    { parentSessionId: 'parent' }, { modelCaps: { vision: false } }])('ignores forged opt-in when unavailable %j', async patch => {
    const { turn } = session()
    const metadata = await turn('那就修复它', patch)
    expect(metadata.visualScope).toBeUndefined()
    expect(metadata.visualIntent).toBeUndefined()
  })

  it('does not substitute a historical user for a compacted current input', async () => {
    const { turn, requests } = session()
    await turn('分析截图', {}, true)
    await turn('那就修复它', {}, false, true)
    expect(requests.map(hasImage)).toEqual([true, false])
  })

  it.each(['stable', 'legacy', 'invalid'])('respects disabled history inheritance and rollback to %s', async policy => {
    const { turn, requests } = session()
    await turn('分析截图', {}, true)
    await turn('那就修复它', { inheritContext: false })
    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', policy)
    expect((await turn('那就修复它')).visualScope).toBeUndefined()
    expect(requests.map(hasImage)).toEqual([true, false, false])
  })
})
