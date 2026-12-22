import { describe, expect, it, vi, afterEach } from 'vitest'
import { OpenAIAdapter, parseXmlToolCalls } from '../openai.js'
import type { Message } from '../../agent-context/types.js'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })
const gateway = 'http://aigw.example/v1'
const history: Message[] = [
  { role: 'assistant', content: '', toolCall: { id: 'first', name: 'read_file', args: { path: 'a.txt' }, thoughtSignature: 'opaque-signature' } },
  { role: 'assistant', content: '', toolCall: { id: 'second', name: 'read_file', args: { path: 'b.txt' } } },
  { role: 'tool', toolCallId: 'first', toolName: 'read_file', content: 'a' },
  { role: 'tool', toolCallId: 'second', toolName: 'read_file', content: 'b' },
]
const frame = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`

describe('AIGW Gemini tool thought signatures', () => {
  it.each([1, 2])('places %i image messages after all signed tool results', async count => {
    let messages: any[] = []
    vi.stubEnv('LLM_PROVIDER', 'aigw')
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      messages = JSON.parse(String(init?.body)).messages
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })
    }))
    const urls = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'].slice(0, count)
    const adapter = new OpenAIAdapter('gemini-4-neon', 'test-key', gateway, true)
    await adapter.complete(history.map((msg, i) => i >= 2 && urls[i - 2]
      ? { ...msg, content: JSON.stringify({ dataUrl: urls[i - 2] }) } : msg))
    expect(messages.map(m => m.role)).toEqual(['assistant', 'tool', 'tool', ...urls.map(() => 'user')])
    expect(messages[0].tool_calls.map((call: any) => call.id)).toEqual(['first', 'second'])
    expect(messages.slice(1, 3).map(m => m.tool_call_id)).toEqual(['first', 'second'])
    expect(messages.slice(3).map(m => m.content[1].image_url.url)).toEqual(urls)
  })

  it('roundtrips non-streaming calls and preserves a parallel assistant batch', async () => {
    const requests: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'first', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' }, extra_content: { google: { thought_signature: 'opaque-signature' } } }, { id: 'second', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })
    }))
    vi.stubEnv('LLM_PROVIDER', 'aigw')
    const adapter = new OpenAIAdapter('gemini-4-neon', 'test-key', gateway)
    const response = await adapter.complete([{ role: 'user', content: 'Read both files' }], { model: 'gemini-4-neon' })
    expect(response.toolCalls).toEqual([
      expect.objectContaining({ id: 'first', thoughtSignature: 'opaque-signature' }),
      expect.objectContaining({ id: 'second' }),
    ])
    await adapter.complete(history, { model: 'gemini-4-neon' })
    const calls = requests[1].messages.find((message: any) => message.role === 'assistant').tool_calls
    expect(calls).toHaveLength(2)
    expect(calls[0].extra_content.google.thought_signature).toBe('opaque-signature')
    expect(calls[1].extra_content.google.thought_signature).toBe('skip_thought_signature_validator')
    expect(calls[0].function.arguments).toBe('{"path":"a.txt"}')
  })

  it('preserves a signature arriving in a later streaming-only delta', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      frame({ tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{"path":' } }] })
      + frame({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' }, extra_content: { google: { thought_signature: 'opaque-signature' } } }] })
      + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } },
    )))
    vi.stubEnv('LLM_PROVIDER', 'aigw')
    const adapter = new OpenAIAdapter('gemini-4-neon', 'test-key', gateway)
    const chunks = []
    for await (const chunk of adapter.stream([{ role: 'user', content: 'Read' }], { model: 'gemini-4-neon' })) chunks.push(chunk)
    expect(chunks.flatMap(chunk => chunk.toolCalls ?? [])).toContainEqual(expect.objectContaining({ index: 0, thoughtSignature: 'opaque-signature' }))
  })

  it('does not emit a signature for a different model', async () => {
    let request: any
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      request = JSON.parse(String(init?.body))
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })
    }))
    const adapter = new OpenAIAdapter('other-model', 'test-key', gateway)
    await adapter.complete(history, { model: 'other-model' })
    expect(JSON.stringify(request)).not.toContain('extra_content')
  })
})

describe('OpenAI-compatible XML tool calls', () => {
  it('normalizes legacy content on an inferred write_file call', () => {
    const [call] = parseXmlToolCalls('<tool_call><function=><parameter=path>"src/App.tsx"</parameter><parameter=content>"export {}"</parameter></function></tool_call>')
    expect(call).toMatchObject({ name: 'write_file', args: { path: 'src/App.tsx', data: 'export {}' } })
    expect(call?.args).not.toHaveProperty('content')
  })

  it('infers write_file from the canonical data parameter as well', () => {
    const [call] = parseXmlToolCalls('<tool_call><function=><parameter=path>"src/App.tsx"</parameter><parameter=data>"export {}"</parameter></function></tool_call>')
    expect(call).toMatchObject({ name: 'write_file', args: { path: 'src/App.tsx', data: 'export {}' } })
  })
})
