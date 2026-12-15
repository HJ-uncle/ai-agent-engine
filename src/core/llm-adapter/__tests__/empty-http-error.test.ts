import { describe, expect, it, vi } from 'vitest'
import { enrichEmptyBodyHttpError, isEmptyBodyHttpError } from '../empty-http-error.js'
import { RetryingAdapter } from '../retry.js'
import type { LLMAdapter } from '../types.js'
import type { Message } from '../../agent-context/index.js'

describe('empty-body 4xx/5xx HTTP error diagnostics', () => {
  const sampleMessages: Message[] = [
    { role: 'user', content: '调研一下这个项目 private-secret-prompt' },
    {
      role: 'assistant',
      content: '',
      reasoningContent: 'internal thought',
      toolCall: { id: 'call_1', name: 'read_file', args: { path: 'README.md' } },
    },
    { role: 'tool', toolCallId: 'call_1', toolName: 'read_file', content: '{"code":"FILE_BATCH_INVALID_ARGUMENTS"}' },
    { role: 'tool', toolCallId: 'call_2', toolName: 'list_files', content: 'README.md\npackage.json' },
  ]

  it('extracts allowlisted response headers, redacts secrets, attaches request summary and preserves request-id in message', () => {
    const raw = Object.assign(new Error('400 status code (no body)'), {
      status: 400,
      headers: new Headers({
        'x-request-id': 'req_deepseek_400_abc123',
        server: 'envoy',
        'content-type': 'text/plain',
        'content-length': '0',
        authorization: 'Bearer secret-token-should-not-leak',
        'set-cookie': 'session=secret',
      }),
    })

    expect(isEmptyBodyHttpError(raw)).toBe(true)
    const enriched = enrichEmptyBodyHttpError(raw, {
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      messages: sampleMessages,
      options: {
        model: 'deepseek-v4.1-flash',
        tools: [{ name: 'read_file', description: 'read', parameters: {}, execute: async () => ({ success: true, output: '' }) }],
      },
    })

    expect(enriched.message).toBe('400 status code (no body) [request-id: req_deepseek_400_abc123]')
    expect(enriched.providerRequestId).toBe('req_deepseek_400_abc123')
    expect(enriched.responseHeaders).toEqual({
      'x-request-id': 'req_deepseek_400_abc123',
      server: 'envoy',
      'content-type': 'text/plain',
      'content-length': '0',
    })
    expect(enriched.requestSummary).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      messageCount: 4,
      lastRole: 'tool',
      toolCallCount: 1,
      toolResultCount: 2,
      hasReasoning: true,
      hasTools: true,
    })

    // Must never leak prompt text or auth headers
    const serialized = JSON.stringify({
      message: enriched.message,
      responseHeaders: enriched.responseHeaders,
      requestSummary: enriched.requestSummary,
    })
    expect(serialized).not.toContain('private-secret-prompt')
    expect(serialized).not.toContain('secret-token-should-not-leak')
    expect(serialized).not.toContain('session=secret')

    // Idempotent: calling twice must not duplicate [request-id: ...]
    enrichEmptyBodyHttpError(enriched, { provider: 'deepseek', model: 'deepseek-v4.1-flash', messages: sampleMessages })
    expect(enriched.message).toBe('400 status code (no body) [request-id: req_deepseek_400_abc123]')
  })

  it('drops header values that contain bearer tokens or API keys', () => {
    const raw = Object.assign(new Error('502 status code (no body)'), {
      status: 502,
      headers: {
        'x-request-id': 'Bearer sk-1234567890abcdef',
        server: 'nginx',
      },
    })
    const enriched = enrichEmptyBodyHttpError(raw, { provider: 'openai', model: 'gpt-5', messages: [] })
    expect(enriched.providerRequestId).toBeUndefined()
    expect(enriched.responseHeaders).toEqual({ server: 'nginx' })
    expect(enriched.message).toBe('502 status code (no body)')
  })

  it('does not modify non-empty-body errors or non-4xx/5xx errors', () => {
    const withBody = Object.assign(new Error('400 invalid_request_error: bad param'), { status: 400 })
    const nonHttp = new Error('network failed')
    expect(isEmptyBodyHttpError(withBody)).toBe(false)
    expect(isEmptyBodyHttpError(nonHttp)).toBe(false)
    expect(enrichEmptyBodyHttpError(withBody, { messages: sampleMessages }).message).toBe('400 invalid_request_error: bad param')
    expect((withBody as { requestSummary?: unknown }).requestSummary).toBeUndefined()
  })

  it('enriches empty-body 400 errors thrown through RetryingAdapter.stream', async () => {
    const error = Object.assign(new Error('400 status code (no body)'), {
      status: 400,
      request_id: 'req_stream_400_xyz',
      headers: { server: 'cloudflare', 'cf-ray': 'ray-999' },
    })
    const inner: LLMAdapter = {
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      countTokens: () => 10,
      complete: vi.fn(async () => { throw error }),
      stream: vi.fn(async function* () { throw error }),
    }
    const adapter = new RetryingAdapter(inner, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 })
    let caught: unknown
    try {
      for await (const _chunk of adapter.stream(sampleMessages, { model: 'deepseek-v4.1-flash' })) {
        // unreachable
      }
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({
      message: '400 status code (no body) [request-id: ray-999]',
      providerRequestId: 'ray-999',
      responseHeaders: { server: 'cloudflare', 'cf-ray': 'ray-999' },
      requestSummary: {
        provider: 'deepseek',
        model: 'deepseek-v4.1-flash',
        messageCount: 4,
        lastRole: 'tool',
        toolCallCount: 1,
        toolResultCount: 2,
        hasReasoning: true,
        hasTools: false,
      },
    })
  })
})
