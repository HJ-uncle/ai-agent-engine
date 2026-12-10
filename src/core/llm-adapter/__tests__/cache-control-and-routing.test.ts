import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (
    url: string,
    _ctx: unknown,
    _source: string,
    options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  ) => globalThis.fetch(url, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    signal: options.signal,
    redirect: 'error',
  }),
}))

import { AnthropicAdapter } from '../anthropic.js'
import { DeepSeekAdapter } from '../deepseek.js'
import { OpenAIAdapter } from '../openai.js'
import { clearRejectedResponsesParamsForTests, OpenAIResponsesAdapter } from '../openai-responses.js'
import { resolveCapabilities } from '../../model-capabilities/index.js'
import type { LLMAdapterOptions, LLMStreamChunk } from '../types.js'
import type { Message, Tool } from '../../agent-context/types.js'

afterEach(() => {
  clearRejectedResponsesParamsForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const sampleTool: Tool = {
  name: 'read_file',
  description: 'Read a file.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  execute: async () => ({ success: true, output: 'ok' }),
}

function openAIStreamOk(): Response {
  const wire = 'data: ' + JSON.stringify({
    id: 'm1',
    model: 'gpt-6.2-sol',
    choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } },
  }) + '\n\ndata: [DONE]\n\n'
  return new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
}

function anthropicStreamOk(): Response {
  const frames = [
    { type: 'message_start', message: { id: 'a1', type: 'message', role: 'assistant', model: 'claude-sonnet-4', content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 80 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
  return new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function responsesStream(frames: Array<{ type: string; [key: string]: unknown }>): Response {
  return new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('Model capability registry (Plan 2)', () => {
  it('recognizes gpt-6 series with caching, streamUsage, toolCalling and vision', () => {
    const caps = resolveCapabilities({ model: 'gpt-6.2-sol', provider: 'openai' })
    expect(caps).toMatchObject({
      caching: true,
      streamUsage: true,
      toolCalling: true,
      parallelTools: true,
      vision: true,
    })
  })

  it.each(['gemini-2.5-pro', 'gemini-3-pro', 'gemini-4-argon', 'gemini-4-hydrogen'])('recognizes %s with multimodal, caching, parallelTools and thinking', model => {
    const caps = resolveCapabilities({ model, provider: 'openai-responses' })
    expect(caps).toMatchObject({
      vision: true,
      video: true,
      audio: true,
      toolCalling: true,
      jsonMode: true,
      parallelTools: true,
      streamUsage: true,
      caching: true,
      thinking: true,
      contextWindow: 1_000_000,
    })
  })

  it('recognizes gemini-1.5-pro with caching and parallelTools without forcing thinking', () => {
    const caps = resolveCapabilities({ model: 'gemini-1.5-pro', provider: 'google' })
    expect(caps).toMatchObject({
      vision: true,
      toolCalling: true,
      parallelTools: true,
      caching: true,
      contextWindow: 1_000_000,
    })
    expect(caps.thinking).toBeUndefined()
  })
})

describe('OpenAI Chat cache control, usage and routing stickiness (Plan 2)', () => {
  it('injects opaque prompt_cache_key for openai provider, isolates subagent keys, and omits it for non-openai providers', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({
        id: 'c1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      })
    }))

    const openai = new OpenAIAdapter('gpt-6.2-sol', 'test-key', 'https://api-gw.stickiness-test.invalid/v1', true)
    await openai.complete([{ role: 'user', content: 'hello' }], {
      model: 'gpt-6.2-sol',
      telemetryContext: { sessionId: 'secret-session-id-123', rootRunId: 'root-1', actor: 'main' },
    })
    await openai.complete([{ role: 'user', content: 'hello again' }], {
      model: 'gpt-6.2-sol',
      telemetryContext: { sessionId: 'secret-session-id-123', rootRunId: 'root-1', actor: 'main' },
    })
    await openai.complete([{ role: 'user', content: 'subagent hello' }], {
      model: 'gpt-6.2-sol',
      telemetryContext: { sessionId: 'secret-session-id-123', rootRunId: 'root-1', actor: 'subagent', subagentRunId: 'sub-9' },
    })

    const deepseek = new DeepSeekAdapter('deepseek-chat', 'test-key', 'https://api.deepseek.invalid/v1')
    await deepseek.complete([{ role: 'user', content: 'hello' }], {
      model: 'deepseek-chat',
      telemetryContext: { sessionId: 'secret-session-id-123', rootRunId: 'root-1', actor: 'main' },
    })

    expect(bodies[0].prompt_cache_key).toMatch(/^aether-[a-f0-9]{32}$/)
    expect(String(bodies[0].prompt_cache_key)).not.toContain('secret-session-id-123')
    expect(bodies[1].prompt_cache_key).toBe(bodies[0].prompt_cache_key)
    expect(bodies[2].prompt_cache_key).toMatch(/^aether-[a-f0-9]{32}$/)
    expect(bodies[2].prompt_cache_key).not.toBe(bodies[0].prompt_cache_key)
    expect(bodies[3]).not.toHaveProperty('prompt_cache_key')
  })

  it('sends stream_options.include_usage on gateway/proxy URLs and caches 400/422 param fallback per route', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({
          error: { message: "Unknown parameter: 'prompt_cache_key'", type: 'invalid_request_error' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      if (calls === 2) {
        return new Response(JSON.stringify({
          error: { message: "Unsupported parameter: 'stream_options'", type: 'invalid_request_error' },
        }), { status: 422, headers: { 'content-type': 'application/json' } })
      }
      return openAIStreamOk()
    }))

    const adapter = new OpenAIAdapter('gpt-6.2-sol', 'test-key', 'https://api-gw.fallback-cache.invalid/v1', true)
    const opts: LLMAdapterOptions = {
      model: 'gpt-6.2-sol',
      includeStreamUsage: true,
      telemetryContext: { sessionId: 'sess-gw', actor: 'main' },
    }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'first' }], opts)) { /* drain */ }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'second' }], opts)) { /* drain */ }

    expect(calls).toBe(4)
    expect(bodies[0]).toHaveProperty('prompt_cache_key')
    expect(bodies[0]).toMatchObject({ stream_options: { include_usage: true } })
    expect(bodies[1]).not.toHaveProperty('prompt_cache_key')
    expect(bodies[1]).toMatchObject({ stream_options: { include_usage: true } })
    expect(bodies[2]).not.toHaveProperty('prompt_cache_key')
    expect(bodies[2]).not.toHaveProperty('stream_options')
    // Subsequent call skips both rejected params on the very first attempt
    expect(bodies[3]).not.toHaveProperty('prompt_cache_key')
    expect(bodies[3]).not.toHaveProperty('stream_options')
  })
})

