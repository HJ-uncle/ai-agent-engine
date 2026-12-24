import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initDb, closeDb, getDb } from '../../../../storage/sqlite/db.js'
import { SessionMediaAssetStore } from '../../../../storage/media-assets/index.js'
import { MediaJobManager } from '../../../../core/media-jobs/manager.js'
import { assertTrustedProviderUrl } from '../../../../core/media-jobs/adapters.js'
import { checkedMediaConfig, defaultVideoConfig } from '../../../../core/media-models.js'
import { modelsRoutes } from '../models.js'
import { mediaRoutes } from '../media.js'

function makePng(width = 2, height = 2): Buffer {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const len = Buffer.alloc(4)
    const sum = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc(height * (1 + width * 4), 0x80)
  for (let y = 0; y < height; y++) raw[y * (1 + width * 4)] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const REAL_1X1_PNG = makePng(2, 2)
const FAKE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42'),
  Buffer.alloc(1024, 0x42),
])
const FAKE_WAV = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0x04, 0x00, 0x00]),
  Buffer.from('WAVEfmt '),
  Buffer.alloc(1024, 0x11),
])

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; origin: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` })
    })
  })
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.from(c))
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

describe('Media extended operations and resilience', () => {
  const prevAuth = process.env.AUTH_ENABLED
  const prevKey = process.env.MODEL_ENCRYPTION_KEY
  let fixture = ''
  let app: FastifyInstance | null = null
  let activeManager: MediaJobManager | null = null
  const httpServers: http.Server[] = []
  const apiKey = 'sk-ext-media-key-1234567890'

  beforeEach(async () => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-media-ext-'))
    for (const [key, value] of Object.entries({
      AETHER_GLOBAL_DIR: fixture,
      AETHER_ASSOCIATED_DB: path.join(fixture, 'media-ext.db'),
      AETHER_SQLITE_SCHEMA: 'full',
      AETHER_MODEL_STORE: 'sqlite',
      AUTH_ENABLED: 'false',
      AETHER_DESKTOP_OWNED: '1',
      AETHER_ENGINE_HOST: '127.0.0.1',
      MODEL_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    })) vi.stubEnv(key, value)
    await initDb()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (activeManager) {
      await activeManager.shutdown().catch(() => {})
      activeManager = null
    }
    if (app) {
      await app.close().catch(() => {})
      app = null
    }
    while (httpServers.length) {
      const s = httpServers.pop()!
      s.closeAllConnections?.()
      await new Promise<void>(r => s.close(() => r()))
    }
    await closeDb()
    vi.unstubAllEnvs()
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    if (prevAuth === undefined) delete process.env.AUTH_ENABLED
    else process.env.AUTH_ENABLED = prevAuth
    if (prevKey === undefined) delete process.env.MODEL_ENCRYPTION_KEY
    else process.env.MODEL_ENCRYPTION_KEY = prevKey
  })

  async function buildApp(
    assets: SessionMediaAssetStore,
    jobs: MediaJobManager,
  ) {
    const fastify = Fastify({ logger: false })
    // Allow tests to simulate different tenants via x-test-tenant header
    fastify.addHook('onRequest', async (req) => {
      const headerTenant = req.headers['x-test-tenant']
      if (typeof headerTenant === 'string' && headerTenant.trim()) {
        ;(req as any).authContext = { tenantId: headerTenant.trim(), roles: ['admin'], method: 'header' }
      }
    })
    app = fastify
    await fastify.register(modelsRoutes)
    await fastify.register(async (api) => {
      await api.register(mediaRoutes, { assets, jobs })
    }, { prefix: '/api/v1' })
    return fastify
  }

  it('validates custom media parameters & extraParams security, and runs text-to-video, first-last-frame, and audio transcription with SRT subtitles', async () => {
    expect(defaultVideoConfig('fal-ai/veo3.1').operation).toBe('text-to-video')
    expect(() => checkedMediaConfig(
      { modelId: 'fal-ai/veo3.1/image-to-video', modelKind: 'video' },
      { protocol: 'fal-queue', operation: 'text-to-video' },
    )).toThrow(/不匹配/)
    // Custom free-form duration/aspectRatio/resolution + extraParams are accepted across models
    expect(checkedMediaConfig(
      { modelId: 'custom/video-gen', modelKind: 'video' },
      { protocol: 'fal-queue', operation: 'text-to-video', duration: '5s', aspectRatio: '21:9', resolution: '480p', extraParams: { cfg_scale: 0.7, negative_prompt: 'blurry' } },
    )).toEqual({
      protocol: 'fal-queue',
      operation: 'text-to-video',
      duration: '5s',
      aspectRatio: '21:9',
      resolution: '480p',
      extraParams: { cfg_scale: 0.7, negative_prompt: 'blurry' },
    })
    // Security floor: forbidden auth/file keys in extraParams must still be rejected
    expect(() => checkedMediaConfig(
      { modelId: 'custom/video-gen', modelKind: 'video' },
      { protocol: 'fal-queue', operation: 'text-to-video', extraParams: { api_key: 'secret' } },
    )).toThrow(/保留字段/)
    expect(checkedMediaConfig(
      { modelId: 'custom-image', modelKind: 'image' },
      { aspectRatio: '21:9', size: '2048x1024', quality: 'hd', seed: 99, extraParams: { style: 'vivid', background: 'transparent' } },
    )).toEqual({
      aspectRatio: '21:9',
      size: '2048x1024',
      quality: 'hd',
      seed: 99,
      extraParams: { style: 'vivid', background: 'transparent' },
    })
    expect(checkedMediaConfig(
      { modelId: 'custom-tts', modelKind: 'audio', provider: 'elevenlabs' },
      { protocol: 'elevenlabs-tts', operation: 'text-to-speech', outputFormat: 'pcm_44100', speed: 1.5, extraParams: { voice_settings: { stability: 0.5 } } },
    )).toEqual({
      protocol: 'elevenlabs-tts',
      operation: 'text-to-speech',
      outputFormat: 'pcm_44100',
      speed: 1.5,
      extraParams: { voice_settings: { stability: 0.5 } },
    })

    const receivedBodies: Record<string, any> = {}
    let transcriptionBodyRaw = ''
    const { server, origin } = await startServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1') {
        receivedBodies.t2v = await readJsonBody(req)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'req-t2v',
          status: 'COMPLETED',
          status_url: `${origin}/status/req-t2v`,
          response_url: `${origin}/result/req-t2v`,
        }))
        return
      }
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/first-last-frame-to-video') {
        receivedBodies.flf = await readJsonBody(req)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'req-flf',
          status: 'COMPLETED',
          status_url: `${origin}/status/req-flf`,
          response_url: `${origin}/result/req-flf`,
        }))
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/status/')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/result/')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/out.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/out.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) }).end(FAKE_MP4)
        return
      }
      if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.from(c))
        transcriptionBodyRaw = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          text: '你好，这是第一句。这是第二句。',
          segments: [
            { id: 0, start: 0.0, end: 1.5, text: '你好，这是第一句。' },
            { id: 1, start: 1.5, end: 3.25, text: '这是第二句。' },
          ],
        }))
        return
      }
      res.writeHead(404).end()
    })
    httpServers.push(server)

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 20 })
    activeManager = jobs
    const fastify = await buildApp(assets, jobs)

    const t2vModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1',
        modelKind: 'video',
        baseUrl: origin,
        apiKey,
        mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '4s', aspectRatio: '16:9', resolution: '720p', seed: 42 },
      },
    })).json().data
    expect(t2vModel.verificationLevel).toBe('inferred')
    expect(t2vModel.declaredMediaCapabilities?.operations[0]?.operation).toBe('text-to-video')

    const flfModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1/first-last-frame-to-video',
        modelKind: 'video',
        baseUrl: origin,
        apiKey,
        mediaConfig: { protocol: 'fal-queue', operation: 'first-last-frame-to-video', duration: '4s', aspectRatio: '16:9', resolution: '720p' },
      },
    })).json().data

    const sttModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'openai',
        modelId: 'whisper-1',
        modelKind: 'audio',
        baseUrl: `${origin}/v1`,
        apiKey,
        mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription', languageCode: 'zh', responseFormat: 'verbose_json', timestamps: true },
      },
    })).json().data

    // 1. Text-to-video job
    const t2vJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-ops',
      modelRecordId: t2vModel.id,
      idempotencyKey: 't2v-1',
      prompt: 'A glowing paper lantern floating over a night river',
    })
    const t2vDone = await jobs.waitForTerminal('default', 'sess-ops', t2vJob.jobId, 5000)
    expect(t2vDone.status).toBe('succeeded')
    expect(receivedBodies.t2v.prompt).toContain('lantern')
    expect(receivedBodies.t2v.seed).toBe(42)

    // Verify model verificationLevel upgraded to live_tested
    const listAfter = (await fastify.inject({ method: 'GET', url: '/api/v1/models' })).json().data
    const updatedT2v = listAfter.find((m: any) => m.id === t2vModel.id)
    expect(updatedT2v.verificationLevel).toBe('live_tested')

    // 2. First-last-frame rejects missing last_frame and succeeds with both frames
    const frameA = await assets.ingestBuffer(REAL_1X1_PNG, { tenantId: 'default', sessionId: 'sess-ops', kind: 'image', role: 'uploaded', name: 'a.png' })
    const frameB = await assets.ingestBuffer(Buffer.concat([REAL_1X1_PNG, Buffer.from('B')]), { tenantId: 'default', sessionId: 'sess-ops', kind: 'image', role: 'uploaded', name: 'b.png' })
    await expect(jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-ops',
      modelRecordId: flfModel.id,
      idempotencyKey: 'flf-bad',
      inputs: [{ port: 'first_frame', assetId: frameA.assetId }],
    })).rejects.toThrow(/首帧和尾帧/)

    const flfJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-ops',
      modelRecordId: flfModel.id,
      idempotencyKey: 'flf-ok',
      prompt: 'Smooth transition',
      inputs: [
        { port: 'first_frame', assetId: frameA.assetId },
        { port: 'last_frame', assetId: frameB.assetId },
      ],
    })
    const flfDone = await jobs.waitForTerminal('default', 'sess-ops', flfJob.jobId, 5000)
    expect(flfDone.status).toBe('succeeded')
    expect(receivedBodies.flf.first_frame_url).toContain('data:image/png;base64,')
    expect(receivedBodies.flf.last_frame_url).toContain('data:image/png;base64,')

    // 3. Audio transcription with verbose_json + segment timestamps -> SRT subtitles
    const wavAsset = await assets.ingestBuffer(FAKE_WAV, { tenantId: 'default', sessionId: 'sess-ops', kind: 'audio', role: 'uploaded', name: 'voice.wav' })
    const sttJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-ops',
      modelRecordId: sttModel.id,
      idempotencyKey: 'stt-1',
      inputs: [{ port: 'audio_source', assetId: wavAsset.assetId }],
    })
    const sttDone = await jobs.waitForTerminal('default', 'sess-ops', sttJob.jobId, 5000)
    expect(sttDone.status).toBe('succeeded')
    expect(sttDone.outputText).toBe('你好，这是第一句。这是第二句。')
    expect(sttDone.outputSegments?.length).toBe(2)
    expect(sttDone.outputSubtitles).toContain('00:00:00,000 --> 00:00:01,500')
    expect(sttDone.outputSubtitles).toContain('00:00:01,500 --> 00:00:03,250')
    expect(transcriptionBodyRaw).toContain('verbose_json')
    expect(transcriptionBodyRaw).toContain('timestamp_granularities[]')
  })

  it('handles 429 Retry-After polling, expired CDN refresh, restart no-resubmit, reconcile recovery, SSRF guards, and cancel races', async () => {
    await expect(assertTrustedProviderUrl('https://evil.example.com/v.mp4', 'https://queue.fal.run')).rejects.toThrow(/不受信任/)
    await expect(assertTrustedProviderUrl('https://user:pass@fal.media/v.mp4', 'https://queue.fal.run')).rejects.toThrow(/凭据/)
    await expect(assertTrustedProviderUrl('https://127.0.0.1/v.mp4', 'https://queue.fal.run')).rejects.toThrow(/私有网络|不受信任/)

    let poll429Hits = 0
    let resultRefreshHits = 0
    let cancelHits = 0
    let releaseRaceComplete = false
    const { server, origin } = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/rl') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'req-rl',
          status: 'IN_QUEUE',
          status_url: `${origin}/status/req-rl`,
          response_url: `${origin}/result/req-rl`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/req-rl') {
        poll429Hits++
        if (poll429Hits === 1) {
          res.writeHead(429, { 'retry-after': '0' }).end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/req-rl') {
        resultRefreshHits++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/fresh-${resultRefreshHits}.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/cdn/fresh-')) {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) }).end(FAKE_MP4)
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/expired.mp4') {
        res.writeHead(410).end()
        return
      }
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/redir') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'req-redir',
          status: 'COMPLETED',
          status_url: `${origin}/status/req-redir`,
          response_url: `${origin}/result/req-redir`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/req-redir') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/req-redir') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/redirect-302` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/redirect-302') {
        res.writeHead(302, { location: 'https://evil.example.com/steal.mp4' }).end()
        return
      }
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/lost') {
        res.writeHead(504, { 'content-type': 'application/json' }).end('{}')
        return
      }
      if (req.method === 'GET' && req.url === '/fal-ai/veo3.1/lost/requests/manual-req-77/status') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/fal-ai/veo3.1/lost/requests/manual-req-77') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/fresh-1.mp4` },
        }))
        return
      }
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/race') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'req-race',
          status: 'IN_PROGRESS',
          status_url: `${origin}/status/req-race`,
          response_url: `${origin}/result/req-rl`,
          cancel_url: `${origin}/cancel/req-race`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/req-race') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          status: releaseRaceComplete ? 'COMPLETED' : 'IN_PROGRESS',
        }))
        return
      }
      if (req.method === 'PUT' && req.url === '/cancel/req-race') {
        cancelHits++
        res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'CANCELLATION_REQUESTED' }))
        return
      }
      res.writeHead(404).end()
    })
    httpServers.push(server)

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 25 })
    activeManager = jobs
    const fastify = await buildApp(assets, jobs)

    const img = await assets.ingestBuffer(REAL_1X1_PNG, { tenantId: 'default', sessionId: 'sess-r', kind: 'image', role: 'uploaded', name: 'f.png' })

    const mkVideoModel = async (modelId: string) =>
      (await fastify.inject({
        method: 'POST',
        url: '/api/v1/models',
        payload: { provider: 'fal', modelId, modelKind: 'video', baseUrl: origin, apiKey },
      })).json().data

    // 1. 429 Retry-After during polling succeeds without resubmitting
    const rlModel = await mkVideoModel('fal-ai/veo3.1/rl')
    const rlJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-r',
      modelRecordId: rlModel.id,
      idempotencyKey: 'rl-1',
      inputs: [{ port: 'first_frame', assetId: img.assetId }],
    })
    const rlDone = await jobs.waitForTerminal('default', 'sess-r', rlJob.jobId, 5000)
    expect(rlDone.status).toBe('succeeded')
    expect(poll429Hits).toBeGreaterThanOrEqual(2)

    // 2. CDN 302 redirect rejected with UNTRUSTED_REDIRECT
    const redirModel = await mkVideoModel('fal-ai/veo3.1/redir')
    const redirJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-r',
      modelRecordId: redirModel.id,
      idempotencyKey: 'redir-1',
      inputs: [{ port: 'first_frame', assetId: img.assetId }],
    })
    const redirDone = await jobs.waitForTerminal('default', 'sess-r', redirJob.jobId, 5000)
    expect(redirDone.status).toBe('failed')
    expect(redirDone.errorCode).toBe('UNTRUSTED_REDIRECT')

    // 3. 504 -> needs_reconcile -> manual reconcile with request_id resumes and succeeds
    const lostModel = await mkVideoModel('fal-ai/veo3.1/lost')
    const lostJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-r',
      modelRecordId: lostModel.id,
      idempotencyKey: 'lost-1',
      inputs: [{ port: 'first_frame', assetId: img.assetId }],
    })
    const lostSettled = await jobs.waitForTerminal('default', 'sess-r', lostJob.jobId, 5000)
    expect(lostSettled.status).toBe('needs_reconcile')

    const reconcileRes = await fastify.inject({
      method: 'POST',
      url: `/api/v1/media/jobs/${lostJob.jobId}/reconcile`,
      payload: { sessionId: 'sess-r', action: 'resume_with_request_id', requestId: 'manual-req-77' },
    })
    expect(reconcileRes.statusCode, reconcileRes.body).toBe(200)
    const reconciledDone = await jobs.waitForTerminal('default', 'sess-r', lostJob.jobId, 5000)
    expect(reconciledDone.status).toBe('succeeded')
    expect(reconciledDone.outputAssetId).toBeTruthy()

    // 4. Cancel race: cancel_requested (idempotent second cancel) then upstream completes -> archived with billingNote
    const raceModel = await mkVideoModel('fal-ai/veo3.1/race')
    const raceJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-r',
      modelRecordId: raceModel.id,
      idempotencyKey: 'race-1',
      inputs: [{ port: 'first_frame', assetId: img.assetId }],
    })
    for (let i = 0; i < 40; i++) {
      const cur = await jobs.getById('default', 'sess-r', raceJob.jobId)
      if (cur?.status === 'polling') break
      await new Promise(r => setTimeout(r, 15))
    }
    const c1 = await jobs.cancel('default', 'sess-r', raceJob.jobId)
    expect(c1.status).toBe('cancel_requested')
    const c2 = await jobs.cancel('default', 'sess-r', raceJob.jobId)
    expect(c2.status).toBe('cancel_requested')
    expect(cancelHits).toBe(1)
    releaseRaceComplete = true
    const raceDone = await jobs.waitForTerminal('default', 'sess-r', raceJob.jobId, 5000)
    expect(raceDone.status).toBe('succeeded')
    expect(raceDone.upstream.billingNote).toContain('曾请求取消')

    // 5. Restart must NOT auto-submit a persisted queued job, and downloading with expired outputUrl refreshes via responseUrl
    await jobs.shutdown()
    const now = Date.now()
    const snapshot = JSON.stringify({
      modelRecordId: rlModel.id,
      modelId: 'fal-ai/veo3.1/rl',
      provider: 'fal',
      modelUpdatedAt: now,
      baseUrl: origin,
      protocol: 'fal-queue',
      operation: 'image-to-video',
      params: { duration: '4s' },
      inputs: [{ port: 'first_frame', assetId: img.assetId, sha256: img.sha256, mimeType: 'image/png', name: 'f.png' }],
    })
    await getDb().execute({
      sql: `INSERT INTO media_jobs (job_id, tenant_id, session_id, kind, operation, status, idempotency_key, request_digest, snapshot, upstream, attempts, created_at, updated_at)
            VALUES (?, 'default', 'sess-r', 'video', 'image-to-video', 'queued', 'queued-restart', 'd1', ?, '{}', '[]', ?, ?)`,
      args: ['mj_queued_restart', snapshot, now, now],
    })
    await getDb().execute({
      sql: `INSERT INTO media_jobs (job_id, tenant_id, session_id, kind, operation, status, idempotency_key, request_digest, snapshot, upstream, attempts, created_at, updated_at)
            VALUES (?, 'default', 'sess-r', 'video', 'image-to-video', 'downloading', 'dl-restart', 'd2', ?, ?, '[]', ?, ?)`,
      args: [
        'mj_dl_restart',
        snapshot,
        JSON.stringify({
          requestId: 'req-rl',
          statusUrl: `${origin}/status/req-rl`,
          responseUrl: `${origin}/result/req-rl`,
          outputUrl: `${origin}/cdn/expired.mp4`,
        }),
        now,
        now,
      ],
    })

    const jobs2 = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 25 })
    activeManager = jobs2
    await jobs2.initialize()

    const queuedAfter = await jobs2.getById('default', 'sess-r', 'mj_queued_restart')
    expect(queuedAfter?.status).toBe('failed')
    expect(queuedAfter?.errorCode).toBe('INTERRUPTED_BEFORE_SUBMIT')

    const dlAfter = await jobs2.waitForTerminal('default', 'sess-r', 'mj_dl_restart', 5000)
    expect(dlAfter.status).toBe('succeeded')
    expect(dlAfter.outputAssetId).toBeTruthy()
  })
})
