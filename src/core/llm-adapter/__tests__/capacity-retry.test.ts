import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FallbackAdapter, RetryingAdapter, isRetryable } from '../retry.js'
import type { LLMAdapter, LLMStreamChunk } from '../types.js'

const detail = 'azureai_error_chunk code:capacity_exceeded, message:Model capacity is unavailable.'
const failure = () => Object.assign(new Error(detail), { status: 503 })
const request = [{ role: 'user' as const, content: 'test' }]
const adapter = (stream: LLMAdapter['stream']): LLMAdapter => ({
  provider: 'fixture', model: 'primary', stream, complete: vi.fn(), countTokens: () => 1,
})
async function run(client: LLMAdapter, chunks: LLMStreamChunk[], signal?: AbortSignal) {
  for await (const chunk of client.stream(request, { model: client.model, signal })) chunks.push(chunk)
}

describe('model capacity recovery', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('retries the identical request after 2/5/10 seconds, clearing progress before output', async () => {
    const times: number[] = []
    const start = Date.now()
    const stream = vi.fn(async function* () {
      times.push(Date.now() - start)
      if (times.length === 1) throw new Error(detail)
      if (times.length === 2) throw Object.assign(new Error('busy'), { providerErrorCode: 'capacity_exceeded' })
      if (times.length === 3) throw new Error('Model capacity is unavailable.')
      yield { done: true, content: 'once' }
    })
    const chunks: LLMStreamChunk[] = []
    const pending = run(new RetryingAdapter(adapter(stream)), chunks)
    await vi.runAllTimersAsync()
    await pending
    expect(times).toEqual([0, 2000, 7000, 17000])
    for (const args of stream.mock.calls) expect(args).toEqual([request, { model: 'primary', signal: undefined }])
    expect(chunks).toEqual([
      ...[1, 2, 3, 0].map(capacityRetry => ({ done: false, capacityRetry })),
      { done: true, content: 'once' },
    ])
  })

  it.each(['complete', 'stream'] as const)('stops nested %s retries and fallback when exhausted', async mode => {
    const error = failure()
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> { throw error })
    const complete = vi.fn(async () => { throw error })
    const fallback = adapter(vi.fn())
    const primary = new RetryingAdapter(new RetryingAdapter({ ...adapter(stream), complete }))
    const client = new FallbackAdapter({ primary, fallbacks: [fallback] })
    const chunks: LLMStreamChunk[] = []
    const pending = (mode === 'complete' ? client.complete(request) : run(client, chunks)).catch((err: unknown) => err)
    await vi.runAllTimersAsync()
    const observed = await pending
    expect(observed).toMatchObject({ code: 'CAPACITY_RETRIES_EXHAUSTED', retryable: false, message: detail, cause: error })
    expect(isRetryable(observed)).toBe(false)
    expect(mode === 'stream' ? stream : complete).toHaveBeenCalledTimes(4)
    if (mode === 'stream') expect(chunks.map(chunk => chunk.capacityRetry)).toEqual([1, 2, 3])
    expect(fallback[mode]).not.toHaveBeenCalled()
  })

  it.each([{ content: 'text' }, { reasoningContent: 'thinking' }, { toolCalls: [{ args: '{' }] }, { promptTokens: 1 }])('never replays delivered chunks: %o', async partial => {
    const stream = vi.fn(async function* () { yield { done: false, ...partial }; throw failure() })
    const chunks: LLMStreamChunk[] = []
    await expect(run(new RetryingAdapter(adapter(stream)), chunks)).rejects.toThrow(detail)
    expect(stream).toHaveBeenCalledTimes(1)
    expect(chunks).toEqual([{ done: false, ...partial }])
  })

  it('shares one request budget with ordinary transport retries', async () => {
    let calls = 0
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> {
      if (++calls === 1) throw new Error('network error')
      throw failure()
    })
    const chunks: LLMStreamChunk[] = []
    const pending = expect(run(new RetryingAdapter(adapter(stream)), chunks)).rejects.toMatchObject({ code: 'CAPACITY_RETRIES_EXHAUSTED' })
    await vi.runAllTimersAsync()
    await pending
    expect(stream).toHaveBeenCalledTimes(4)
    expect(chunks.map(chunk => chunk.capacityRetry)).toEqual([2, 3])
  })

  it('cancels the active backoff immediately', async () => {
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> { throw failure() })
    const controller = new AbortController()
    const chunks: LLMStreamChunk[] = []
    const pending = run(new RetryingAdapter(adapter(stream)), chunks, controller.signal)
    await vi.advanceTimersByTimeAsync(2100)
    expect(chunks.map(chunk => chunk.capacityRetry)).toEqual([1, 2])
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
    expect(stream).toHaveBeenCalledTimes(2)
  })
})
