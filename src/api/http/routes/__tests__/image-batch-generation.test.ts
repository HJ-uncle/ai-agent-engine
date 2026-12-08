import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createCanvas } from '@napi-rs/canvas'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyMultipart from '@fastify/multipart'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'
import type { FinalResult } from '../../../../core/final-result.js'

vi.hoisted(() => {
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/image-batch/test-profile'
  process.env.ENCRYPTION_KEY = 'ad'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})
const root = path.resolve('.e2e-tmp/image-batch/engine-integration')
let fixture: string, project: string, base: string, app: FastifyInstance, upstream: Server
type Scenario =
  'independent' | 'sequence' | 'plan' | 'four' | 'fail-second' | 'plan-four' | 'long-batch' | 'cancel-mid-batch' | 'direct' | 'duplicate' | 'failed-retry'
let scenario: Scenario = 'independent'
let onSecondFrameEnter: (() => void) | undefined
let releaseSecondFrame: (() => void) | undefined
let secondFrameGate: Promise<void> | undefined
const calls: { url: string; args?: string }[] = []
const receivedReferences: Buffer[][] = []
// Small distinguishable silhouettes let us check both original byte order and that the rendered edit is a new asset.
function sampleImage(kind: 'cat' | 'bottle' | 'merged'): Buffer {
  const c = createCanvas(32, 20),
    g = c.getContext('2d')
  if (kind !== 'bottle') {
    g.fillStyle = '#aa6833'
    g.beginPath()
    g.moveTo(2, 3)
    g.lineTo(7, 6)
    g.lineTo(11, 6)
    g.lineTo(16, 3)
    g.lineTo(16, 14)
    g.quadraticCurveTo(9, 20, 2, 14)
    g.closePath()
    g.fill()
  }
  if (kind !== 'cat') {
    g.fillStyle = '#208a93'
    g.fillRect(23, 2, 4, 5)
    g.fillRect(21, 7, 8, 10)
  }
  return c.toBuffer('image/png')
}
const cat = sampleImage('cat'),
  bottle = sampleImage('bottle'),
  merged = sampleImage('merged')