describe('OpenAI Responses cache key, fallback and incomplete usage accounting (Plan 2)', () => {
  it('injects prompt_cache_key, falls back on 400/422 rejection and caches per route', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({
          error: { message: "Unsupported parameter: 'prompt_cache_key'", type: 'invalid_request_error' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return responsesStream([
        { type: 'response.output_text.delta', delta: 'ok' },
        { type: 'response.completed', response: { model: 'gpt-6.2-sol', status: 'completed', output: [], output_text: 'ok', usage: { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 40 } } } },
      ])
    }))

    const adapter = new OpenAIResponsesAdapter('gpt-6.2-sol', 'test-key', 'https://responses-fallback.invalid/v1')
    const opts: LLMAdapterOptions = {
      model: 'gpt-6.2-sol',
      telemetryContext: { sessionId: 'sess-resp', actor: 'main' },
    }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'turn 1' }], opts)) { /* drain */ }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'turn 2' }], opts)) { /* drain */ }

    expect(calls).toBe(3)
    expect(bodies[0].prompt_cache_key).toMatch(/^aether-[a-f0-9]{32}$/)
    expect(bodies[1]).not.toHaveProperty('prompt_cache_key')
    expect(bodies[2]).not.toHaveProperty('prompt_cache_key')
  })

  it('yields partial usage/cache counters before throwing INCOMPLETE_STREAM on response.incomplete', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responsesStream([
      { type: 'response.output_text.delta', delta: 'partial' },
      {
        type: 'response.incomplete',
        response: {
          model: 'gpt-6.2-sol',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [],
          output_text: 'partial',
          usage: { input_tokens: 1000, output_tokens: 120, input_tokens_details: { cached_tokens: 800 } },
        },
      },
    ])))

    const adapter = new OpenAIResponsesAdapter('gpt-6.2-sol', 'test-key', 'https://responses-incomplete.invalid/v1')
    const chunks: LLMStreamChunk[] = []
    await expect(async () => {
      for await (const chunk of adapter.stream([{ role: 'user', content: 'long task' }], { model: 'gpt-6.2-sol' })) {
        chunks.push(chunk)
      }
    }).rejects.toMatchObject({ code: 'INCOMPLETE_STREAM' })

    const usageChunk = chunks.find(c => c.promptTokens !== undefined)
    expect(usageChunk).toMatchObject({
      done: false,
      model: 'gpt-6.2-sol',
      promptTokens: 1000,
      completionTokens: 120,
      cacheHitTokens: 800,
      cacheMissTokens: 200,
    })
  })

  it('places systemPrompt in input[0] by default and falls back to top-level instructions with per-route caching on 400/422 rejection', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({
          error: { message: 'Invalid input: role system is not allowed in input; instructions is required', type: 'invalid_request_error' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return responsesStream([
        { type: 'response.output_text.delta', delta: 'ok' },
        { type: 'response.completed', response: { model: 'gpt-6.2-sol', status: 'completed', output: [], output_text: 'ok', usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 80 } } } },
      ])
    }))

    const adapter = new OpenAIResponsesAdapter('gpt-6.2-sol', 'test-key', 'https://responses-sys-fallback.invalid/v1')
    const opts: LLMAdapterOptions = {
      model: 'gpt-6.2-sol',
      systemPrompt: 'STATIC_SYSTEM_PROMPT',
      telemetryContext: { sessionId: 'sess-sys', actor: 'main' },
    }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'turn 1' }], opts)) { /* drain */ }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'turn 2' }], opts)) { /* drain */ }

    expect(calls).toBe(3)
    // Attempt 1: systemPrompt placed at input[0], no top-level instructions
    expect(bodies[0].instructions).toBeUndefined()
    expect((bodies[0].input as Array<Record<string, unknown>>)[0]).toEqual({
      role: 'system',
      content: [{ type: 'input_text', text: 'STATIC_SYSTEM_PROMPT' }],
    })
    // Attempt 2 (retry after 400): fell back to top-level instructions, no role=system item in input
    expect(bodies[1].instructions).toBe('STATIC_SYSTEM_PROMPT')
    expect((bodies[1].input as Array<Record<string, unknown>>).some(item => item.role === 'system')).toBe(false)
    // Turn 2: route cache remembers fallback and sends top-level instructions directly on first attempt
    expect(bodies[2].instructions).toBe('STATIC_SYSTEM_PROMPT')
    expect((bodies[2].input as Array<Record<string, unknown>>).some(item => item.role === 'system')).toBe(false)
  })

  it('captures reasoning.encrypted_content in stream/complete and replays it only on the originating route and model', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      call++
      if (call === 1) {
        return responsesStream([
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'rs_turn1',
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'Inspect alpha.ts first.' }],
              encrypted_content: 'ENC_OPAQUE_SIG_TURN1',
            },
          },
          { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file' } },
          { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":"alpha.ts"}' },
          {
            type: 'response.completed',
            response: {
              model: 'gemini-4-argon',
              status: 'completed',
              output: [
                {
                  id: 'rs_turn1',
                  type: 'reasoning',
                  summary: [{ type: 'summary_text', text: 'Inspect alpha.ts first.' }],
                  encrypted_content: 'ENC_OPAQUE_SIG_TURN1',
                },
                { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"alpha.ts"}' },
              ],
              usage: { input_tokens: 1000, output_tokens: 40, input_tokens_details: { cached_tokens: 0 } },
            },
          },
        ])
      }
      return Response.json({
        id: 'resp_2',
        model: 'gemini-4-argon',
        status: 'completed',
        output: [
          {
            id: 'rs_turn2',
            type: 'reasoning',
            summary: [],
            encrypted_content: 'ENC_OPAQUE_SIG_TURN2',
          },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
        ],
        output_text: 'done',
        usage: { input_tokens: 1200, output_tokens: 20, input_tokens_details: { cached_tokens: 900 } },
      })
    }))

    const adapter = new OpenAIResponsesAdapter('gemini-4-argon', 'test-key', 'https://responses-reasoning.invalid/v1')
    const chunks: LLMStreamChunk[] = []
    for await (const chunk of adapter.stream([{ role: 'user', content: 'read alpha.ts' }], { model: 'gemini-4-argon' })) {
      chunks.push(chunk)
    }
    const replay = chunks.at(-1)?.providerReasoning
    expect(replay).toEqual({
      protocol: 'openai-responses',
      route: 'https://responses-reasoning.invalid/v1|gemini-4-argon',
      items: [{
        type: 'reasoning',
        id: 'rs_turn1',
        summary: [{ type: 'summary_text', text: 'Inspect alpha.ts first.' }],
        encrypted_content: 'ENC_OPAQUE_SIG_TURN1',
      }],
    })

    const history: Message[] = [
      { role: 'user', content: 'read alpha.ts' },
      {
        role: 'assistant',
        content: '',
        reasoningContent: 'Inspect alpha.ts first.',
        providerReasoning: replay,
        toolCall: { id: 'call_1', name: 'read_file', args: { path: 'alpha.ts' } },
      },
      { role: 'tool', toolCallId: 'call_1', content: 'file body' },
    ]

    // Same route + same model replays the opaque reasoning item before function_call
    const completeResult = await adapter.complete(history, { model: 'gemini-4-argon' })
    expect(completeResult.providerReasoning).toEqual({
      protocol: 'openai-responses',
      route: 'https://responses-reasoning.invalid/v1|gemini-4-argon',
      items: [{
        type: 'reasoning',
        id: 'rs_turn2',
        summary: [],
        encrypted_content: 'ENC_OPAQUE_SIG_TURN2',
      }],
    })
    const inputSameRoute = bodies[1].input as Array<Record<string, unknown>>
    expect(inputSameRoute[1]).toEqual({
      type: 'reasoning',
      id: 'rs_turn1',
      summary: [{ type: 'summary_text', text: 'Inspect alpha.ts first.' }],
      encrypted_content: 'ENC_OPAQUE_SIG_TURN1',
    })
    expect(inputSameRoute[2]).toMatchObject({ type: 'function_call', call_id: 'call_1' })

    // Different model on the same gateway must NOT receive another model's encrypted reasoning
    await adapter.complete(history, { model: 'gemini-4-hydrogen' })
    expect((bodies[2].input as Array<Record<string, unknown>>).some(item => item.type === 'reasoning')).toBe(false)

    // Different gateway baseUrl with the same model must NOT receive it either
    const otherGateway = new OpenAIResponsesAdapter('gemini-4-argon', 'test-key', 'https://other-gateway.invalid/v1')
    await otherGateway.complete(history, { model: 'gemini-4-argon' })
    expect((bodies[3].input as Array<Record<string, unknown>>).some(item => item.type === 'reasoning')).toBe(false)
  })

  it('falls back to omitting input reasoning items on 400/422 rejection and caches fallback per route', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({
          error: { message: 'Invalid input[1]: encrypted_content is not supported by this gateway', type: 'invalid_request_error' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return responsesStream([
        { type: 'response.output_text.delta', delta: 'ok' },
        { type: 'response.completed', response: { model: 'gemini-4-argon', status: 'completed', output: [], output_text: 'ok', usage: { input_tokens: 100, output_tokens: 5 } } },
      ])
    }))

    const baseUrl = 'https://responses-no-reasoning-replay.invalid/v1'
    const adapter = new OpenAIResponsesAdapter('gemini-4-argon', 'test-key', baseUrl)
    const history: Message[] = [
      { role: 'user', content: 'step 1' },
      {
        role: 'assistant',
        content: 'done step 1',
        providerReasoning: {
          protocol: 'openai-responses',
          route: `${baseUrl}|gemini-4-argon`,
          items: [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC_REJECTED' }],
        },
      },
      { role: 'user', content: 'step 2' },
    ]
    for await (const _chunk of adapter.stream(history, { model: 'gemini-4-argon' })) { /* drain */ }
    for await (const _chunk of adapter.stream(history, { model: 'gemini-4-argon' })) { /* drain */ }

    expect(calls).toBe(3)
    expect((bodies[0].input as Array<Record<string, unknown>>).some(item => item.type === 'reasoning')).toBe(true)
    expect((bodies[1].input as Array<Record<string, unknown>>).some(item => item.type === 'reasoning')).toBe(false)
    expect((bodies[2].input as Array<Record<string, unknown>>).some(item => item.type === 'reasoning')).toBe(false)
  })
})

