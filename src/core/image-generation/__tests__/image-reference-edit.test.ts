import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import type { AgentContext } from '../../agent-context/types.js'
import { workspaceManager } from '../../../workspace/index.js'
import { generateImage } from '../client.js'
import { resolveImageInputs } from '../references.js'
import { ImageOutputVerificationError, verifyGeneratedImage } from '../verified-output.js'

const connection = { baseUrl: 'https://fixture.invalid/v1', model: 'image-fixture', apiKey: 'fixture-key' }
const image = (color: string) => { const c = createCanvas(12, 8); const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 12, 8); return c.toBuffer('image/png') }
const inputs = ['cat', 'bottle'].map((name, index) => ({ name: `${name}.png`, bytes: image(index ? 'blue' : 'red'), mimeType: 'image/png' as const }))
const output = image('green').toString('base64')
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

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

it('reports explicit HTTP 413 payload diagnostics with transport details for multipart and Responses without retrying', async () => {
  const multipartUpstream = vi.fn(async () =>
    new Response(JSON.stringify({ error: { message: 'body length limit exceeded (max 8MB)' } }), {
      status: 413,
      headers: { 'content-type': 'application/json' },
    }),
  )
  vi.stubGlobal('fetch', multipartUpstream)
  await expect(generateImage(connection, '合成参考图', undefined, inputs)).rejects.toThrow(
    /HTTP 413.*2 张参考图.*multipart 二进制.*未自动压缩或丢弃参考图.*body length limit exceeded/,
  )
  expect(multipartUpstream).toHaveBeenCalledTimes(1)

  const responsesUpstream = vi.fn(async () =>
    new Response('<html><body>413 Request Entity Too Large</body></html>', {
      status: 413,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
  )
  vi.stubGlobal('fetch', responsesUpstream)
  let responsesError = ''
  try {
    await generateImage({ ...connection, imageHostModel: 'chat-host' }, '合成参考图', undefined, inputs)
  } catch (err) {
    responsesError = err instanceof Error ? err.message : String(err)
  }
  expect(responsesError).toContain('HTTP 413')
  expect(responsesError).toContain('Responses JSON')
  expect(responsesError).toContain('/images/edits')
  expect(responsesError).not.toContain('<html>')
  expect(responsesUpstream).toHaveBeenCalledTimes(1)
})

it('distinguishes oversized reference dimensions from corrupt bytes and names the offending file', async () => {
  vi.stubEnv('AUTH_ENABLED', 'false')
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aether-ref-verify-')))
  try {
    // Minimal PNG header declaring 20000 x 1000 px (exceeds 16384 edge / 16.77M pixel limit).
    const fakeLargePng = Buffer.alloc(45)
    Buffer.from('89504e470d0a1a0a', 'hex').copy(fakeLargePng, 0)
    fakeLargePng.writeUInt32BE(13, 8)
    fakeLargePng.write('IHDR', 12, 'ascii')
    fakeLargePng.writeUInt32BE(20000, 16)
    fakeLargePng.writeUInt32BE(1000, 20)
    fs.writeFileSync(path.join(root, 'huge-dims.png'), fakeLargePng)

    // Valid PNG magic bytes but truncated/corrupt body.
    const corruptPng = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('corrupt-body')])
    fs.writeFileSync(path.join(root, 'broken.png'), corruptPng)

    await expect(verifyGeneratedImage(fakeLargePng, 'png')).rejects.toSatisfy(
      (err: unknown) => err instanceof ImageOutputVerificationError && err.reason === 'dimensions' && err.width === 20000 && err.height === 1000,
    )

    const ctx = {
      tenantId: 'ref-verify',
      sessionId: 'ref-verify-session',
      workspacePaths: [root],
      projectRoot: root,
      cwd: root,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext
    const snapshot = workspaceManager.getBindingSnapshot(ctx)

    await expect(resolveImageInputs(ctx, snapshot, undefined, false, undefined, ['huge-dims.png']))
      .rejects.toThrow(/参考图「huge-dims\.png」尺寸过大（20000×1000）/)
    await expect(resolveImageInputs(ctx, snapshot, undefined, false, undefined, ['broken.png']))
      .rejects.toThrow(/参考图「broken\.png」文件内容损坏或无法解码/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
