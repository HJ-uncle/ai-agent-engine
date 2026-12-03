import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIResponsesAdapter, messagesToResponses, responseToLLM } from '../openai-responses.js'
import type { Response } from 'openai/resources/responses/responses'
import type { LLMAdapterOptions, LLMStreamChunk } from '../types.js'

vi.mock('../../../security/guarded-http.js', () => ({ guardedHttp: (url: string, _ctx: unknown, _source: string, options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => globalThis.fetch(url, { method: options.method, headers: options.headers, body: options.body, signal: options.signal, redirect: 'error' }) }))

afterEach(() => vi.unstubAllGlobals())
type Frame = { type: string; [key: string]: unknown }
const usage = { input_tokens: 21, output_tokens: 7, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 3 } }
const completed = (output: unknown[] = []): Frame => ({ type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output, output_text: '完成', usage } })
function wire(frames: Frame[]): globalThis.Response {
  return new globalThis.Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
}
async function consume(frames: Frame[], options: LLMAdapterOptions = { model: 'fixture-model' }): Promise<LLMStreamChunk[]> {
  const fetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<globalThis.Response>>(async () => wire(frames))
  vi.stubGlobal('fetch', fetch)
  const adapter = new OpenAIResponsesAdapter('fixture-model', 'fixture-key', 'https://fixture.invalid/tenant/v1', false, { 'X-Fixture': 'configured' })
  const chunks: LLMStreamChunk[] = []
  for await (const chunk of adapter.stream([{ role: 'user', content: '测试' }], options)) chunks.push(chunk)
  expect(fetch.mock.calls[0][0]).toBe('https://fixture.invalid/tenant/v1/responses')
  expect(fetch.mock.calls[0][1]?.redirect).toBe('error')
  const headers = new Headers(fetch.mock.calls[0][1]?.headers)
  expect(headers.get('authorization')).toBe('Bearer fixture-key')
  expect(headers.get('x-fixture')).toBe('configured')
  return chunks
}

describe('OpenAI Responses wire fidelity', () => {
  it('preserves custom path prefixes and streams visible text and usage', async () => {
    const chunks = await consume([{ type: 'response.output_text.delta', delta: '第一段' }, { type: 'response.output_text.delta', delta: '第二段' }, completed()])
    expect(chunks.map(chunk => chunk.content ?? '').join('')).toBe('第一段第二段')
    expect(chunks.at(-1)).toMatchObject({ done: true, finishReason: 'stop', model: 'fixture-model', promptTokens: 21, completionTokens: 7, cacheHitTokens: 5, cacheMissTokens: 16, reasoningTokens: 3 })
  })

  it('uses call_id, output_index and function_call_output for a tool round trip', async () => {
    const chunks = await consume([
      { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'item-not-call', call_id: 'call-exact', name: 'read_file' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '"README.md"}' },
      { ...completed(), response: { model: 'fixture-model', status: 'completed', output: [], output_text: '', usage } },
    ], { model: 'fixture-model', tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' }, execute: async () => ({ success: true, output: 'not executed' }) }] })
    expect(chunks.flatMap(chunk => chunk.toolCalls ?? [])).toEqual([
      { id: 'call-exact', name: 'read_file', args: '', index: 2 },
      { args: '{"path":', index: 2 }, { args: '"README.md"}', index: 2 },
    ])
    const fetch = vi.mocked(globalThis.fetch)
    const request = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as { input: unknown }
    expect(request.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: '测试' }] }])
    const history = messagesToResponses([
      { role: 'user', content: '读取文件' },
      { role: 'assistant', content: '', toolCall: { id: 'call-exact', name: 'read_file', args: { path: 'README.md' } } },
      { role: 'tool', toolCallId: 'call-exact', content: 'fixture result' },
    ] as never)
    expect(history).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: '读取文件' }] },
      { type: 'function_call', call_id: 'call-exact', name: 'read_file', arguments: '{"path":"README.md"}' },
      { type: 'function_call_output', call_id: 'call-exact', output: 'fixture result' },
    ])
  })

  it('rejects an unfinished stream instead of completing an emitted tool', async () => {
    await expect(consume([{ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'unfinished', name: 'write_file' } }, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":"' }])).rejects.toMatchObject({ code: 'INCOMPLETE_STREAM' })
  })

  it('rejects incomplete tool arguments before the agent can execute them', async () => {
    await expect(consume([{ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'truncated', name: 'write_file' } }, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":"' }, { type: 'response.incomplete', response: { model: 'fixture-model', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], output_text: '', usage } }])).rejects.toMatchObject({ code: 'INCOMPLETE_STREAM' })
  })

  it('aborts before returning a provider completion', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => undefined, { once: true })
      return wire([completed()])
    }))
    const controller = new AbortController()
    const adapter = new OpenAIResponsesAdapter('fixture-model', 'fixture-key', 'https://fixture.invalid/v1')
    const iterator = adapter.stream([{ role: 'user', content: '取消' }], { model: 'fixture-model', signal: controller.signal })[Symbol.asyncIterator]()
    controller.abort()
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(await iterator.next()).toMatchObject({ done: true, value: undefined })
  })

  it('rejects malformed complete tool arguments', () => {
    expect(() => responseToLLM({ status: 'completed', model: 'fixture-model', output: [{ type: 'function_call', call_id: 'bad', name: 'write_file', arguments: '[]' }], output_text: '' } as Response)).toThrow('JSON object')
  })
})
