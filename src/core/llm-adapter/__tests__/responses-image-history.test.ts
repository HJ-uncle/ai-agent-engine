// A Responses text model can continue a conversation and delegate image work without ever receiving pixels.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../../agent-context/index.js'
import { guardedHttp } from '../../../security/guarded-http.js'
import { OpenAIResponsesAdapter } from '../openai-responses.js'

vi.mock('../../../security/guarded-http.js', () => ({ guardedHttp: vi.fn() }))

const transport = vi.mocked(guardedHttp)
const storedImage = 'data:image/gif;base64,R0lGODlhAQABAIAAAP8AAAAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='
const toolImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLj0AAAAASUVORK5CYII='
const picture = (url: string) => ({ type: 'image_url', image_url: { url } })
const text = (value: string) => ({ type: 'text', text: value })
const adapter = (vision: boolean) => new OpenAIResponsesAdapter('chat-model', 'fixture-key', 'https://gateway.invalid/v1', vision)
const options = { model: 'chat-model', requestContext: '工作区已就绪' }
const toolCall = { id: 'read-42', name: 'smart_read_file', args: { path: 'assets/poster.png' } }
const toolHistory: Message[] = [
  { role: 'assistant', content: '', toolCall },
  { role: 'tool', toolCallId: toolCall.id, content: JSON.stringify({ path: 'assets/poster.png', filename: 'poster.png', mimeType: 'image/png', width: 1, height: 1, description: '封面参考图', dataUrl: toolImage }) },
]
const completed = { id: 'resp-42', object: 'response', model: 'chat-model', status: 'completed', output: [{ type: 'message', id: 'msg-42', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: '完成', annotations: [] }] }] }
type WirePart = { type: string; text?: string; image_url?: string }
type WireItem = { role?: string; type?: string; content?: WirePart[]; output?: WirePart[] | string; call_id?: string }
const body = (): { input: WireItem[] } => JSON.parse(String(transport.mock.calls[0][3]?.body))
const readable = (parts: WirePart[] | string | undefined) => typeof parts === 'string' ? parts : parts?.map(part => part.text ?? '').join('\n') ?? ''
beforeEach(() => {
  transport.mockReset()
  transport.mockImplementation(async (_url, _context, _source, init) => {
    const { stream } = JSON.parse(String(init?.body))
    return stream ? new Response(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: completed })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(completed)
  })
})