async function setup(backend: string) {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  project = path.join(fixture, 'project')
  fs.mkdirSync(project)
  scenario = 'independent'
  onSecondFrameEnter = undefined
  releaseSecondFrame = undefined
  secondFrameGate = undefined
  calls.length = 0
  receivedReferences.length = 0
  upstream = createServer(async (req, res) => {
    const url = req.url ?? '',
      chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks)
    if (url === '/image/images/edits') {
      const type = req.headers['content-type'] ?? ''
      const form = await new Response(new Uint8Array(raw), { headers: { 'Content-Type': type } }).formData()
      const files = [...form.getAll('image'), ...form.getAll('image[]')]
      receivedReferences.push(
        await Promise.all(
          files.map(async (file) =>
            typeof file === 'string' ? Buffer.alloc(0) : Buffer.from(await file.arrayBuffer())
          )
        )
      )
      calls.push({ url, args: String(form.get('prompt')) })
      const imageCount = calls.filter((c) => c.url.startsWith('/image/')).length
      if (scenario === 'cancel-mid-batch' && imageCount === 2 && secondFrameGate) {
        onSecondFrameEnter?.()
        await secondFrameGate
      }
      res
        .writeHead(scenario === 'fail-second' && imageCount === 2 ? 503 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ b64_json: (imageCount === 2 ? merged : bottle).toString('base64') }] }))
      return
    }
    const body = JSON.parse(raw.toString() || '{}')
    calls.push({ url, args: body.prompt })
    if (url === '/image/images/generations') {
      res
        .writeHead(scenario === 'failed-retry' ? 503 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ b64_json: cat.toString('base64') }] }))
      return
    }
    if (url !== '/chat/chat/completions') {
      res.writeHead(400).end()
      return
    }
    const previous = body.messages.filter((m: { role: string }) => m.role === 'tool').length
    const seq = ['老人弯腰放下可乐', '老人直起身走过来', '老人停在镜头前', '老人挥手告别第四帧']
    const retry = scenario === 'duplicate' || scenario === 'failed-retry'
    const count = scenario === 'four' ? 4 : scenario === 'sequence' ? 3 : retry ? 2 : 1
    const args =
      scenario === 'long-batch'
        ? {
            frames: Array.from({ length: 20 }, (_, i) => ({ prompt: `长分镜第 ${i + 1} 帧`, useLastImage: i > 0 })),
            onlyRequestedDeliverable: true
          }
        : scenario === 'plan' || scenario === 'independent' || scenario === 'fail-second' || scenario === 'plan-four' || scenario === 'cancel-mid-batch'
          ? {
              frames: seq
                .slice(0, scenario === 'plan-four' || scenario === 'cancel-mid-batch' ? 4 : 3)
                .map((prompt, i) => ({ prompt, useLastImage: i > 0 && scenario !== 'independent' })),
              onlyRequestedDeliverable: true
            }
          : { prompt: seq[retry ? 0 : previous], useLastImage: !retry && previous > 0 }
    const delta =
      previous < count
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'image-' + previous,
                type: 'function',
                function: { name: 'generate_image', arguments: JSON.stringify(args) }
              }
            ]
          }
        : { role: 'assistant', content: '已处理。' }
    const chunk = {
      id: 'chat',
      choices: [{ index: 0, delta, finish_reason: previous < count ? 'tool_calls' : 'stop' }]
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>((ok, err) => upstream.once('error', err).listen(0, '127.0.0.1', ok))
  const addr = upstream.address()
  if (!addr || typeof addr === 'string') throw new Error('invalid loopback')
  base = `http://127.0.0.1:${addr.port}`
  for (const [k, v] of Object.entries({
    AETHER_GLOBAL_DIR: fixture,
    DATA_DIR: path.join(fixture, 'engine.db'),
    AETHER_ASSOCIATED_DB: path.join(fixture, 'model.db'),
    AETHER_SQLITE_SCHEMA: 'full',
    AUTH_ENABLED: 'false',
    AETHER_DESKTOP_OWNED: '1',
    AETHER_ENGINE_HOST: '127.0.0.1',
    WORKSPACE_ROOT: path.join(fixture, 'scratch'),
    AETHER_ALLOWED_WORKSPACE_ROOTS: root,
    AETHER_WORKSPACE_BINDINGS_FILE: path.join(fixture, 'bindings.json'),
    SKILLS_ROOT: path.join(fixture, 'skills'),
    MCP_CONFIG_PATH: path.join(fixture, 'mcp.json'),
    AETHER_MODEL_STORE: backend,
    AETHER_CONFIG_STORE: 'sqlite',
    DEFAULT_SECURITY_MODE: 'standard',
    MEMORY_DB_PATH: path.join(fixture, 'memory.db'),
    HISTORY_BACKEND: 'jsonl',
    ENABLE_LONG_TERM_MEMORY: 'false',
    OSM_MODE: 'off',
    QA_LOG_ENABLED: 'false',
    OPENAI_API_KEY: 'fixture-fallback-disabled',
    OPENAI_BASE_URL: base + '/wrong',
    LLM_PROVIDER: 'openai',
    LLM_PRIMARY_MODEL: 'unused-model',
    LLM_FALLBACK_MODEL: '',
    LLM_SUMMARIZE_MODEL: ''
  }))
    vi.stubEnv(k, v)
  await initDb()
  app = Fastify({ logger: false, ajv: { customOptions: { allowUnionTypes: true } } })
  app.addHook('onRequest', async (_request, reply) => {
    reply.raw.setTimeout = () => reply.raw
  })
  await app.register(fastifyMultipart)
  await app.register((await import('../workspace.js')).workspaceRoutes)
  await app.register(modelsRoutes)
  await app.register(modelGatewayRoutes)
  await app.register((await import('../chat.js')).chatRoutes)
  await app.register((await import('../conversation.js')).conversationRoutes)
}
afterEach(async () => {
  const { activeStreams } = await import('../../../../core/stream-pipeline/stream-bus.js')
  for (const [key, stream] of activeStreams) {
    if (stream.disconnectTimeout) clearTimeout(stream.disconnectTimeout)
    await stream.endOrdered()
    activeStreams.delete(key)
  }
  await (await import('../../../../storage/memory/db.js')).closeMemoryDb()
  await app?.close()
  await closeDb()
  if (upstream) {
    upstream.closeAllConnections()
    await new Promise<void>((ok) => upstream.close(() => ok()))
  }
  vi.unstubAllEnvs()
  if (fixture && fs.existsSync(fixture)) {
    if (
      fs.lstatSync(fixture).isSymbolicLink() ||
      path.dirname(fs.realpathSync(fixture)) !== fs.realpathSync(root) ||
      !path.basename(fixture).startsWith('case-')
    )
      throw new Error('Unexpected fixture path')
    fs.rmSync(fixture, { recursive: true, maxRetries: 8, retryDelay: 50 })
  }
})
async function catalog() {
  const save = async (modelId: string, kind: string, token: string, suffix: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        modelId,
        modelKind: kind,
        provider: 'custom',
        apiFormat: 'openai',
        baseUrl: base + suffix,
        apiKey: token
      }
    })
    expect(res.statusCode, res.body).toBe(200)
    const id = res.json().data.id as string
    expect(
      (await app.inject({ method: 'PUT', url: '/api/v1/models/' + id, payload: { isEnabled: true } })).statusCode
    ).toBe(200)
    return id
  }
  const chat = await save('regular-text', 'chat', 'fixture-ordinary-key', '/chat')
  const imported = await app.inject({
    method: 'POST',
    url: '/api/v1/model-gateways/import',
    payload: {
      document: {
        kind: 'aether-model-gateways',
        schemaVersion: 1,
        gateways: [
          {
            key: 'selected',
            name: 'selected',
            baseUrl: base + '/image',
            allowInsecureHttp: true,
            apiFormat: 'openai-responses',
            auth: { type: 'bearer', requiredHeaders: ['x-channel'] },
            models: [{ modelId: 'shared-image-slug', modelKind: 'image' }]
          }
        ]
      },
      credentials: { selected: { apiKey: 'fixture-image-key', extraHeaders: { 'x-channel': 'images' } } }
    }
  })
  expect(imported.statusCode, imported.body).toBe(200)
  return { chat, image: imported.json().data.models[0].id as string }
}
async function conversation(
  sessionId: string,
  model: string,
  imageGenerationModelRef?: string,
  others: Record<string, unknown> = {}
) {
  const response = await app.inject({
    method: 'POST',
    url: '/chat',
    payload: {
      message: '生成一张小猫钓鱼图',
      sessionId,
      model,
      imageGenerationModelRef,
      workspacePaths: [project],
      memoryScope: 'off',
      mcpServers: [],
      thinkingMode: false,
      ...others
    }
  })
  expect(response.statusCode, response.body).toBe(200)
  const snapshot = await app.inject('/chat/snapshot?sessionId=' + sessionId)
  expect(snapshot.statusCode, snapshot.body).toBe(200)
  return { raw: response.body, data: snapshot.json().data }
}
describe('one-turn image batches with actual providers and durable history', () => {
  beforeEach(async () => setup('sqlite'), 60000)
  it('executes three distinct sequential calls and sends the preceding frame on the actual edits wire', async () => {
    scenario = 'sequence'
    const { chat, image } = await catalog()
    const { data } = await conversation('same-turn-sequence', chat, image, {
      message: '生成老人在栈桥边放下可乐，走过来，停住，三个连续画面'
    })
    expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.args)).toEqual([
      '老人弯腰放下可乐',
      '老人直起身走过来',
      '老人停在镜头前'
    ])
    expect(receivedReferences).toEqual([[cat], [merged]])
    expect(data.run.status).toBe('succeeded')
    const result = data.history
      .flatMap((m: { metadata?: { finalResult?: FinalResult } }) =>
        m.metadata?.finalResult ? [m.metadata.finalResult] : []
      )
      .at(-1) as FinalResult
    expect(result.items).toHaveLength(3)
    expect(result.imageModel).toEqual({ modelId: 'shared-image-slug' })
    expect(result.items.map((item) => item.imageFrame?.prompt)).toEqual([
      '老人弯腰放下可乐',
      '老人直起身走过来',
      '老人停在镜头前'
    ])
    expect(result.items.map((item) => item.imageFrame?.durationMs)).toEqual([
      expect.any(Number), expect.any(Number), expect.any(Number)
    ])
    for (const item of result.items) expect(item.imageFrame!.durationMs!).toBeGreaterThan(0)
    const frame3 = result.items[2].imageFrame!
    expect(result.imageInputs?.find((x) => x.assetId === frame3.inputAssetIds[0])?.sourceImage).toEqual({
      runId: result.runId,
      assetId: result.items[1].assetId
    })
  }, 60000)
  it.each(['plan', 'four', 'fail-second', 'plan-four'] as const)(
    'whole plan reservations, batches beyond three, and partial failure (%s)',
    async (mode) => {
      scenario = mode
      const { chat, image } = await catalog()
      const { data } = await conversation('case-' + mode, chat, image, { message: '请生成连续的分镜画面' })
      const requested = calls.filter((c) => c.url.startsWith('/image/'))
      const expectedTotal = mode === 'four' || mode === 'plan-four' ? 4 : 3
      expect(requested).toHaveLength(mode === 'fail-second' ? 2 : expectedTotal)
      const result = data.history
        .flatMap((m: { metadata?: { finalResult?: FinalResult } }) =>
          m.metadata?.finalResult ? [m.metadata.finalResult] : []
        )
        .at(-1) as FinalResult
      expect(result.items.length).toBe(mode === 'fail-second' ? 1 : expectedTotal)
      expect(data.run.imageBatch.frames.map((f: { state: string }) => f.state)).toEqual(
        mode === 'fail-second' ? ['succeeded', 'failed', 'skipped'] : Array(expectedTotal).fill('succeeded')
      )
      if (mode === 'plan') expect(receivedReferences).toEqual([[cat], [merged]])
      if (mode === 'four' || mode === 'plan-four') expect(receivedReferences).toEqual([[cat], [merged], [bottle]])
    },
    60000
  )
  it('supports long multi-frame delegated batches in one turn and keeps bounded tool summary with full durable results', async () => {
    scenario = 'long-batch'
    const { chat, image } = await catalog()
    const { data } = await conversation('long-batch-20', chat, image, { message: '请按剧情把 20 帧全部分镜连续出图' })
    const requested = calls.filter((c) => c.url.startsWith('/image/'))
    expect(requested).toHaveLength(20)
    expect(data.run.status).toBe('succeeded')
    expect(data.run.imageBatch.frames).toHaveLength(20)
    expect(data.run.imageBatch.frames.every((f: { state: string }) => f.state === 'succeeded')).toBe(true)
    const result = data.history
      .flatMap((m: { metadata?: { finalResult?: FinalResult } }) =>
        m.metadata?.finalResult ? [m.metadata.finalResult] : []
      )
      .at(-1) as FinalResult
    expect(result.items).toHaveLength(20)
    expect(result.items[19].imageFrame?.index).toBe(20)
  }, 60000)
  it('mid-batch cancel stops remaining frames while preserving already saved deliverables', async () => {
    scenario = 'cancel-mid-batch'
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    onSecondFrameEnter = markEntered
    secondFrameGate = new Promise<void>((resolve) => {
      releaseSecondFrame = resolve
    })
    const { chat, image } = await catalog()
    const chatRequest = app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '请按顺序生成四帧连贯画面',
        sessionId: 'cancel-mid-batch',
        model: chat,
        imageGenerationModelRef: image,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false
      }
    })
    await entered
    const cancelRes = await app.inject({
      method: 'POST',
      url: '/chat/cancel',
      payload: { sessionId: 'cancel-mid-batch' }
    })
    expect(cancelRes.statusCode, cancelRes.body).toBe(200)
    releaseSecondFrame?.()
    await chatRequest
    const snapshot = await app.inject('/chat/snapshot?sessionId=cancel-mid-batch')
    expect(snapshot.statusCode, snapshot.body).toBe(200)
    const data = snapshot.json().data
    expect(calls.filter((c) => c.url.startsWith('/image/'))).toHaveLength(2)
    expect(data.run.status).toBe('cancelled')
    expect(data.run.imageBatch.frames.map((f: { state: string }) => f.state)).toEqual([
      'succeeded',
      'cancelled',
      'skipped',
      'skipped'
    ])
    const result = data.history
      .flatMap((m: { metadata?: { finalResult?: FinalResult } }) =>
        m.metadata?.finalResult ? [m.metadata.finalResult] : []
      )
      .at(-1) as FinalResult
    expect(result.items).toHaveLength(1)
    expect(result.items[0].imageFrame?.index).toBe(1)
  }, 60000)
  it('direct image model executes explicit count > 3, expands numbered storyboards for all frames, and clarifies when count/list is missing', async () => {
    scenario = 'direct'
    const { image } = await catalog()
    const direct = { modelRef: image, requiredModelKind: 'image' }
    const explicit = await conversation('direct-four', 'shared-image-slug', undefined, {
      ...direct,
      message: '画四张不同姿势的小猫',
      imageBatch: { count: 4, mode: 'independent' }
    })
    expect(calls.filter((c) => c.url.startsWith('/image/'))).toHaveLength(4)
    expect(explicit.data.run.imageBatch.frames).toHaveLength(4)

    calls.length = 0
    receivedReferences.length = 0
    const storyboard = await conversation('direct-storyboard-all', 'shared-image-slug', undefined, {
      ...direct,
      message: [
        '按剧情把全部分镜都出出来：',
        '第1帧：雨夜街头主角撑伞出场',
        '第2帧：主角停在便利店门口',
        '第3帧：推门进入温暖灯光下',
        '第4帧：拿起货架上的热饮',
        '第5帧：转身看向窗外雨幕'
      ].join('\n')
    })
    expect(calls.filter((c) => c.url.startsWith('/image/'))).toHaveLength(5)
    expect(receivedReferences).toHaveLength(4)
    expect(storyboard.data.run.imageBatch.frames.map((f: { state: string }) => f.state)).toEqual(
      Array(5).fill('succeeded')
    )

    calls.length = 0
    const unclear = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '按照剧情把全部分镜都出出来',
        sessionId: 'direct-storyboard-unclear',
        model: 'shared-image-slug',
        modelRef: image,
        requiredModelKind: 'image',
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false
      }
    })
    expect(unclear.statusCode).toBe(400)
    expect(calls.filter((c) => c.url.startsWith('/image/'))).toHaveLength(0)
  }, 60000)
  it('direct image model without a planner derives two explicit action frames and sends the first original into the second request', async () => {
    scenario = 'direct'
    const { image } = await catalog()
    const { data } = await conversation('direct-sequence', 'shared-image-slug', undefined, {
      modelRef: image,
      requiredModelKind: 'image',
      message: '再出两个连贯动作的画面：老人把可乐放下，然后走过来。'
    })
    expect(calls.filter((c) => c.url.startsWith('/image/'))).toHaveLength(2)
    expect(calls.some((c) => c.url.includes('/chat/'))).toBe(false)
    expect(receivedReferences).toEqual([[cat]])
    expect(data.run.imageBatch.frames.map((f: { state: string }) => f.state)).toEqual(['succeeded', 'succeeded'])
    const directResult = data.history
      .flatMap((m: { metadata?: { finalResult?: FinalResult } }) =>
        m.metadata?.finalResult ? [m.metadata.finalResult] : []
      )
      .at(-1) as FinalResult
    expect(directResult.imageModel).toEqual({ modelId: 'shared-image-slug' })
  }, 60000)
  it.each(['duplicate', 'failed-retry'] as const)(
    'never purchases a replay of the same plan under another call ID (%s)',
    async (mode) => {
      scenario = mode
      const { chat, image } = await catalog()
      const { data } = await conversation('dedupe-' + mode, chat, image)
      expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.args)).toEqual(['老人弯腰放下可乐'])
      expect(data.run.imageBatch.frames.map((f: { state: string }) => f.state)).toEqual([
        mode === 'duplicate' ? 'succeeded' : 'failed'
      ])
    }
  )
  it('independent batch generates three images without injecting other outputs as references', async () => {
    scenario = 'independent'
    const { chat, image } = await catalog()
    const { data } = await conversation('independent', chat, image, { message: '给我三张独立图' })
    expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.url)).toEqual(
      Array(3).fill('/image/images/generations')
    )
    expect(receivedReferences).toEqual([])
    expect(data.run.imageBatch.frames).toHaveLength(3)
    expect(
      data.history
        .flatMap((m: { metadata?: { finalResult?: FinalResult } }) => m.metadata?.finalResult?.items ?? [])
        .map((f: FinalResult['items'][number]) => f.imageFrame?.inputAssetIds)
    ).toEqual([[], [], []])
  })
  it('direct continuation takes the prior result only when asked; later frames take the immediate prior output', async () => {
    scenario = 'direct'
    const { image } = await catalog()
    const direct = { modelRef: image, requiredModelKind: 'image' }
    const name = 'explicit-previous-source'
    const first = await conversation(name, 'shared-image-slug', undefined, { ...direct, message: '画一个老人喝可乐' })
    const runOne = first.data.run.runId
    calls.length = 0
    receivedReferences.length = 0
    const next = await conversation(name, 'shared-image-slug', undefined, {
      ...direct,
      message: '参考上一张原图，再出两个连贯动作的画面：老人把可乐放下，然后走过来。'
    })
    expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.url)).toEqual(
      Array(2).fill('/image/images/edits')
    )
    expect(receivedReferences).toEqual([[cat], [bottle]])
    const result = next.data.history
      .filter(
        (m: { metadata?: { finalResult?: FinalResult } }) => m.metadata?.finalResult?.runId === next.data.run.runId
      )
      .at(-1).metadata.finalResult as FinalResult
    expect(
      result.items.map(
        (item) =>
          result.imageInputs?.find((src) => src.assetId === item.imageFrame?.inputAssetIds[0])?.sourceImage?.runId
      )
    ).toEqual([runOne, result.runId])
    expect(result.items.map((item) => item.imageFrame?.prompt)).toEqual(
      calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.args)
    )
    calls.length = 0
    receivedReferences.length = 0
    await conversation(name, 'shared-image-slug', undefined, { ...direct, message: '画两张新的小猫图片' })
    expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.url)).toEqual(
      Array(2).fill('/image/images/generations')
    )
    expect(receivedReferences).toEqual([])
  }, 60000)
  it('direct explicit count honors four selected originals first, then sends only the actual previous frame', async () => {
    scenario = 'direct'
    const { image } = await catalog()
    const inputs = [cat, bottle, merged, cat]
    const attachments = inputs.map((bytes, i) => {
      const name = 'source-' + i + '.png'
      fs.writeFileSync(path.join(project, name), bytes)
      return { name, type: 'image/png', attachmentId: 'upload-'+i, displayName:'相同名字.png' }
    })
    const { data } = await conversation('direct-4-inputs', 'shared-image-slug', undefined, {
      modelRef: image,
      requiredModelKind: 'image',
      message: '老人把可乐放下，然后向前走。',
      imageBatch: { count: 2, mode: 'sequence' },
      attachments
    })
    expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.url)).toEqual(
      Array(2).fill('/image/images/edits')
    )
    expect(receivedReferences).toEqual([inputs, [bottle]])
    const delivery=data.history.find((m:{metadata?:{finalResult?:FinalResult}})=>m.metadata?.finalResult)?.metadata.finalResult as FinalResult
    expect(data.history.find((m:{role:string})=>m.role==='user')?.id).toBe(data.run.userMessageId)
    expect(delivery.imageInputs?.map(input=>input.sourceAttachment)).toEqual([...attachments.map(a=>({messageId:data.run.userMessageId,attachmentId:a.attachmentId})),undefined])
    expect(data.run.imageBatch.frames.map((f: { state: string }) => f.state)).toEqual(['succeeded', 'succeeded'])
  }, 60000)
  it('reuses one bound source for independent siblings and rejects duplicate upload IDs as ambiguous',async()=>{
    scenario='direct';const {image}=await catalog();const common={modelRef:image,requiredModelKind:'image'};fs.writeFileSync(path.join(project,'a.png'),cat);fs.writeFileSync(path.join(project,'b.png'),cat)
    const src={name:'a.png',displayName:'same.png',type:'image/png',attachmentId:'from-upload'}
    const siblings=await conversation('siblings','shared-image-slug',undefined,{...common,message:'画两张不同的小猫图',attachments:[src]})
    const chosen=siblings.data.history.find((m:{metadata?:{finalResult?:FinalResult}})=>m.metadata?.finalResult).metadata.finalResult as FinalResult
    expect(chosen.imageInputs).toHaveLength(1);expect(chosen.imageInputs![0].sourceAttachment).toEqual({messageId:siblings.data.run.userMessageId,attachmentId:src.attachmentId});expect(chosen.items.map(f=>f.imageFrame?.inputAssetIds)).toEqual(chosen.items.map(()=>[chosen.imageInputs![0].assetId]))
    const ambiguous=await conversation('ambiguous','shared-image-slug',undefined,{...common,message:'画一张猫',attachments:[src,{...src,name:'b.png'}]})
    const collision=ambiguous.data.history.find((m:{metadata?:{finalResult?:FinalResult}})=>m.metadata?.finalResult).metadata.finalResult as FinalResult
    expect(collision.imageInputs?.map(i=>i.sourceAttachment)).toEqual([undefined,undefined]);expect(collision.items[0].imageFrame?.inputAssetIds).toHaveLength(2)
  },60000)
  it('explicit imageEditBase pins frame 1 over previous-turn wording while keeping sequential frame 2 chained to frame 1', async () => {
    scenario = 'direct'
    const { image } = await catalog()
    const direct = { modelRef: image, requiredModelKind: 'image' }
    const name = 'explicit-base-sequence'
    await conversation(name, 'shared-image-slug', undefined, { ...direct, message: '第一轮画猫' })
    await conversation(name, 'shared-image-slug', undefined, { ...direct, message: '第二轮画瓶子' })
    fs.writeFileSync(path.join(project, 'base-cat.png'), cat)
    fs.writeFileSync(path.join(project, 'extra-merged.png'), merged)
    const base = { attachmentId: 'att-base-cat', sha256: createHash('sha256').update(cat).digest('hex') }
    calls.length = 0
    receivedReferences.length = 0
    const next = await conversation(name, 'shared-image-slug', undefined, {
      ...direct,
      message: '参考上一张原图，再出两个连贯动作的画面：先抬头，再走向镜头。',
      attachments: [
        { name: 'extra-merged.png', type: 'image/png', attachmentId: 'att-extra' },
        { name: 'base-cat.png', type: 'image/png', attachmentId: 'att-base-cat' }
      ],
      imageEditBase: base
    })
    expect(calls.filter((c) => c.url.startsWith('/image/')).map((c) => c.url)).toEqual(
      Array(2).fill('/image/images/edits')
    )
    expect(receivedReferences).toEqual([[cat, merged], [bottle]])
    const userRow = next.data.history.find((m: { id: string }) => m.id === next.data.run.userMessageId)
    expect(userRow?.metadata?.imageEditBase).toEqual(base)
  }, 60000)
})
