import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { generateImage } from '../client.js'

const connection = { baseUrl: 'https://fixture.invalid/v1', model: 'image-fixture', apiKey: 'fixture-key' }
const image = (color: string) => { const c = createCanvas(12, 8); const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 12, 8); return c.toBuffer('image/png') }
const inputs = ['cat', 'bottle'].map((name, index) => ({ name: `${name}.png`, bytes: image(index ? 'blue' : 'red'), mimeType: 'image/png' as const }))
const output = image('green').toString('base64')
afterEach(() => vi.unstubAllGlobals())

it('edits with the exact original pixels in order and does not send local filenames to the gateway', async () => {
  const upstream = vi.fn(async (_target: string, _init: RequestInit) => Response.json({ data: [{ b64_json: output }] }))
  vi.stubGlobal('fetch', upstream)
  const result = await generateImage(connection, '把瓶子放到猫旁边', undefined, inputs)
  expect(upstream).toHaveBeenCalledTimes(1)
  const [url, init] = upstream.mock.calls[0]; expect(url).toBe(connection.baseUrl + '/images/edits')
  const form = init.body as FormData; expect(form.get('model')).toBe(connection.model); expect(form.get('prompt')).toBe('把瓶子放到猫旁边')
  const files = form.getAll('image[]') as File[]
  expect(files).toHaveLength(2); expect(await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer())))).toEqual(inputs.map(input => input.bytes))
  expect(files.map(f => f.name)).toEqual(['reference-1.png', 'reference-2.png']); expect(new Headers(init.headers).has('content-type')).toBe(false)
  expect(result.bytes.toString('base64')).toBe(output)
})
it('passes a real image part to a Responses host and preserves its selected image model', async () => {
  const upstream = vi.fn(async (_target: string, _init: RequestInit) => Response.json({ status: 'completed', output: [{ type: 'image_generation_call', status: 'completed', result: output }] }))
  vi.stubGlobal('fetch', upstream); await generateImage({ ...connection, imageHostModel: 'chat-host' }, '鱼换成乌龟', undefined, [inputs[0]])
  expect(upstream).toHaveBeenCalledTimes(1); const [url, init] = upstream.mock.calls[0]; expect(url).toBe(connection.baseUrl + '/responses')
  const body = JSON.parse(String(init.body)); expect(body.model).toBe('chat-host'); expect(body.tools[0]).toMatchObject({ model: connection.model, action: 'edit' })
  expect(body.input[0].content).toContainEqual(expect.objectContaining({ type: 'input_image', image_url: 'data:image/png;base64,' + inputs[0].bytes.toString('base64') }))
})
it('does not retry a rejected edit as a new generation', async () => {
  const upstream = vi.fn(async () => new Response(null, { status: 404 })); vi.stubGlobal('fetch', upstream)
  await expect(generateImage(connection, '移动瓶子', undefined, inputs)).rejects.toThrow(/编辑|参考图/); expect(upstream).toHaveBeenCalledTimes(1)
})
