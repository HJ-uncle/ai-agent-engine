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
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/vision-ref-paths/test-profile'
  process.env.ENCRYPTION_KEY = 'ae'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})

const root = path.resolve('.e2e-tmp/vision-ref-paths/engine-integration')
let fixture: string
let project: string
let base: string
let app: FastifyInstance
let upstream: Server

type Scenario =
  | 'read-then-answer'
  | 'plain-answer'
  | 'pin-sheet-sequence'
  | 'bind-historical-output'
  | 'edit-base-with-ref-paths'
  | 'reject-outside-path'
  | 'distinct-ref-path-plans'

let scenario: Scenario = 'read-then-answer'
let targetHistoricalPath = ''
let outsideFilePath = ''
const chatWires: string[] = []
const imageCalls: Array<{ url: string; prompt?: string; refs: Buffer[] }> = []

function makeSamplePng(color: string, marker: number): Buffer {
  const canvas = createCanvas(24, 16)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 24, 16)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(marker, 4, 4, 4)
  return canvas.toBuffer('image/png')
}

const sheetPng = makeSamplePng('#cc5533', 2)
const frame1Png = makeSamplePng('#3388cc', 6)
const frame2Png = makeSamplePng('#33aa66', 10)
const extraPng = makeSamplePng('#8844aa', 14)

const hasInlinePixels = (wire: string): boolean =>
  /"image_url"\s*:|"type"\s*:\s*"image_url"|data:image\//i.test(wire) ||
  [sheetPng, frame1Png, frame2Png, extraPng].some((img) => wire.includes(img.toString('base64')))

