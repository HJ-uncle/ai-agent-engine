import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnthropicAdapter } from '../anthropic.js'
import type { LLMAdapterOptions } from '../types.js'
import type { Message } from '../../agent-context/types.js'

afterEach(() => vi.unstubAllGlobals())

async function capture(stream: boolean, options: Partial<LLMAdapterOptions> = {}, messages: Message[] = [{ role: 'user', content: 'ready' }]) {
  let sent: Record<string, unknown> | undefined
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as Record<string, unknown>
    const message = { id: 'fixture', type: 'message', role: 'assistant', model: 'qwen3.8-flash', content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
    if (!stream) return new Response(JSON.stringify(message), { headers: { 'content-type': 'application/json' } })
    const frames = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ready' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }))
  const adapter = new AnthropicAdapter('qwen3.8-flash', 'fixture-key', 'http://fixture.invalid/anthropic', { 'X-Access-Token': 'fixture-token' })
  const configured = { model: adapter.model, ...options }
  if (stream) { for await (const _chunk of adapter.stream(messages, configured)) { /* drain the actual SDK stream */ } }
  else await adapter.complete(messages, configured)
  return sent!
}

describe.each([false, true])('Anthropic wire parameters (stream=%s)', stream => {
  it.each(['low', 'medium', 'high'] as const)('maps semantic %s effort to Anthropic without changing the output limit', async effort => {
    const params = await capture(stream, { model: 'deepseek-v4.1-flash-1017', maxTokens: 65536,
      thinkingEnabled: true, reasoningEffort: effort })
    expect(params).toMatchObject({ output_config: { effort }, max_tokens: 65536 })
    expect(params).not.toHaveProperty('reasoning_effort')
    expect(params).not.toHaveProperty('thinking')
  })
  it.each(['low', 'medium', 'high'])('converts legacy %s effort while preserving native output configuration', async effort => {
    const thinkingConfig = { reasoning_effort: effort, output_config: { format: {
      type: 'json_schema', schema: { type: 'object', properties: { result: { type: 'string' } } },
    } } }
    const retained = structuredClone(thinkingConfig)
    const params = await capture(stream, { model: 'deepseek-v4.1-flash-1017', thinkingConfig })
    expect(params.output_config).toEqual({ ...thinkingConfig.output_config, effort })
    expect(params).not.toHaveProperty('reasoning_effort')
    expect(thinkingConfig).toEqual(retained)
  })
  it('retains explicit native effort ahead of legacy and semantic defaults', async () => {
    const params = await capture(stream, { reasoningEffort: 'medium', thinkingConfig: {
      reasoning_effort: 'high', output_config: { effort: 'low', format: { type: 'json_schema' } },
    } })
    expect(params.output_config).toEqual({ effort: 'low', format: { type: 'json_schema' } })
    expect(params).not.toHaveProperty('reasoning_effort')
  })
  it('preserves an older native Claude thinking budget without inventing effort support', async () => {
    const params = await capture(stream, { model: 'claude-3-7-sonnet-20250219', reasoningEffort: 'low',
      thinkingEnabled: true, thinkingConfig: { thinking: { type: 'enabled', budget_tokens: 2048 } } })
    expect(params).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 2048 } })
    expect(params).not.toHaveProperty('output_config')
    expect(params).not.toHaveProperty('reasoning_effort')
  })
  it.each(['qwen3', 'qwen3.8-flash', 'private-deployment'])('does not infer effort support for %s from a semantic default', async model => {
    const params = await capture(stream, { model, reasoningEffort: 'low', thinkingConfig: { enable_thinking: true } })
    expect(params).toMatchObject({ enable_thinking: true })
    expect(params).not.toHaveProperty('output_config')
    expect(params).not.toHaveProperty('reasoning_effort')
  })
  it.each([false, undefined])('removes stale effort on explicit Off (%s), retaining the output format', async thinkingEnabled => {
    const thinkingConfig = { thinking: { type: 'disabled' }, reasoning_effort: 'high',
      output_config: { effort: 'high', format: { type: 'json_schema' } } }
    const retained = structuredClone(thinkingConfig)
    const params = await capture(stream, { model: 'deepseek-v4.1-flash-1017', thinkingEnabled,
      reasoningEffort: 'high', thinkingConfig })
    expect(params).toMatchObject({ thinking: { type: 'disabled' }, output_config: { format: { type: 'json_schema' } } })
    expect(params.output_config).not.toHaveProperty('effort')
    expect(params).not.toHaveProperty('reasoning_effort')
    expect(thinkingConfig).toEqual(retained)
  })
  it('keeps absent effort absent instead of enabling a provider default explicitly', async () => {
    expect(await capture(stream)).not.toHaveProperty('output_config')
    expect(await capture(stream, { thinkingEnabled: false, reasoningEffort: 'high',
      thinkingConfig: { reasoning_effort: 'high', output_config: { effort: 'high' } } })).not.toHaveProperty('output_config')
  })
  it('translates a legacy none effort into the native Off switch', async () => {
    const params = await capture(stream, { model: 'deepseek-v4.1-flash-1017', thinkingConfig: { reasoning_effort: 'none' } })
    expect(params).toMatchObject({ thinking: { type: 'disabled' } })
    expect(params).not.toHaveProperty('reasoning_effort')
    expect(params).not.toHaveProperty('output_config')
  })
  it('keeps cancelled reasoning in storage while omitting its empty unsigned assistant wire block', async () => {
    const messages: Message[] = [
      { id: 'task', role: 'user', content: 'Finish the original task.' },
      { id: 'partial', role: 'assistant', content: '', reasoningContent: 'Retained display reasoning.', metadata: { partial: true, status: 'cancelled' } },
    ]
    const retained = structuredClone(messages)
    const sent = await capture(stream, { requestContext: 'Continue the same task.' }, messages)
    expect(sent.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user' })]))
    expect((sent.messages as Array<{ role: string }>).some(message => message.role === 'assistant')).toBe(false)
    expect(messages).toEqual(retained)
  })
  it('preserves partial public output and confirmed tool pairs when continuing', async () => {
    const messages: Message[] = [
      { role: 'user', content: 'Finish the task.' },
      { role: 'assistant', content: 'Retained partial output.', reasoningContent: 'Display thought.', metadata: { partial: true } },
      { role: 'assistant', content: '', toolCall: { id: 'verified', name: 'read_file', args: { path: 'result.txt' } } },
      { role: 'tool', content: 'Confirmed file content.', toolCallId: 'verified' },
    ]
    const sent = await capture(stream, { requestContext: 'Continue the same task.' }, messages)
    const wire = JSON.stringify(sent.messages)
    expect(wire).toContain('Retained partial output.')
    expect(wire).toContain('Confirmed file content.')
    expect(wire).toContain('"type":"tool_use"')
    expect(wire).toContain('"tool_use_id":"verified"')
    expect(wire).not.toContain('Display thought.')
  })
  it.each([0, 0.2, 0.5])('forwards explicit temperature %s including zero', async temperature => {
    expect(await capture(stream, { temperature, thinkingEnabled: false })).toMatchObject({ temperature, thinking: { type: 'disabled' } })
  })
  it('preserves the provider default when no temperature is supplied', async () => {
    expect(await capture(stream)).not.toHaveProperty('temperature')
  })
  it('keeps compatible gateway thinking independent of sampling', async () => {
    expect(await capture(stream, { temperature: 0.35, thinkingEnabled: true, thinkingConfig: { enable_thinking: true } })).toMatchObject({ temperature: 0.35, enable_thinking: true })
  })
  it('uses the required sampling value for native extended thinking', async () => {
    expect(await capture(stream, { temperature: 0.2, thinkingEnabled: true, thinkingConfig: { thinking: { type: 'enabled', budget_tokens: 1024 } } })).toMatchObject({ temperature: 1, thinking: { type: 'enabled', budget_tokens: 1024 } })
  })
  it.each(['MiniMax-M2.5', 'glm-5.3'])('uses the provider-required thinking switch for %s', async model => {
    const params = await capture(stream, { model, thinkingEnabled: false, reasoningEffort: 'high',
      thinkingConfig: { reasoning_effort: 'high', output_config: { effort: 'high' } } })
    expect(params).toMatchObject({ enable_thinking: true })
    expect(params).not.toHaveProperty('thinking')
    expect(params).not.toHaveProperty('reasoning_effort')
    expect(params).not.toHaveProperty('output_config')
  })
  it.each(['MiniMax-M2.5', 'glm-5.3'])('forces the provider-required switch for %s when thinking is omitted', async model => {
    const params = await capture(stream, { model })
    expect(params).toMatchObject({ enable_thinking: true })
    expect(params).not.toHaveProperty('thinking')
    expect(params).not.toHaveProperty('reasoning_effort')
  })
  it('omits unsupported native thinking fields for Kimi', async () => {
    const params = await capture(stream, { model: 'kimi-k2.6', thinkingEnabled: false })
    expect(params).not.toHaveProperty('thinking')
    expect(params).not.toHaveProperty('enable_thinking')
  })
  it('caps unbounded Kimi output at the gateway limit', async () => {
    expect(await capture(stream, { model: 'kimi-k2.6', unboundedOutput: true })).toMatchObject({ max_tokens: 262144 })
  })
  it('keeps the shared gateway cap for other Kimi variants', async () => {
    expect(await capture(stream, { model: 'kimi-k2.5', unboundedOutput: true })).toMatchObject({ max_tokens: 393216 })
  })
  it('retries once with clamped max_tokens when upstream rejects output limit', async () => {
    const sentBodies: Record<string, unknown>[] = []
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'max_tokens: 248907 > 128000, which is the maximum allowed number of output tokens for claude-fable-5-2',
          },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      const message = { id: 'fixture', type: 'message', role: 'assistant', model: 'claude-fable-5-2', content: [{ type: 'text', text: 'clamped ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 2 } }
      if (!stream) return new Response(JSON.stringify(message), { headers: { 'content-type': 'application/json' } })
      const frames = [
        { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'clamped ok' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]
      return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    }))
    const adapter = new AnthropicAdapter('claude-fable-5-2', 'fixture-key', 'http://fixture.invalid/anthropic')
    const options: LLMAdapterOptions = { model: 'claude-fable-5-2', maxTokens: 248_907, unboundedOutput: true }
    let text = ''
    if (stream) {
      for await (const chunk of adapter.stream([{ role: 'user', content: 'hi' }], options)) text += chunk.content ?? ''
    } else {
      text = (await adapter.complete([{ role: 'user', content: 'hi' }], options)).content
    }
    expect(calls).toBe(2)
    expect(sentBodies[0].max_tokens).toBe(248_907)
    expect(sentBodies[1].max_tokens).toBe(128_000)
    expect(text).toBe('clamped ok')
  })
  it('does not misclassify a combined context-window error as an output-token cap', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      return new Response(JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'input length and max_tokens exceed context limit: 150000 + 64000 > 200000',
        },
      }), { status: 400, headers: { 'content-type': 'application/json' } })
    }))
    const adapter = new AnthropicAdapter('claude-fable-5-2', 'fixture-key', 'http://fixture.invalid/anthropic')
    const options: LLMAdapterOptions = { model: 'claude-fable-5-2', maxTokens: 64_000 }
    if (stream) {
      await expect(async () => {
        for await (const _chunk of adapter.stream([{ role: 'user', content: 'hi' }], options)) { /* drain */ }
      }).rejects.toThrow(/exceed context limit/)
    } else {
      await expect(adapter.complete([{ role: 'user', content: 'hi' }], options)).rejects.toThrow(/exceed context limit/)
    }
    expect(calls).toBe(1)
  })
})