describe('Anthropic cache_control breakpoints and compatibility fallback (Plan 2)', () => {
  it('places cache_control on system, last tool, and last stable history block before runtime context', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return anthropicStreamOk()
    }))

    const adapter = new AnthropicAdapter('claude-sonnet-4', 'test-key', 'http://anthropic-cc-ok.invalid/anthropic')
    const history: Message[] = [
      { role: 'user', content: 'Read README.md' },
      { role: 'assistant', content: 'Checking README.md now.' },
      { role: 'user', content: 'Also check package.json' },
    ]
    for await (const _chunk of adapter.stream(history, {
      model: 'claude-sonnet-4',
      systemPrompt: 'Static system instructions.',
      tools: [sampleTool],
      requestContext: 'Current time: 2026-12-10\nWorkspace: /project',
    })) { /* drain */ }

    const body = bodies[0] as any
    expect(body.system).toEqual([
      { type: 'text', text: 'Static system instructions.', cache_control: { type: 'ephemeral' } },
    ])
    expect(body.tools).toHaveLength(1)
    expect(body.tools[0].cache_control).toEqual({ type: 'ephemeral' })

    // Last user message contains both the stable user turn block (marked) and the dynamic runtime context block (unmarked)
    const lastMessage = body.messages.at(-1)
    expect(lastMessage.role).toBe('user')
    const blocks = lastMessage.content as Array<Record<string, unknown>>
    const runtimeBlock = blocks.find(b => typeof b.text === 'string' && b.text.includes('[Current runtime context]'))
    const stableBlock = blocks.find(b => typeof b.text === 'string' && b.text === 'Also check package.json')
    expect(runtimeBlock).toBeDefined()
    expect(runtimeBlock).not.toHaveProperty('cache_control')
    expect(stableBlock).toMatchObject({ type: 'text', text: 'Also check package.json', cache_control: { type: 'ephemeral' } })
  })

  it('falls back to plain system/messages without cache_control on 400 rejection and remembers the route', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'cache_control is not supported by this gateway' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return anthropicStreamOk()
    }))

    const adapter = new AnthropicAdapter('claude-sonnet-4', 'test-key', 'http://anthropic-cc-fallback.invalid/anthropic')
    const opts: LLMAdapterOptions = {
      model: 'claude-sonnet-4',
      systemPrompt: 'Static system prompt.',
      tools: [sampleTool],
    }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'first' }], opts)) { /* drain */ }
    for await (const _chunk of adapter.stream([{ role: 'user', content: 'second' }], opts)) { /* drain */ }

    expect(calls).toBe(3)
    expect(Array.isArray(bodies[0].system)).toBe(true)
    expect(JSON.stringify(bodies[0])).toContain('"cache_control"')
    expect(bodies[1].system).toBe('Static system prompt.')
    expect(JSON.stringify(bodies[1])).not.toContain('"cache_control"')
    // Cached route skips cache_control on subsequent requests
    expect(bodies[2].system).toBe('Static system prompt.')
    expect(JSON.stringify(bodies[2])).not.toContain('"cache_control"')
  })
})