describe('Responses image delegation and replay', () => {
  it('keeps a compacted receipt as text instead of restoring display pixels', async () => {
    const receipt = JSON.stringify({ hasDataUrl: false, imagePixelsUnloaded: true, note: 'Reuse established observations.' })
    await adapter(true).complete([toolHistory[0], { ...toolHistory[1], modelInputContent: receipt }], options)
    expect(body().input[1]).toMatchObject({ type: 'function_call_output', output: receipt })
    expect(JSON.stringify(body())).not.toContain('base64')
  })

  it('switches to a text model after a user image and keeps the tool evidence and call in order', async () => {
    const messages: Message[] = [
      { role: 'user', content: [text('上一轮的原图'), picture(storedImage)] }, ...toolHistory,
      { role: 'user', content: [text('用所选的图像模型修改封面')] },
    ]
    await adapter(false).complete(messages, options)
    const { input } = body()
    expect(input.map(item => item.type ?? item.role)).toEqual(['user', 'function_call', 'function_call_output', 'user', 'user'])
    expect(readable(input[0].content)).toContain('上一轮的原图')
    expect(input[1]).toMatchObject({ call_id: 'read-42', name: 'smart_read_file', arguments: JSON.stringify(toolCall.args) })
    expect(input[2].call_id).toBe('read-42')
    const evidence = readable(input[2].output)
    expect(evidence).toContain('assets/poster.png')
    expect(evidence).toContain('封面参考图')
    expect(evidence).toMatch(/1\s*×\s*1/)
    expect(readable(input[3].content)).toBe('用所选的图像模型修改封面')
    expect(readable(input[4].content)).toContain('工作区已就绪')
    expect(JSON.stringify(input)).not.toMatch(/input_image|base64|iVBORw0KGgo|R0lGODlh/)
  })

  it('keeps string-only tool results textual, including an unreadable legacy image envelope', async () => {
    const messages: Message[] = [
      { role: 'user', content: '用工具绘制封面' }, ...toolHistory,
      { role: 'assistant', content: '', toolCall: { ...toolCall, id: 'invalid-1' } },
      { role: 'tool', toolCallId: 'invalid-1', content: JSON.stringify({ dataUrl: 'data:image/png;base64,damaged!' }) },
    ]
    await adapter(false).complete(messages, options)
    const { input } = body()
    expect(input[2].output).toEqual(expect.stringContaining('assets/poster.png'))
    expect(input[4].output).toEqual(expect.stringMatching(/invalid|无效/))
    expect(JSON.stringify(input)).not.toMatch(/input_image|base64|iVBORw0KGgo|damaged!/)
  })

  it('never forwards pixels from a tool-only image history into a text-model stream', async () => {
    const structuredCall = { ...toolCall, id: 'browser-1' }
    const messages: Message[] = [
      { role: 'user', content: '继续生成' }, ...toolHistory,
      { role: 'assistant', content: '', toolCall: structuredCall },
      { role: 'tool', toolCallId: structuredCall.id, content: '仅展示内容', modelInputContent: [text('页面：编辑器'), picture(storedImage)] },
    ]
    const chunks = []
    for await (const chunk of adapter(false).stream(messages, options)) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ done: true, finishReason: 'stop' })
    const { input } = body()
    expect(input.filter(item => item.type === 'function_call_output').map(item => item.call_id)).toEqual(['read-42', 'browser-1'])
    expect(readable(input[4].output)).toContain('页面：编辑器')
    expect(JSON.stringify(input)).not.toMatch(/仅展示内容|input_image|base64|iVBORw0KGgo|R0lGODlh/)
  })

  it('keeps the exact original user and tool image bytes when vision is enabled', async () => {
    await adapter(true).complete([{ role: 'user', content: [picture(storedImage)] }, ...toolHistory], options)
    const { input } = body()
    expect(input[0].content).toContainEqual(expect.objectContaining({ type: 'input_image', image_url: storedImage }))
    expect(input[2]).toMatchObject({ type: 'function_call_output', call_id: 'read-42' })
    expect(input[2].output).toContainEqual(expect.objectContaining({ type: 'input_image', image_url: toolImage }))
  })

  it('sends an attachment reference already prepared for delegation even if the displayed message contains an image', async () => {
    await adapter(false).complete([{ role: 'user', content: [text('把照片改成线稿'), picture(storedImage)], modelInputContent: '把照片改成线稿，参考工作区文件 assets/original.gif' }], options)
    const { input } = body()
    expect(readable(input[0].content)).toBe('把照片改成线稿，参考工作区文件 assets/original.gif')
    expect(JSON.stringify(input)).not.toMatch(/input_image|base64|R0lGODlh/)
  })

  it('rejects a current visual request before transport even when a runtime message follows it', async () => {
    await expect(adapter(false).complete([{ role: 'user', content: [text('直接看图'), picture(storedImage)] }], options)).rejects.toThrow(/图片|视觉/)
    expect(transport).not.toHaveBeenCalled()
  })

  it('prices large Responses input_image base64 blocks by vision allowance instead of dense text tokens', async () => {
    // ~4 MiB raw PNG-prefixed base64 payload (~5.3M chars) would exceed a 64k window if counted as text.
    const pngHeaderB64 = 'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEAAQMAAABmvDol'
    const largeImageUrl = 'data:image/png;base64,' + pngHeaderB64 + 'A'.repeat(4 * 1024 * 1024)
    const messages: Message[] = [
      { role: 'user', content: [text('请查看两张原图'), picture(largeImageUrl)] },
      { role: 'assistant', content: '', toolCall },
      {
        role: 'tool',
        toolCallId: toolCall.id,
        content: JSON.stringify({
          path: 'assets/poster.png',
          filename: 'poster.png',
          mimeType: 'image/png',
          width: 256,
          height: 256,
          dataUrl: largeImageUrl,
        }),
      },
    ]
    const observedStarts: Array<{ estimatedInputTokens?: number }> = []
    await adapter(true).complete(messages, {
      ...options,
      contextWindow: 64_000,
      onRequestAttempt: event => {
        if (event.type === 'start') observedStarts.push(event)
      },
    })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(observedStarts).toHaveLength(1)
    expect(observedStarts[0].estimatedInputTokens).toBeLessThan(30_000)
  })
})