async function setup() {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  project = path.join(fixture, 'project')
  fs.mkdirSync(project)
  outsideFilePath = path.join(fixture, 'outside.png')
  fs.writeFileSync(outsideFilePath, extraPng)

  scenario = 'read-then-answer'
  targetHistoricalPath = ''
  chatWires.length = 0
  imageCalls.length = 0

  upstream = createServer(async (req, res) => {
    const url = req.url ?? ''
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks)

    if (url === '/image/images/edits') {
      const form = await new Response(new Uint8Array(raw), {
        headers: { 'Content-Type': req.headers['content-type'] ?? '' }
      }).formData()
      const files = [...form.getAll('image'), ...form.getAll('image[]')]
      const refs = await Promise.all(
        files.map(async (f) => (typeof f === 'string' ? Buffer.alloc(0) : Buffer.from(await f.arrayBuffer())))
      )
      imageCalls.push({ url, prompt: String(form.get('prompt')), refs })
      const out = imageCalls.length === 1 ? frame1Png : frame2Png
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ b64_json: out.toString('base64') }] }))
      return
    }

    const body = JSON.parse(raw.toString() || '{}')
    if (url === '/image/images/generations') {
      imageCalls.push({ url, prompt: body.prompt, refs: [] })
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ b64_json: frame1Png.toString('base64') }] }))
      return
    }

    if (url !== '/chat/chat/completions') {
      res.writeHead(400).end()
      return
    }

    const wire = JSON.stringify(body.messages)
    chatWires.push(wire)
    const requestIndex = chatWires.length - 1

    let delta: Record<string, unknown> = { role: 'assistant', content: '已完成处理。' }
    let finishReason = 'stop'

    if (scenario === 'read-then-answer') {
      if (requestIndex === 0) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'read-sheet-1',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: '.ae/attachments/sheet.png' }) }
            }
          ]
        }
        finishReason = 'tool_calls'
      } else if (requestIndex === 1) {
        delta = { role: 'assistant', content: '我已经看清三视图中的红衣主角细节。' }
      }
    } else if (scenario === 'pin-sheet-sequence') {
      if (requestIndex === 0) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'gen-seq-1',
              type: 'function',
              function: {
                name: 'generate_image',
                arguments: JSON.stringify({
                  frames: [
                    { prompt: '主角拿起钓竿', referencePaths: ['.ae/attachments/sheet.png'] },
                    { prompt: '主角甩竿钓鱼', useLastImage: true, referencePaths: ['.ae/attachments/sheet.png'] }
                  ],
                  onlyRequestedDeliverable: true
                })
              }
            }
          ]
        }
        finishReason = 'tool_calls'
      }
    } else if (scenario === 'bind-historical-output') {
      if (requestIndex === 0) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'gen-hist-1',
              type: 'function',
              function: {
                name: 'generate_image',
                arguments: JSON.stringify({
                  prompt: '沿用历史生成图与三视图再画一帧',
                  referencePaths: [targetHistoricalPath, '.ae/attachments/sheet.png'],
                  onlyRequestedDeliverable: true
                })
              }
            }
          ]
        }
        finishReason = 'tool_calls'
      }
    } else if (scenario === 'edit-base-with-ref-paths') {
      if (requestIndex === 0) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'gen-base-1',
              type: 'function',
              function: {
                name: 'generate_image',
                arguments: JSON.stringify({
                  prompt: '底图优先并附带额外工作区参考图',
                  useLastImage: true,
                  referencePaths: ['extra.png', 'base.png'],
                  onlyRequestedDeliverable: true
                })
              }
            }
          ]
        }
        finishReason = 'tool_calls'
      }
    } else if (scenario === 'reject-outside-path') {
      if (requestIndex === 0) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'gen-outside-1',
              type: 'function',
              function: {
                name: 'generate_image',
                arguments: JSON.stringify({
                  prompt: '尝试越界读取外部文件',
                  referencePaths: ['../outside.png']
                })
              }
            }
          ]
        }
        finishReason = 'tool_calls'
      }
    } else if (scenario === 'distinct-ref-path-plans') {
      if (requestIndex === 0) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'gen-distinct-1',
              type: 'function',
              function: {
                name: 'generate_image',
                arguments: JSON.stringify({
                  prompt: '相同提示词不同参考图',
                  referencePaths: ['.ae/attachments/sheet.png']
                })
              }
            }
          ]
        }
        finishReason = 'tool_calls'
      } else if (requestIndex === 1) {
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'gen-distinct-2',
              type: 'function',
              function: {
                name: 'generate_image',
                arguments: JSON.stringify({
                  prompt: '相同提示词不同参考图',
                  referencePaths: ['extra.png']
                })
              }
            }
          ]
        }
        finishReason = 'tool_calls'
      }
    }

    const chunk = { id: 'vision-chat', model: body.model, choices: [{ index: 0, delta, finish_reason: finishReason }] }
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
    AETHER_MODEL_STORE: 'sqlite',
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
  })) {
    vi.stubEnv(k, v)
  }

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
    ) {
      throw new Error('Unexpected fixture path')
    }
    fs.rmSync(fixture, { recursive: true, maxRetries: 8, retryDelay: 50 })
  }
})

async function registerVisionAndImageModels() {
  const chatRes = await app.inject({
    method: 'POST',
    url: '/api/v1/models',
    payload: {
      modelId: 'vision-chat-model',
      modelKind: 'chat',
      provider: 'custom',
      apiFormat: 'openai',
      baseUrl: base + '/chat',
      apiKey: 'fixture-vision-chat-key',
      capabilityOverrides: { vision: true, toolCalling: true }
    }
  })
  expect(chatRes.statusCode, chatRes.body).toBe(200)
  const chatId = chatRes.json().data.id as string
  expect((await app.inject({ method: 'PUT', url: '/api/v1/models/' + chatId, payload: { isEnabled: true } })).statusCode).toBe(200)

  const imported = await app.inject({
    method: 'POST',
    url: '/api/v1/model-gateways/import',
    payload: {
      document: {
        kind: 'aether-model-gateways',
        schemaVersion: 1,
        gateways: [
          {
            key: 'img-gw',
            name: 'img-gw',
            baseUrl: base + '/image',
            allowInsecureHttp: true,
            apiFormat: 'openai-responses',
            auth: { type: 'bearer' },
            models: [{ modelId: 'nano-banana', modelKind: 'image' }]
          }
        ]
      },
      credentials: { 'img-gw': { apiKey: 'fixture-image-gateway-key' } }
    }
  })
  expect(imported.statusCode, imported.body).toBe(200)
  return { chatId, imageId: imported.json().data.models[0].id as string }
}

