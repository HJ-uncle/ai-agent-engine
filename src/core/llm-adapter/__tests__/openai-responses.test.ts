import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIResponsesAdapter, clearRejectedResponsesParamsForTests, messagesToResponses, responseToLLM } from '../openai-responses.js'
import { resolveCapabilities } from '../../model-capabilities/index.js'
import { FallbackAdapter, RetryingAdapter, isRetryable } from '../retry.js'
import type { Response } from 'openai/resources/responses/responses'
import type { LLMAdapterOptions, LLMStreamChunk } from '../types.js'

const guardedOptions: Array<Record<string, unknown>> = []
vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (url: string, _ctx: unknown, _source: string, options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; timeoutMs?: number; overridePolicyTimeout?: boolean; followRedirects?: boolean; stream?: boolean }) => {
    guardedOptions.push(options)
    return globalThis.fetch(url, { method: options.method, headers: options.headers, body: options.body, signal: options.signal, redirect: 'error' })
  }
}))

afterEach(() => { clearRejectedResponsesParamsForTests(); guardedOptions.length = 0; vi.unstubAllGlobals() })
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
    expect(guardedOptions[0]).toMatchObject({ timeoutMs: 0, overridePolicyTimeout: true, followRedirects: false, stream: true })
  })

  it.each([
    ['output_text.done', [{ type: 'response.output_text.done', text: 'hello from text.done' }, { type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output: [], output_text: '', usage } }], 'hello from text.done'],
    ['content_part.done', [{ type: 'response.content_part.done', part: { type: 'output_text', text: 'hello from part.done' } }, { type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output: [], output_text: '', usage } }], 'hello from part.done'],
    ['output_item.done', [{ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello from item.done' }] } }, { type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output: [], output_text: '', usage } }], 'hello from item.done'],
    ['completed output_text', [{ type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output: [], output_text: 'hello from completed', usage } }], 'hello from completed'],
    ['completed output message', [{ type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello from output message' }] }], usage } }], 'hello from output message'],
  ] as const)('recovers visible text from %s when a proxy omits text deltas', async (_label, frames, expectedText) => {
    const chunks = await consume([...frames])
    expect(chunks.map(chunk => chunk.content ?? '').join('')).toBe(expectedText)
    expect(chunks.at(-1)).toMatchObject({ done: true, finishReason: 'stop' })
  })

  it('does not duplicate text when deltas and terminal frames both carry content', async () => {
    const chunks = await consume([
      { type: 'response.output_text.delta', delta: 'hel' },
      { type: 'response.output_text.delta', delta: 'lo' },
      { type: 'response.output_text.done', text: 'hello' },
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] } },
      { type: 'response.completed', response: { model: 'fixture-model', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }], output_text: 'hello', usage } },
    ])
    expect(chunks.map(chunk => chunk.content ?? '').join('')).toBe('hello')
  })

  it('extracts message text when non-streaming response omits top-level output_text', () => {
    const result = responseToLLM({
      status: 'completed',
      model: 'fixture-model',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello fallback', annotations: [] }] }],
      output_text: '',
    } as unknown as Response)
    expect(result.content).toBe('hello fallback')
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

  it('omits max_output_tokens for unbounded turns while retaining context-window admission', async () => {
    const sentBodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return wire([{ type: 'response.output_text.delta', delta: 'ok' }, completed()])
    }))
    const adapter = new OpenAIResponsesAdapter('claude-fable-5-2-hc-yd', 'fixture-key', 'https://fixture.invalid/v1')
    const chunks: LLMStreamChunk[] = []
    for await (const chunk of adapter.stream([{ role: 'user', content: 'hi' }], {
      model: 'claude-fable-5-2-hc-yd',
      unboundedOutput: true,
      contextWindow: 268_000,
      maxTokens: 248_907,
    })) chunks.push(chunk)
    expect(chunks.map(c => c.content ?? '').join('')).toBe('ok')
    expect(sentBodies[0]).not.toHaveProperty('max_output_tokens')

    // Bounded calls keep max_output_tokens capped by remaining contextWindow.
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'hi' }], {
      model: 'claude-fable-5-2-hc-yd',
      unboundedOutput: false,
      contextWindow: 1000,
      requestInputTokenEstimate: 900,
      maxTokens: 500,
    })) { /* drain */ }
    expect(sentBodies[1]).toMatchObject({ max_output_tokens: 100 })

    // Context-window admission still rejects overflowing input even when unbounded.
    await expect(async () => {
      for await (const _chunk of adapter.stream([{ role: 'user', content: 'hi' }], {
        model: 'claude-fable-5-2-hc-yd',
        unboundedOutput: true,
        contextWindow: 100,
        requestInputTokenEstimate: 100,
      })) { /* unreachable */ }
    }).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
  })

  it('surfaces sanitized response.failed error details instead of a generic message', async () => {
    const chunks = consume([{
      type: 'response.failed',
      response: {
        status: 'failed',
        error: {
          code: 'invalid_request_error',
          message: 'Upstream rejected Bearer secret-token-1234567890 (configured value fixture-key) for model claude-fable-5-2',
        },
      },
    }])
    await expect(chunks).rejects.toThrow('Responses gateway failed (invalid_request_error): Upstream rejected Bearer [redacted] (configured value [redacted]) for model claude-fable-5-2')
  })

  it.each(['complete', 'stream'] as const)('redacts a gateway Key from HTTP error details and SDK logs (%s)', async mode => {
    const key = 'plain-synthetic-gateway-credential'
    let authenticated = false
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      authenticated = new Headers(init?.headers).get('authorization') === `Bearer ${key}`
      return new globalThis.Response(`Fixture rejected ${key}`, { status: 401, headers: { 'x-request-id': key } })
    }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubEnv('DEBUG', 'true')
    try {
      const adapter = new OpenAIResponsesAdapter('fixture-model', key, 'https://fixture.invalid/v1')
      const messages = [{ role: 'user' as const, content: 'hello' }]
      const request = mode === 'complete' ? adapter.complete(messages) : adapter.stream(messages)[Symbol.asyncIterator]().next()
      await expect(request).rejects.toMatchObject({ status: 401, message: expect.stringContaining('Fixture rejected [redacted]') })
      expect(authenticated).toBe(true)
      expect(log.mock.calls.some(([message]) => String(message).startsWith('OpenAI:DEBUG:response (error'))).toBe(true)
      expect(JSON.stringify(log.mock.calls).includes(key)).toBe(false)
    } finally {
      log.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('rejects an HTTP 200 failure before returning tools and never logs the raw response', async () => {
    const key = 'synthetic-completion-credential'
    vi.stubGlobal('fetch', vi.fn(async () => new globalThis.Response(JSON.stringify({
      status: 'failed',
      error: { code: 'invalid_request_error', message: `Fixture rejected ${key}` },
      output: [{ type: 'function_call', call_id: 'failed-call', name: 'read_file', arguments: JSON.stringify({ path: key }) }],
    }), { headers: { 'content-type': 'application/json', 'x-request-id': key } })))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubEnv('DEBUG', 'true')
    try {
      const adapter = new OpenAIResponsesAdapter('fixture-model', key, 'https://fixture.invalid/v1')
      await expect(adapter.complete([{ role: 'user', content: 'hello' }])).rejects.toThrow('Fixture rejected [redacted]')
      expect(log.mock.calls.some(([message]) => message === 'OpenAI:DEBUG:request')).toBe(true)
      expect(log.mock.calls.some(([message]) => message === 'OpenAI:DEBUG:response')).toBe(false)
      expect(JSON.stringify(log.mock.calls).includes(key)).toBe(false)
    } finally {
      log.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('delivers a split delta and rejects a malformed SSE event without logging raw frames', async () => {
    const key = 'synthetic-stream-credential'
    const frames = [
      'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta",',
      `"delta":"partial"}\r\n\r\nevent: error\r\ndata: {"message":"${key}",\r\n\r\n`,
    ]
    const fetch = vi.fn(async () => new globalThis.Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame))
        controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', fetch)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const adapter = new OpenAIResponsesAdapter('fixture-model', key, 'https://fixture.invalid/v1')
      const stream = adapter.stream([{ role: 'user', content: 'hello' }])[Symbol.asyncIterator]()
      await expect(stream.next()).resolves.toMatchObject({ value: { content: 'partial', done: false } })
      await expect(stream.next()).rejects.toMatchObject({ name: 'SyntaxError', message: 'Responses gateway sent an invalid JSON event.' })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(log.mock.calls).includes(key)).toBe(false)
    } finally {
      log.mockRestore()
    }
  })

  it('retries once with clamped max_output_tokens when response.failed reports an upstream output ceiling', async () => {
    const sentBodies: Record<string, unknown>[] = []
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      call++
      if (call === 1) {
        return wire([{
          type: 'response.failed',
          response: {
            status: 'failed',
            error: {
              code: 'invalid_request_error',
              message: JSON.stringify({
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: 'max_tokens: 248907 > 128000, which is the maximum allowed number of output tokens for claude-fable-5-2',
                },
              }),
            },
          },
        }])
      }
      return wire([{ type: 'response.output_text.delta', delta: 'recovered' }, completed()])
    }))
    const adapter = new OpenAIResponsesAdapter('claude-fable-5-2-hc-yd', 'fixture-key', 'https://fixture.invalid/v1')
    const chunks: LLMStreamChunk[] = []
    for await (const chunk of adapter.stream([{ role: 'user', content: 'hello' }], {
      model: 'claude-fable-5-2-hc-yd',
      maxTokens: 248_907,
      contextWindow: 268_000,
    })) chunks.push(chunk)
    expect(call).toBe(2)
    expect(sentBodies[0].max_output_tokens).toBe(248_907)
    expect(sentBodies[1].max_output_tokens).toBe(128_000)
    expect(chunks.map(c => c.content ?? '').join('')).toBe('recovered')
  })

  it('does not retry response.failed after a stream chunk has already been emitted', async () => {
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      call++
      return wire([
        { type: 'response.output_text.delta', delta: 'partial' },
        {
          type: 'response.failed',
          response: {
            status: 'failed',
            error: {
              code: 'invalid_request_error',
              message: 'max_tokens: 248907 > 128000, which is the maximum allowed number of output tokens',
            },
          },
        },
      ])
    }))
    const adapter = new OpenAIResponsesAdapter('claude-fable-5-2-hc-yd', 'fixture-key', 'https://fixture.invalid/v1')
    const seen: string[] = []
    await expect(async () => {
      for await (const chunk of adapter.stream([{ role: 'user', content: 'hello' }], {
        model: 'claude-fable-5-2-hc-yd',
        maxTokens: 248_907,
      })) {
        if (chunk.content) seen.push(chunk.content)
      }
    }).rejects.toThrow(/128000/)
    expect(call).toBe(1)
    expect(seen).toEqual(['partial'])
  })

  it('retries complete() once with clamped max_output_tokens on HTTP 400 ceiling rejection', async () => {
    const sentBodies: Record<string, unknown>[] = []
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      call++
      if (call === 1) {
        return new globalThis.Response(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'max_output_tokens: 200000 > 64000, which is the maximum allowed number of output tokens',
          },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new globalThis.Response(JSON.stringify({
        id: 'resp_1',
        model: 'claude-fable-5-2-hc-yd',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'complete ok', annotations: [] }] }],
        output_text: 'complete ok',
        usage,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const adapter = new OpenAIResponsesAdapter('claude-fable-5-2-hc-yd', 'fixture-key', 'https://fixture.invalid/v1')
    const result = await adapter.complete([{ role: 'user', content: 'hello' }], {
      model: 'claude-fable-5-2-hc-yd',
      maxTokens: 200_000,
    })
    expect(call).toBe(2)
    expect(sentBodies[0].max_output_tokens).toBe(200_000)
    expect(sentBodies[1].max_output_tokens).toBe(64_000)
    expect(result.content).toBe('complete ok')
  })

  it('forwards temperature for non-reasoning models, omits it for gpt-5, and merges safe extraParams only', async () => {
    const sentBodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
      sentBodies.push(parsed)
      return new globalThis.Response(JSON.stringify({
        id: 'resp_2',
        model: parsed.model,
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
        output_text: 'ok',
        usage,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const nonReasoning = new OpenAIResponsesAdapter('claude-fable-5-2', 'fixture-key', 'https://fixture.invalid/v1')
    await nonReasoning.complete([{ role: 'user', content: 'hi' }], {
      model: 'claude-fable-5-2',
      temperature: 0.4,
      extraParams: { top_p: 0.92, model: 'must-not-override', api_key: 'must-not-leak' },
    })
    expect(sentBodies[0]).toMatchObject({ model: 'claude-fable-5-2', temperature: 0.4, top_p: 0.92 })
    expect(sentBodies[0]).not.toHaveProperty('api_key')

    const gpt5 = new OpenAIResponsesAdapter('gpt-5.4', 'fixture-key', 'https://fixture.invalid/v1')
    await gpt5.complete([{ role: 'user', content: 'hi' }], {
      model: 'gpt-5.4',
      temperature: 0.4,
      extraParams: { service_tier: 'flex' },
    })
    expect(sentBodies[1]).toMatchObject({ model: 'gpt-5.4', service_tier: 'flex' })
    expect(sentBodies[1]).not.toHaveProperty('temperature')
  })

  it('marks upstream_stream_error / error decoding response body as retryable and retries only before delivering output', async () => {
    const streamErrorFrame: Frame = {
      type: 'error',
      error: {
        code: 'upstream_stream_error',
        message: 'upstream stream error: error decoding response body',
      },
    }

    // 1. Raw error carries retryable: true and is recognized by isRetryable
    let caught: unknown
    try {
      await consume([streamErrorFrame])
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({
      providerErrorCode: 'upstream_stream_error',
      retryable: true,
    })
    expect(isRetryable(caught)).toBe(true)

    // 2. RetryingAdapter retries when failure occurs before any chunk is emitted
    const retryBeforeOutputFetch = vi.fn()
      .mockResolvedValueOnce(wire([streamErrorFrame]))
      .mockResolvedValueOnce(wire([{ type: 'response.output_text.delta', delta: '重试成功' }, completed()]))
    vi.stubGlobal('fetch', retryBeforeOutputFetch)
    const retrying = new RetryingAdapter(
      new OpenAIResponsesAdapter('fixture-model', 'fixture-key', 'https://fixture.invalid/tenant/v1'),
      { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1, connectionBaseDelayMs: 1, connectionMaxDelayMs: 1 },
    )
    const recovered: LLMStreamChunk[] = []
    for await (const chunk of retrying.stream([{ role: 'user', content: '测试' }], { model: 'fixture-model' })) {
      recovered.push(chunk)
    }
    expect(retryBeforeOutputFetch).toHaveBeenCalledTimes(2)
    expect(recovered.map(chunk => chunk.content ?? '').join('')).toBe('重试成功')

    // 3. RetryingAdapter does NOT retry after partial text has already been emitted
    const retryAfterOutputFetch = vi.fn()
      .mockResolvedValueOnce(wire([{ type: 'response.output_text.delta', delta: '已输出部分' }, streamErrorFrame]))
    vi.stubGlobal('fetch', retryAfterOutputFetch)
    const partialChunks: LLMStreamChunk[] = []
    await expect(async () => {
      for await (const chunk of retrying.stream([{ role: 'user', content: '测试' }], { model: 'fixture-model' })) {
        partialChunks.push(chunk)
      }
    }).rejects.toThrow('upstream stream error: error decoding response body')
    expect(retryAfterOutputFetch).toHaveBeenCalledTimes(1)
    expect(partialChunks.map(chunk => chunk.content ?? '').join('')).toBe('已输出部分')

    // 4. FallbackAdapter switches before output, and does NOT switch after output
    const fallbackBeforeOutputFetch = vi.fn()
      .mockResolvedValueOnce(wire([streamErrorFrame]))
      .mockResolvedValueOnce(wire([{ type: 'response.output_text.delta', delta: '备用模型回复' }, completed()]))
    vi.stubGlobal('fetch', fallbackBeforeOutputFetch)
    const fallback = new FallbackAdapter({
      primary: new OpenAIResponsesAdapter('primary-model', 'fixture-key', 'https://fixture.invalid/tenant/v1'),
      fallbacks: [new OpenAIResponsesAdapter('fallback-model', 'fixture-key', 'https://fixture.invalid/tenant/v1')],
    })
    const fallbackChunks: LLMStreamChunk[] = []
    for await (const chunk of fallback.stream([{ role: 'user', content: '测试' }], { model: 'primary-model' })) {
      fallbackChunks.push(chunk)
    }
    expect(fallbackBeforeOutputFetch).toHaveBeenCalledTimes(2)
    expect(fallbackChunks.map(chunk => chunk.content ?? '').join('')).toBe('备用模型回复')

    const fallbackAfterOutputFetch = vi.fn()
      .mockResolvedValueOnce(wire([{ type: 'response.output_text.delta', delta: '主模型已输出' }, streamErrorFrame]))
    vi.stubGlobal('fetch', fallbackAfterOutputFetch)
    const deliveredBeforeFail: LLMStreamChunk[] = []
    await expect(async () => {
      for await (const chunk of fallback.stream([{ role: 'user', content: '测试' }], { model: 'primary-model' })) {
        deliveredBeforeFail.push(chunk)
      }
    }).rejects.toThrow('upstream stream error: error decoding response body')
    expect(fallbackAfterOutputFetch).toHaveBeenCalledTimes(1)
    expect(deliveredBeforeFail.map(chunk => chunk.content ?? '').join('')).toBe('主模型已输出')
  })

  it('marks upstream_error as retryable and retries only before delivering output', async () => {
    const upstreamErrorFrame: Frame = {
      type: 'error',
      error: {
        code: 'upstream_error',
        message: 'Upstream request failed',
      },
    }

    let caught: unknown
    try {
      await consume([upstreamErrorFrame])
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({
      providerErrorCode: 'upstream_error',
      retryable: true,
      message: 'Responses gateway failed (upstream_error): Upstream request failed',
    })
    expect(isRetryable(caught)).toBe(true)

    const retryBeforeOutputFetch = vi.fn()
      .mockResolvedValueOnce(wire([upstreamErrorFrame]))
      .mockResolvedValueOnce(wire([{ type: 'response.output_text.delta', delta: '上游恢复' }, completed()]))
    vi.stubGlobal('fetch', retryBeforeOutputFetch)
    const retrying = new RetryingAdapter(
      new OpenAIResponsesAdapter('fixture-model', 'fixture-key', 'https://fixture.invalid/tenant/v1'),
      { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 },
    )
    const recovered: LLMStreamChunk[] = []
    for await (const chunk of retrying.stream([{ role: 'user', content: '测试' }], { model: 'fixture-model' })) {
      recovered.push(chunk)
    }
    expect(retryBeforeOutputFetch).toHaveBeenCalledTimes(2)
    expect(recovered.map(chunk => chunk.content ?? '').join('')).toBe('上游恢复')

    const retryAfterOutputFetch = vi.fn()
      .mockResolvedValueOnce(wire([{ type: 'response.output_text.delta', delta: '已输出片段' }, upstreamErrorFrame]))
    vi.stubGlobal('fetch', retryAfterOutputFetch)
    const partialChunks: LLMStreamChunk[] = []
    await expect(async () => {
      for await (const chunk of retrying.stream([{ role: 'user', content: '测试' }], { model: 'fixture-model' })) {
        partialChunks.push(chunk)
      }
    }).rejects.toThrow('Responses gateway failed (upstream_error): Upstream request failed')
    expect(retryAfterOutputFetch).toHaveBeenCalledTimes(1)
    expect(partialChunks.map(chunk => chunk.content ?? '').join('')).toBe('已输出片段')
  })

  it('captures and replays plaintext reasoning_text items without encrypted_content', async () => {
    const firstTurnFrames = [
      { type: 'response.reasoning_text.delta', delta: '先检查目标目录。' },
      {
        type: 'response.output_item.done',
        item: {
          type: 'reasoning',
          id: 'rs_deepseek_1',
          summary: [],
          content: [{ type: 'reasoning_text', text: '先检查目标目录。' }],
        },
      },
      {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'call_ds_1',
          name: 'list_files',
          arguments: '{"path":"extensions"}',
        },
      },
      completed([
        {
          type: 'reasoning',
          id: 'rs_deepseek_1',
          summary: [],
          content: [{ type: 'reasoning_text', text: '先检查目标目录。' }],
        },
        {
          type: 'function_call',
          call_id: 'call_ds_1',
          name: 'list_files',
          arguments: '{"path":"extensions"}',
        },
      ]),
    ]

    let capturedSecondBody: Record<string, unknown> | undefined
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(wire(firstTurnFrames))
      .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        capturedSecondBody = JSON.parse(String(init?.body ?? '{}'))
        return wire([{ type: 'response.output_text.delta', delta: '分析完成' }, completed()])
      })
    vi.stubGlobal('fetch', fetchMock)

    const adapter = new OpenAIResponsesAdapter('deepseek-flash', 'fixture-key', 'https://fixture.invalid/tenant/v1')
    const firstChunks: LLMStreamChunk[] = []
    for await (const chunk of adapter.stream([{ role: 'user', content: '调研项目' }], { model: 'deepseek-flash' })) {
      firstChunks.push(chunk)
    }

    expect(firstChunks.map(c => c.reasoningContent ?? '').join('')).toBe('先检查目标目录。')
    const doneChunk = firstChunks.find(c => c.done)
    expect(doneChunk?.providerReasoning).toEqual({
      protocol: 'openai-responses',
      route: 'https://fixture.invalid/tenant/v1|deepseek-flash',
      items: [
        {
          type: 'reasoning',
          id: 'rs_deepseek_1',
          summary: [],
          content: [{ type: 'reasoning_text', text: '先检查目标目录。' }],
        },
      ],
    })

    const secondChunks: LLMStreamChunk[] = []
    for await (const chunk of adapter.stream([
      { role: 'user', content: '调研项目' },
      {
        role: 'assistant',
        content: '',
        providerReasoning: doneChunk?.providerReasoning,
        toolCall: { id: 'call_ds_1', name: 'list_files', args: { path: 'extensions' } },
      },
      { role: 'tool', toolCallId: 'call_ds_1', content: '["wuzu.antigravity"]' },
    ], { model: 'deepseek-flash' })) {
      secondChunks.push(chunk)
    }

    expect(secondChunks.map(c => c.content ?? '').join('')).toBe('分析完成')
    const inputItems = Array.isArray(capturedSecondBody?.input) ? capturedSecondBody.input as Array<Record<string, unknown>> : []
    expect(inputItems).toContainEqual({
      type: 'reasoning',
      id: 'rs_deepseek_1',
      summary: [],
      content: [{ type: 'reasoning_text', text: '先检查目标目录。' }],
    })
  })

  it('surfaces gateway JSON detail error messages instead of collapsing to 400 (no body)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ detail: "The 'reasoning_text' in the thinking mode must be passed back to the API." }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )))

    const adapter = new OpenAIResponsesAdapter('deepseek-flash', 'fixture-key', 'https://fixture.invalid/tenant/v1')
    await expect(async () => {
      for await (const _chunk of adapter.stream([{ role: 'user', content: 'hi' }], { model: 'deepseek-flash' })) {
        // consume
      }
    }).rejects.toThrow("The 'reasoning_text' in the thinking mode must be passed back to the API.")
  })

  it('requests reasoning summary and encrypted content when effort is set, and degrades each independently on 400', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (bodies.length === 1) {
        return new Response(JSON.stringify({
          error: { message: 'Your organization must be verified to generate reasoning summaries.', param: 'reasoning.summary' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      if (bodies.length === 2) {
        return new Response(JSON.stringify({
          error: { message: "Unsupported parameter: 'include'", param: 'include' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return wire([completed()])
    }))

    const adapter = new OpenAIResponsesAdapter('gpt-5-codex', 'fixture-key', 'https://fixture.invalid/reasoning/v1')
    for await (const _chunk of adapter.stream([{ role: 'user', content: '检查代码' }], { model: 'gpt-5-codex', reasoningEffort: 'high' })) {
      // consume
    }
    expect(bodies).toHaveLength(3)
    expect(bodies[0].reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(bodies[0].include).toEqual(['reasoning.encrypted_content'])
    expect(bodies[1].reasoning).toEqual({ effort: 'high' })
    expect(bodies[1].include).toEqual(['reasoning.encrypted_content'])
    expect(bodies[2].reasoning).toEqual({ effort: 'high' })
    expect(bodies[2].include).toBeUndefined()

    // Cached degradation avoids redundant retries on subsequent turns for the same route.
    for await (const _chunk of adapter.stream([{ role: 'user', content: '继续' }], { model: 'gpt-5-codex', reasoningEffort: 'low' })) {
      // consume
    }
    expect(bodies).toHaveLength(4)
    expect(bodies[3].reasoning).toEqual({ effort: 'low' })
    expect(bodies[3].include).toBeUndefined()
  })

  it('sends reasoning.effort=none when thinkingEnabled=false and falls back without disabling future effort tiers', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (bodies.length === 1) {
        return new Response(JSON.stringify({
          error: { message: "Unsupported value: 'none' is not supported with this model. Supported values are: 'low', 'medium', and 'high'.", param: 'reasoning.effort' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return wire([completed()])
    }))

    const adapter = new OpenAIResponsesAdapter('o3', 'fixture-key', 'https://fixture.invalid/off/v1')
    for await (const _chunk of adapter.stream([{ role: 'user', content: '关闭思考' }], { model: 'o3', thinkingEnabled: false })) {
      // consume
    }
    expect(bodies).toHaveLength(2)
    expect(bodies[0].reasoning).toEqual({ effort: 'none' })
    expect(bodies[0].include).toBeUndefined()
    expect(bodies[1].reasoning).toBeUndefined()

    // Re-enabling thinking still sends reasoning.effort + summary + include.
    for await (const _chunk of adapter.stream([{ role: 'user', content: '开启思考' }], { model: 'o3', reasoningEffort: 'medium' })) {
      // consume
    }
    expect(bodies).toHaveLength(3)
    expect(bodies[2].reasoning).toEqual({ effort: 'medium', summary: 'auto' })
    expect(bodies[2].include).toEqual(['reasoning.encrypted_content'])
  })

  it('enables built-in thinking capability for gpt-5, gpt-6 and codex models', () => {
    for (const model of ['gpt-5', 'gpt-5-codex', 'gpt-5.5', 'gpt-6.2-sol', 'codex-mini-latest', 'openai/gpt-5.2-codex']) {
      expect(resolveCapabilities({ model, apiFormat: 'openai-responses' }).thinking).toBe(true)
    }
    expect(resolveCapabilities({ model: 'gpt-4o', apiFormat: 'openai-responses' }).thinking).toBeUndefined()
  })

  it('does not blacklist reasoning for a route when an extended/custom effort value is rejected', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const effort = (body.reasoning as { effort?: string } | undefined)?.effort
      if (effort === 'xhigh') {
        return new Response(JSON.stringify({
          error: {
            message: "Unsupported value: 'xhigh' is not supported with the 'gpt-5-mini' model. Supported values are: 'low', 'medium', and 'high'.",
            param: 'reasoning.effort',
          },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return wire([completed()])
    }))

    const adapter = new OpenAIResponsesAdapter('gpt-5-mini', 'fixture-key', 'https://fixture.invalid/custom-effort/v1')
    await expect(async () => {
      for await (const _chunk of adapter.stream([{ role: 'user', content: '试试超高档' }], { model: 'gpt-5-mini', reasoningEffort: 'xhigh' })) {
        // consume
      }
    }).rejects.toThrow(/xhigh/i)
    expect(bodies).toHaveLength(1)
    expect(bodies[0].reasoning).toEqual({ effort: 'xhigh', summary: 'auto' })

    // Switching back to a supported effort must still send reasoning normally (no route-level poisoning).
    for await (const _chunk of adapter.stream([{ role: 'user', content: '切回高档' }], { model: 'gpt-5-mini', reasoningEffort: 'high' })) {
      // consume
    }
    expect(bodies).toHaveLength(2)
    expect(bodies[1].reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(bodies[1].include).toEqual(['reasoning.encrypted_content'])
  })

  it('sends the catalog-declared effort when the user selects the client-only ultra tier', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return wire([completed()])
    }))

    const catalog = { supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], ultraReasoningEffort: 'xhigh' }
    const adapter = new OpenAIResponsesAdapter('gpt-6.3-astra', 'fixture-key', 'https://fixture.invalid/ultra/v1', false, undefined, catalog)
    for await (const _chunk of adapter.stream([{ role: 'user', content: '试试 ultra' }], { model: 'gpt-6.3-astra', reasoningEffort: 'ultra' })) {
      // consume
    }
    expect(bodies[0].reasoning).toEqual({ effort: 'xhigh', summary: 'auto' })
    expect(bodies[0].include).toEqual(['reasoning.encrypted_content'])

    // Without a declared target the fallback is max, and a model without a catalog still resolves.
    const fallbackAdapter = new OpenAIResponsesAdapter('gpt-6-sol', 'fixture-key', 'https://fixture.invalid/ultra/v1', false, undefined,
      { supportedReasoningEfforts: ['low', 'high', 'max', 'ultra'] })
    for await (const _chunk of fallbackAdapter.stream([{ role: 'user', content: '试试 ultra' }], { model: 'gpt-6-sol', reasoningEffort: 'ultra' })) {
      // consume
    }
    expect(bodies[1].reasoning).toEqual({ effort: 'max', summary: 'auto' })

    const bareAdapter = new OpenAIResponsesAdapter('gpt-6-sol', 'fixture-key', 'https://fixture.invalid/ultra/v1')
    for await (const _chunk of bareAdapter.stream([{ role: 'user', content: '试试 ultra' }], { model: 'gpt-6-sol', reasoningEffort: 'ultra' })) {
      // consume
    }
    expect(bodies[2].reasoning).toEqual({ effort: 'medium', summary: 'auto' })
  })
})
