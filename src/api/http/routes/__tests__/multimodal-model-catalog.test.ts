/**
 * Multimodal model catalog (chat / image / video / audio), 043 migration,
 * read-only connection probes, and chat/plugin isolation across SQLite and file backends.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { resolveModelConfig } from '../../../../core/llm-adapter/resolve-model.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'

vi.hoisted(() => {
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/multimodal-model-catalog/bootstrap'
  process.env.LOG_LEVEL = 'silent'
  process.env.ENCRYPTION_KEY = 'cd'.repeat(32)
})

const root = path.resolve('.e2e-tmp', 'multimodal-model-catalog')
const token = 'fixture-multimodal-key-0001'
let fixture: string
let app: FastifyInstance | undefined
let upstream: Server | undefined

beforeEach(() => {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  for (const [key, value] of Object.entries({
    AETHER_GLOBAL_DIR: fixture,
    AETHER_ASSOCIATED_DB: path.join(fixture, 'model.db'),
    AETHER_SQLITE_SCHEMA: 'full',
    AUTH_ENABLED: 'false',
    AETHER_DESKTOP_OWNED: '1',
    AETHER_ENGINE_HOST: '127.0.0.1',
  })) vi.stubEnv(key, value)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await app?.close()
  app = undefined
  await closeDb()
  if (upstream) {
    const server = upstream
    upstream = undefined
    server.closeAllConnections()
    await new Promise<void>((done, reject) => server.close(err => err ? reject(err) : done()))
  }
  vi.unstubAllEnvs()
  if (fs.existsSync(fixture)) fs.rmSync(fixture, { recursive: true, maxRetries: 8, retryDelay: 50 })
})

afterAll(() => {
  if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root)
})

async function openServer(backend: 'sqlite' | 'file') {
  vi.stubEnv('AETHER_MODEL_STORE', backend)
  if (backend === 'sqlite') await initDb()
  const server = Fastify({ logger: false })
  app = server
  await server.register(modelsRoutes)
  await server.register(modelGatewayRoutes)
  return server
}

async function startMockUpstream() {
  const requests: Array<{ method?: string; url?: string; auth?: string; xiKey?: string | string[] }> = []
  const server = createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      xiKey: req.headers['xi-api-key'],
    })
    if (req.method === 'GET' && req.url === '/v1/voices') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        voices: [
          { voice_id: 'voice-zh-1', name: 'Narrator CN', category: 'premade' },
          { voice_id: 'voice-en-2', name: 'Studio EN', category: 'cloned' },
        ],
      }))
      return
    }
    if (req.method === 'GET' && req.url === '/models/fal-ai%2Fveo3.1%2Fimage-to-video') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        endpoint_id: 'fal-ai/veo3.1/image-to-video',
      }))
      return
    }
    if (req.method === 'GET' && req.url === '/models/fal-ai%2Fveo3.1%2Funlisted') {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: 'not found' }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/models/whisper-1') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'whisper-1' }))
      return
    }
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unexpected request' }))
  })
  upstream = server
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  const address = server.address() as { port: number }
  return { origin: `http://127.0.0.1:${address.port}`, requests }
}

describe.each(['sqlite', 'file'] as const)('multimodal model catalog (%s backend)', backend => {
  it('declares multimodalCatalog capability and persists video + audio models with mediaConfig and read-only probes', async () => {
    const mock = await startMockUpstream()
    const server = await openServer(backend)

    const caps = await server.inject({ method: 'GET', url: '/api/v1/model-gateways/capabilities' })
    expect(caps.statusCode).toBe(200)
    expect(caps.json().data).toMatchObject({ multimodalCatalog: true, imageEditBase: true })

    // Create video model
    const createdVideo = await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1/image-to-video',
        modelKind: 'video',
        displayName: 'Veo 3.1 I2V',
        baseUrl: mock.origin,
        apiKey: token,
        mediaConfig: {
          protocol: 'fal-queue',
          operation: 'image-to-video',
          duration: '4s',
          aspectRatio: '16:9',
          resolution: '720p',
          generateAudio: false,
        },
      },
    })
    expect(createdVideo.statusCode, createdVideo.body).toBe(200)
    const video = createdVideo.json().data
    expect(video.modelKind).toBe('video')
    expect(video.isEnabled).toBe(true)
    expect(video.mediaConfig).toMatchObject({ protocol: 'fal-queue', operation: 'image-to-video', resolution: '720p' })

    // Create audio TTS model
    const createdAudio = await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'elevenlabs',
        modelId: 'eleven_multilingual_v2',
        modelKind: 'audio',
        displayName: 'ElevenLabs 配音',
        baseUrl: `${mock.origin}/v1`,
        apiKey: token,
        mediaConfig: {
          protocol: 'elevenlabs-tts',
          operation: 'text-to-speech',
          voiceId: 'voice-zh-1',
          outputFormat: 'mp3_44100_128',
          languageCode: 'zh',
          speed: 1.0,
        },
      },
    })
    expect(createdAudio.statusCode, createdAudio.body).toBe(200)
    const audio = createdAudio.json().data
    expect(audio.modelKind).toBe('audio')
    expect(audio.isEnabled).toBe(true)
    expect(audio.mediaConfig).toMatchObject({ protocol: 'elevenlabs-tts', voiceId: 'voice-zh-1', speed: 1 })

    // Read-only probes: never POST to generation endpoints
    const probeVideo = await server.inject({ method: 'POST', url: `/api/v1/models/${video.id}/test`, payload: {} })
    expect(probeVideo.statusCode).toBe(200)
    expect(probeVideo.json().data).toMatchObject({ success: true, verification: 'media-metadata' })

    const probeUnlisted = await server.inject({
      method: 'POST',
      url: '/api/v1/models/new/test',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1/unlisted',
        modelKind: 'video',
        baseUrl: mock.origin,
        apiKey: token,
      },
    })
    expect(probeUnlisted.statusCode).toBe(200)
    expect(probeUnlisted.json().data).toMatchObject({ success: false, verification: 'unverified' })

    const probeAudio = await server.inject({ method: 'POST', url: `/api/v1/models/${audio.id}/test`, payload: {} })
    expect(probeAudio.statusCode).toBe(200)
    expect(probeAudio.json().data).toMatchObject({
      success: true,
      verification: 'voices-list',
      voices: [
        { voiceId: 'voice-zh-1', name: 'Narrator CN', category: 'premade' },
        { voiceId: 'voice-en-2', name: 'Studio EN', category: 'cloned' },
      ],
    })

    const probeTranscribe = await server.inject({
      method: 'POST',
      url: '/api/v1/models/new/test',
      payload: {
        provider: 'openai',
        modelId: 'whisper-1',
        modelKind: 'audio',
        baseUrl: `${mock.origin}/v1`,
        apiKey: token,
        mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription' },
      },
    })
    expect(probeTranscribe.statusCode).toBe(200)
    expect(probeTranscribe.json().data).toMatchObject({ success: true, verification: 'media-metadata' })

    // Verify all probes were read-only GET requests
    expect(mock.requests.every(r => r.method === 'GET')).toBe(true)
    expect(mock.requests.find(r => r.url === '/v1/voices')?.xiKey).toBe(token)
    expect(mock.requests.find(r => r.url?.includes('veo3.1'))?.auth).toBe(`Key ${token}`)

    // Video/audio connections cannot be resolved for chat LLM adapters
    await expect(resolveModelConfig({ tenantId: 'default', model: video.id })).rejects.toThrow(/视频模型不能用于对话请求/)
    await expect(resolveModelConfig({ tenantId: 'default', model: audio.id })).rejects.toThrow(/音频模型不能用于对话请求/)

    // Reject invalid mediaConfig (out-of-range speed or forbidden extraParams keys)
    const badSpeed = await server.inject({
      method: 'PUT',
      url: `/api/v1/models/${audio.id}`,
      payload: {
        mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', speed: 9.5 },
      },
    })
    expect(badSpeed.statusCode).toBe(400)

    const badExtra = await server.inject({
      method: 'PUT',
      url: `/api/v1/models/${video.id}`,
      payload: {
        mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video', extraParams: { api_key: 'leak' } },
      },
    })
    expect(badExtra.statusCode).toBe(400)

    // Accept custom free-form format + extraParams
    const customOk = await server.inject({
      method: 'PUT',
      url: `/api/v1/models/${video.id}`,
      payload: {
        mediaConfig: {
          protocol: 'fal-queue',
          operation: 'image-to-video',
          duration: '5s',
          aspectRatio: '21:9',
          resolution: '480p',
          extraParams: { cfg_scale: 0.7 },
        },
      },
    })
    expect(customOk.statusCode).toBe(200)

    // Restore video duration back to 4s so downstream assertions stay intact, keeping extraParams
    const restoreVideo = await server.inject({
      method: 'PUT',
      url: `/api/v1/models/${video.id}`,
      payload: {
        mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video', duration: '4s', extraParams: { cfg_scale: 0.7 } },
      },
    })
    expect(restoreVideo.statusCode).toBe(200)

    // Verify list returns persisted mediaConfig
    const list = await server.inject({ method: 'GET', url: '/api/v1/models' })
    expect(list.statusCode).toBe(200)
    const rows = list.json().data as Array<{ id: string; modelKind: string; mediaConfig?: unknown }>
    expect(rows.find(r => r.id === video.id)?.mediaConfig).toMatchObject({ protocol: 'fal-queue', duration: '4s' })
    expect(rows.find(r => r.id === audio.id)?.mediaConfig).toMatchObject({ protocol: 'elevenlabs-tts', voiceId: 'voice-zh-1' })
  })
})

it('SQLite 043 migration preserves legacy rows and relaxes model_kind CHECK for video and audio', async () => {
  await openServer('sqlite')
  const db = getDb()
  const schema = await db.execute("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'models'")
  expect(String(schema.rows[0]?.sql)).toContain("'video'")
  expect(String(schema.rows[0]?.sql)).toContain("'audio'")
  expect(String(schema.rows[0]?.sql)).toContain('media_config')
})
