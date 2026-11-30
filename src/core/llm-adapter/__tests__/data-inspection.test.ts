/** Network fixtures exercise the installed SDKs; no prompts or API keys leave this process. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnthropicAdapter } from '../anthropic.js'
import { DeepSeekAdapter } from '../deepseek.js'
import { FallbackAdapter, RetryingAdapter } from '../retry.js'
import type { LLMStreamChunk } from '../types.js'

const id = 'abc00123-0000-4000-8000-000000000001'
const payload = { request_id: id, code: 'DataInspectionFailed', message: 'Output data may contain inappropriate content. secret-example temperature unsupported' }
const sse = `event:error\ndata:${JSON.stringify(payload)}\n\n`
const expected = { code: 'DATA_INSPECTION_FAILED', direction: 'output', providerRequestId: id, retryable: false }
const messages = [{ role: 'user' as const, content: 'fixture' }]
afterEach(() => vi.unstubAllGlobals())
for (const [name, adapter] of [ ['deepseek', new DeepSeekAdapter('fixture', 'test')], ['anthropic', new AnthropicAdapter('fixture', 'test')] ] as const) {
  describe(name, () => {
    for (const [format, body] of [['json', JSON.stringify(payload)], ['sse', sse]]) it(`recognizes inspection in HTTP 400 ${format} for completion and stream`, async () => {
      const transport = vi.fn(async () => new Response(body, { status: 400, headers: { 'content-type': format === 'json' ? 'application/json' : 'text/event-stream' } }))
      vi.stubGlobal('fetch', transport)
      const client = new FallbackAdapter({ primary: new RetryingAdapter(adapter), fallbacks: [adapter] })
      await expect(client.complete(messages)).rejects.toMatchObject(expected)
      await expect((async () => { for await (const _ of client.stream(messages)) { /* drain */ } })()).rejects.toMatchObject(expected)
      expect(transport).toHaveBeenCalledTimes(2)
    })
  })
}
it('delivers earlier OpenAI deltas once and does not convert error + DONE into success or replay', async () => {
  const prefix = 'data: '+JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })+'\n\n'
  const transport = vi.fn(async () => new Response(prefix+sse+'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}}))
  vi.stubGlobal('fetch', transport)
  const client = new RetryingAdapter(new DeepSeekAdapter('fixture', 'test')), chunks: LLMStreamChunk[] = []
  const failure = await (async () => { try { for await (const part of client.stream(messages)) chunks.push(part) } catch (error) { return error } })()
  expect(failure).toMatchObject(expected); expect(String(failure)).not.toContain('secret-example')
  expect(chunks.map(chunk => chunk.content ?? '').join('')).toBe('partial'); expect(chunks.some(chunk => chunk.done)).toBe(false)
  expect(transport).toHaveBeenCalledTimes(1)
})