async function sendTurn(
  sessionId: string,
  model: string,
  imageGenerationModelRef: string,
  payload: Record<string, unknown>
) {
  const response = await app.inject({
    method: 'POST',
    url: '/chat',
    payload: {
      sessionId,
      model,
      imageGenerationModelRef,
      workspacePaths: [project],
      memoryScope: 'off',
      mcpServers: [],
      thinkingMode: false,
      ...payload
    }
  })
  expect(response.statusCode, response.body).toBe(200)
  const snapshot = await app.inject('/chat/snapshot?sessionId=' + sessionId)
  expect(snapshot.statusCode, snapshot.body).toBe(200)
  return { raw: response.body, data: snapshot.json().data }
}

describe('vision on-demand reading, view-once pixel unloading, and generate_image referencePaths', () => {
  beforeEach(setup)

  it('sends necessary vision attachments immediately, serves explicit read_file pixels once, unloads them on later turns, and pins sheet across multi-frame generation + historical lineage', async () => {
    const { chatId, imageId } = await registerVisionAndImageModels()
    const sessionId = `vision-path-workflow-${Date.now()}`
    fs.mkdirSync(path.join(project, '.ae', 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(project, '.ae', 'attachments', 'sheet.png'), sheetPng)

    // Turn 1: attach sheet.png to a vision model with read_file enabled.
    scenario = 'read-then-answer'
    const turn1 = await sendTurn(sessionId, chatId, imageId, {
      message: '请先看看这张角色三视图并记住特征',
      attachments: [{ name: '.ae/attachments/sheet.png', type: 'image/png', displayName: 'sheet.png', referenceLabel: '图1' }]
    })
    expect(turn1.data.run.status).toBe('succeeded')
    expect(chatWires).toHaveLength(2)
    // Original pixels should reach the provider before it asks for a tool.
    expect(chatWires[0].split(sheetPng.toString('base64'))).toHaveLength(2)
    expect(chatWires[0]).toContain('.ae/attachments/sheet.png')
    // Second LLM request (right after read_file) receives full uncompressed PNG pixels.
    expect(chatWires[1].split(sheetPng.toString('base64'))).toHaveLength(2)
    expect(chatWires[1]).not.toContain('Historical image pixels unloaded')
    expect(chatWires[1]).toContain('Same version as earlier image')

    // Turn 2: generate a 2-frame sequence pinning sheet.png via referencePaths WITHOUT re-attaching it.
    chatWires.length = 0
    imageCalls.length = 0
    scenario = 'pin-sheet-sequence'
    const turn2 = await sendTurn(sessionId, chatId, imageId, {
      message: '用刚才那个角色三视图连续生成两帧钓鱼动作'
    })
    expect(turn2.data.run.status).toBe('succeeded')
    // Chat wire in Turn 2 has ZERO image pixels because Turn 1's read_file image was unloaded!
    expect(chatWires.length).toBeGreaterThanOrEqual(2)
    expect(chatWires.every((w) => !hasInlinePixels(w))).toBe(true)
    expect(chatWires[0]).toContain('imagePixelsUnloaded')
    // Image provider received [sheet] for frame 1, and [frame1, sheet] for frame 2!
    expect(imageCalls).toHaveLength(2)
    expect(imageCalls[0].refs).toEqual([sheetPng])
    expect(imageCalls[1].refs).toEqual([frame1Png, sheetPng])

    const turn2Final = turn2.data.history
      .map((m: { metadata?: { finalResult?: FinalResult } }) => m.metadata?.finalResult)
      .find((r: FinalResult | undefined) => r?.runId === turn2.data.run.runId) as FinalResult
    expect(turn2Final.items).toHaveLength(2)

    // Turn 3: bind frame 1's workspace path + sheet.png via referencePaths; lineage for frame 1 is preserved.
    const generatedRelative = path.relative(project, turn2Final.items[0].path).replace(/\\/g, '/')
    targetHistoricalPath = generatedRelative
    chatWires.length = 0
    imageCalls.length = 0
    scenario = 'bind-historical-output'
    const turn3 = await sendTurn(sessionId, chatId, imageId, {
      message: '基于第一帧和三视图再出一张'
    })
    expect(turn3.data.run.status).toBe('succeeded')
    expect(imageCalls).toHaveLength(1)
    expect(imageCalls[0].refs).toEqual([frame1Png, sheetPng])
    const turn3Final = turn3.data.history
      .map((m: { metadata?: { finalResult?: FinalResult } }) => m.metadata?.finalResult)
      .find((r: FinalResult | undefined) => r?.runId === turn3.data.run.runId) as FinalResult
    expect(turn3Final.imageInputs?.[0].sourceImage).toEqual({
      runId: turn2Final.runId,
      assetId: turn2Final.items[0].assetId
    })
    expect(turn3Final.imageInputs?.[1].sourceImage).toBeUndefined()
  }, 60000)

  it('keeps explicit imageEditBase first, differentiates reserveImageFrames by referencePaths, and rejects out-of-workspace paths', async () => {
    const { chatId, imageId } = await registerVisionAndImageModels()
    const sessionId = 'vision-ref-guards'
    fs.mkdirSync(path.join(project, '.ae', 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(project, '.ae', 'attachments', 'sheet.png'), sheetPng)
    fs.writeFileSync(path.join(project, 'base.png'), frame1Png)
    fs.writeFileSync(path.join(project, 'extra.png'), extraPng)

    // 1. Explicit imageEditBase must stay at index 0 even when referencePaths lists extra.png first and duplicates base.png.
    scenario = 'edit-base-with-ref-paths'
    const baseSha = createHash('sha256').update(frame1Png).digest('hex')
    const baseTurn = await sendTurn(sessionId, chatId, imageId, {
      message: '基于底图结合参考图出图',
      attachments: [{ name: 'base.png', type: 'image/png', attachmentId: 'att-base' }],
      imageEditBase: { attachmentId: 'att-base', sha256: baseSha }
    })
    expect(baseTurn.data.run.status).toBe('succeeded')
    expect(imageCalls).toHaveLength(1)
    expect(imageCalls[0].refs).toEqual([frame1Png, extraPng])

    // 2. Out-of-workspace referencePaths must be rejected without calling the image provider.
    chatWires.length = 0
    imageCalls.length = 0
    scenario = 'reject-outside-path'
    const outsideTurn = await sendTurn(sessionId, chatId, imageId, {
      message: '用工作区外的文件生图'
    })
    expect(outsideTurn.data.run.status).toBe('succeeded')
    expect(imageCalls).toHaveLength(0)
    expect(chatWires.at(-1)).toContain('不在当前工作区内')

    // 3. Same prompt with different referencePaths in one turn must NOT be rejected as DUPLICATE_IMAGE_PLAN.
    chatWires.length = 0
    imageCalls.length = 0
    scenario = 'distinct-ref-path-plans'
    const distinctTurn = await sendTurn(sessionId, chatId, imageId, {
      message: '用两张不同参考图分别生成'
    })
    expect(distinctTurn.data.run.status).toBe('succeeded')
    expect(imageCalls).toHaveLength(2)
    expect(imageCalls[0].refs).toEqual([sheetPng])
    expect(imageCalls[1].refs).toEqual([extraPng])
  }, 60000)
})
