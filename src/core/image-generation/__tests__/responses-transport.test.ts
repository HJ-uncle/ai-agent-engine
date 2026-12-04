import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { generateImage } from '../client.js'
import { readResponsesImageStream } from '../responses.js'

const image = createCanvas(6, 4).toBuffer('image/png')
const connection = { model: 'gpt-image-2.6-flare', imageHostModel: 'fixture-host', baseUrl: 'https://fixture.invalid/proxy/v1', apiKey: 'image-account', extraHeaders: { 'x-account': 'studio' } }
const item = { id: 'ig_fixture', type: 'image_generation_call', status: 'completed', result: image.toString('base64') }
const response = (output: object[] = [item]) => ({ id: 'resp_fixture', status: 'completed', output })
const event = (type: string, payload: object) => 'event: ' + type + '\r\ndata: ' + JSON.stringify({ type, ...payload }) + '\r\n\r\n'
const done = event('response.output_item.done', { item }), complete = event('response.completed', { response: response() })
function stream(text: string) {
  const bytes = Buffer.from(text); let offset = 0
  return new Response(new ReadableStream({ pull(controller) { if (offset >= bytes.length) return controller.close(); controller.enqueue(bytes.subarray(offset, ++offset)) } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}
afterEach(() => vi.unstubAllGlobals())

describe('Responses image tool', () => {
  it.each(['sse', 'json', 'empty-terminal'] as const)('publishes only final pixels and sends the chosen tool and host exactly once (%s)', async wire => {
    const preview = event('response.image_generation_call.partial_image', { partial_image_b64: 'not-an-original' })
    const request = vi.fn(async () => wire === 'json' ? Response.json(response()) : stream(preview + done + (wire === 'sse' ? complete : event('response.completed', { response: response([]) }))))
    vi.stubGlobal('fetch', request)
    const original = await generateImage(connection, '一个蓝色灯塔'); expect(original.bytes).toEqual(image); expect(original.extension).toBe('png')
    expect(request).toHaveBeenCalledTimes(1)
    const [url, init] = (request.mock.calls as unknown as [string,RequestInit][])[0]
    expect(url).toBe(connection.baseUrl + '/responses'); expect(init.method).toBe('POST'); expect(init.redirect).toBe('error')
    const body = JSON.parse(String(init.body)); expect(body).toMatchObject({ model: 'fixture-host', input: [{ role: 'user', content: [{ type: 'input_text', text: '一个蓝色灯塔' }] }], tools: [{ type: 'image_generation', model: connection.model }], tool_choice: { type: 'image_generation' }, store: false, stream: true })
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer image-account'); expect(new Headers(init.headers).get('x-account')).toBe('studio')
  })
  it.each([
    ['truncated', () => stream(done + complete.slice(0, -4))], ['done without completion', () => stream(done + 'data: [DONE]\n\n')],
    ['partial only', () => stream(event('response.image_generation_call.partial_image', { partial_image_b64: item.result }) + event('response.completed', { response: response([]) }))],
    ['failed after a result', () => stream(done + event('response.failed', { response: { error: { message: 'PRIVATE_UPSTREAM_DETAIL' } } }))],
    ['incomplete', () => Response.json({ ...response(), status: 'incomplete' })], ['plain text', () => Response.json(response([{ type: 'message', content: 'PRIVATE_UPSTREAM_DETAIL' }]))],
    ['two calls', () => Response.json(response([item, { ...item, id: 'other' }]))], ['mismatched completion', () => stream(done + event('response.completed', { response: response([{ ...item, id: 'other' }]) }))],
    ['unfinished image', () => Response.json(response([{ ...item, status: 'generating' }]))],
    ['bad pixels', () => Response.json(response([{ ...item, result: Buffer.from('not an image').toString('base64') }]))],
    ['gateway rejection', () => new Response('PRIVATE_UPSTREAM_DETAIL', { status: 404 })],
  ] as const)('does not deliver, retry or echo private gateway data for %s', async (_description, reply) => {
    const request = vi.fn(async () => reply()); vi.stubGlobal('fetch', request)
    await expect(generateImage(connection, 'draw')).rejects.toMatchObject({ code: 'IMAGE_GENERATION_FAILED', message: expect.not.stringContaining('PRIVATE_UPSTREAM_DETAIL') }); expect(request).toHaveBeenCalledTimes(1)
  })
  it('bounds advertised and streamed bodies, propagates cancellation, and rejects a self-host before calling', async () => {
    const rejected = new Response(new Uint8Array(1), { headers: { 'content-length': '999999999' } })
    await expect(readResponsesImageStream(rejected)).rejects.toThrow(/大小上限/)
    const request = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))); vi.stubGlobal('fetch', request)
    const control = new AbortController(), failure = generateImage(connection, 'draw', control.signal); control.abort(new Error('cancelled fixture')); await expect(failure).rejects.toThrow('cancelled fixture')
    await expect(generateImage({ ...connection, imageHostModel: connection.model }, 'draw')).rejects.toThrow(/不能是图像模型自身/); expect(request).toHaveBeenCalledTimes(1)
  })
})
