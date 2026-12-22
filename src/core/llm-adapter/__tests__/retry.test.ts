import { describe, expect, it, vi } from 'vitest'
import { extractRetryAfterMs, isConnectionError, isContextOverflowError, isRetryable, withRetry } from '../retry.js'

describe('isRetryable', () => {
  it('recognizes transient Node fetch and socket stream interruption errors', () => {
    expect(isRetryable(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }))).toBe(true)
    expect(isRetryable(Object.assign(new Error('premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }))).toBe(true)
    expect(isRetryable(new Error('TypeError: terminated: other side closed'))).toBe(true)
    expect(isRetryable(new Error('Responses gateway failed (upstream_error): Upstream request failed'))).toBe(true)
    expect(isRetryable(Object.assign(new Error('Upstream request failed'), { status: 400 }))).toBe(false)
  })
})

describe('isContextOverflowError', () => {
  it('matches engine and multi-provider context overflow errors', () => {
    expect(isContextOverflowError({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' })).toBe(true)
    expect(isContextOverflowError({ status: 400, code: 'context_length_exceeded', message: 'bad request' })).toBe(true)
    expect(isContextOverflowError({
      status: 400,
      message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.",
    })).toBe(true)
    expect(isContextOverflowError({
      status: 400,
      error: { message: 'prompt is too long: 210000 tokens > 200000 maximum' },
    })).toBe(true)
    expect(isContextOverflowError({
      status: 400,
      message: 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
    })).toBe(true)
    expect(isContextOverflowError({
      status: 400,
      code: 'string_above_max_length',
      param: 'messages[0].content',
      message: 'Invalid string length',
    })).toBe(true)
  })

  it('excludes non-context errors to prevent false-positive compaction loops', () => {
    expect(isContextOverflowError({ status: 413, message: 'Payload too large: context window exceeded' })).toBe(false)
    expect(isContextOverflowError({ status: 429, message: 'token limit exceeded' })).toBe(false)
    expect(isContextOverflowError({ status: 400, code: 'DataInspectionFailed', message: 'input data may contain inappropriate content' })).toBe(false)
    expect(isContextOverflowError({ status: 400, message: 'max_tokens: 999999 exceeds maximum output tokens allowed' })).toBe(false)
    expect(isContextOverflowError({ status: 400, message: 'Invalid parameter: tools[0].function.parameters must be an object' })).toBe(false)
    expect(isContextOverflowError(Object.assign(new Error('Aborted'), { name: 'AbortError' }))).toBe(false)
  })
})

describe('isConnectionError & extractRetryAfterMs', () => {
  it('separates transport disconnects from HTTP 429/5xx general errors', () => {
    expect(isConnectionError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isConnectionError(Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }))).toBe(true)
    expect(isConnectionError(new Error('socket hang up'))).toBe(true)
    expect(isConnectionError({ status: 429, message: 'rate limit exceeded' })).toBe(false)
    expect(isConnectionError({ status: 503, message: 'service unavailable' })).toBe(false)
  })

  it('parses Retry-After numeric seconds, HTTP-date, Headers instances and clamps to maxRetryAfterMs', () => {
    expect(extractRetryAfterMs({ headers: { 'Retry-After': '12' } })).toBe(12_000)
    expect(extractRetryAfterMs({ response: { headers: new Headers({ 'retry-after': '3.5' }) } })).toBe(3_500)
    const now = Date.parse('2026-12-16T10:00:00.000Z')
    expect(extractRetryAfterMs({ headers: { 'retry-after': 'Wed, 16 Dec 2026 10:00:25 GMT' } }, now)).toBe(25_000)
    expect(extractRetryAfterMs({ headers: { 'retry-after': '9999' } }, now, 120_000)).toBe(120_000)
    expect(extractRetryAfterMs({ headers: { 'retry-after': 'invalid' } })).toBeUndefined()
  })
})

describe('withRetry dual-track backoff & Retry-After', () => {
  it('keeps connection retry budget independent from general error retries', async () => {
    let calls = 0
    const fn = vi.fn().mockImplementation(async () => {
      calls++
      if (calls <= 2) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      if (calls === 3) throw Object.assign(new Error('rate limit'), { status: 429 })
      return 'recovered'
    })
    const result = await withRetry(fn, {
      maxRetries: 1,
      baseDelayMs: 5,
      maxDelayMs: 20,
      maxConnectionRetries: 2,
      connectionBaseDelayMs: 5,
      connectionMaxDelayMs: 20,
    })
    expect(result).toBe('recovered')
    expect(calls).toBe(4)
  })

  it('waits at least Retry-After duration when provided by server', async () => {
    let calls = 0
    const started = Date.now()
    const result = await withRetry(async () => {
      calls++
      if (calls === 1) {
        throw Object.assign(new Error('rate limit'), { status: 429, retryAfterMs: 40 })
      }
      return 'ok'
    }, { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10, maxRetryAfterMs: 120_000 })
    expect(result).toBe('ok')
    expect(Date.now() - started).toBeGreaterThanOrEqual(30)
  })
})
