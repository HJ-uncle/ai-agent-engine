/**
 * Media asset store (streaming, SHA-256, Range 206/416, session isolation)
 * and durable media job manager (fal Veo 3.1 I2V queue, ElevenLabs TTS,
 * idempotency, lost receipt -> needs_reconcile, restart recovery, download truncation/expiry, cancellation).
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { SessionMediaAssetStore } from '../../../../storage/media-assets/index.js'
import { MediaJobManager } from '../../../../core/media-jobs/index.js'
import { modelsRoutes } from '../models.js'
import { mediaRoutes } from '../media.js'

vi.hoisted(() => {
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/media-jobs-assets/bootstrap'
  process.env.LOG_LEVEL = 'silent'
  process.env.ENCRYPTION_KEY = 'ef'.repeat(32)
})

const root = path.resolve('.e2e-tmp', 'media-jobs-assets')
const apiKey = 'fixture-media-secret-9999'

// Minimal valid container headers
const FAKE_PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.alloc(128, 0x41),
])
const FAKE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(1024, 0x22),
])
const FAKE_MP3 = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]),
  Buffer.alloc(512, 0x33),
])

let fixture: string
let app: FastifyInstance | undefined
let upstream: Server | undefined
let activeManager: MediaJobManager | undefined

beforeEach(async () => {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  for (const [key, value] of Object.entries({
    AETHER_GLOBAL_DIR: fixture,
    AETHER_ASSOCIATED_DB: path.join(fixture, 'media.db'),
    AETHER_SQLITE_SCHEMA: 'full',
    AETHER_MODEL_STORE: 'sqlite',
    AUTH_ENABLED: 'false',
    AETHER_DESKTOP_OWNED: '1',
    AETHER_ENGINE_HOST: '127.0.0.1',
  })) vi.stubEnv(key, value)
  await initDb()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await activeManager?.shutdown()
  activeManager = undefined
  await app?.close()
  app = undefined
  await closeDb()
  if (upstream) {
    const srv = upstream
    upstream = undefined
    srv.closeAllConnections()
    await new Promise<void>((done, reject) => srv.close(err => err ? reject(err) : done()))
  }
  vi.unstubAllEnvs()
  if (fs.existsSync(fixture)) fs.rmSync(fixture, { recursive: true, maxRetries: 8, retryDelay: 50 })
})

afterAll(() => {
  if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root)
})

async function buildApp(assets: SessionMediaAssetStore, jobs: MediaJobManager) {
  const server = Fastify({ logger: false })
  app = server
  await server.register(modelsRoutes)
  await server.register(async api => {
    await api.register(mediaRoutes, { assets, jobs })
  }, { prefix: '/api/v1' })
  return server
}

async function startUpstream(handler: (req: any, res: any, body: Buffer) => void) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => handler(req, res, Buffer.concat(chunks)))
  })
  upstream = server
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  const address = server.address() as { port: number }
  return `http://127.0.0.1:${address.port}`
}

describe('SessionMediaAssetStore & MediaJobManager', () => {
  it('streams media assets with Range 206/416, HEAD, SHA-256 verification, and enforces session isolation', async () => {
    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 25 })
    activeManager = jobs
    const server = await buildApp(assets, jobs)

    const uploaded = await server.inject({
      method: 'POST',
      url: '/api/v1/media/assets/upload',
      payload: {
        sessionId: 'sess-a',
        kind: 'video',
        name: 'clip.mp4',
        mimeType: 'video/mp4',
        contentBase64: FAKE_MP4.toString('base64'),
      },
    })
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    const asset = uploaded.json().data
    const expectedHash = createHash('sha256').update(FAKE_MP4).digest('hex')
    expect(asset.sha256).toBe(expectedHash)
    expect(asset.sizeBytes).toBe(FAKE_MP4.length)

    // Reject spoofed container bytes
    const spoofed = await server.inject({
      method: 'POST',
      url: '/api/v1/media/assets/upload',
      payload: {
        sessionId: 'sess-a',
        kind: 'video',
        name: 'bad.mp4',
        contentBase64: Buffer.from('NOT_A_VIDEO_FILE').toString('base64'),
      },
    })
    expect(spoofed.statusCode).toBe(422)

    // HEAD returns headers without body
    const head = await server.inject({
      method: 'HEAD',
      url: `/api/v1/media/assets/${asset.assetId}/stream?sessionId=sess-a`,
    })
    expect(head.statusCode).toBe(200)
    expect(head.headers['accept-ranges']).toBe('bytes')
    expect(Number(head.headers['content-length'])).toBe(FAKE_MP4.length)
    expect(head.headers['x-content-sha256']).toBe(expectedHash)

    // Partial Range 206
    const partial = await server.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${asset.assetId}/stream?sessionId=sess-a`,
      headers: { range: 'bytes=4-19' },
    })
    expect(partial.statusCode).toBe(206)
    expect(partial.headers['content-range']).toBe(`bytes 4-19/${FAKE_MP4.length}`)
    expect(partial.rawPayload.equals(FAKE_MP4.subarray(4, 20))).toBe(true)

    // Out-of-bounds Range 416
    const oob = await server.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${asset.assetId}/stream?sessionId=sess-a`,
      headers: { range: `bytes=${FAKE_MP4.length + 50}-` },
    })
    expect(oob.statusCode).toBe(416)
    expect(oob.headers['content-range']).toBe(`bytes */${FAKE_MP4.length}`)

    // Cross-session isolation
    const cross = await server.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${asset.assetId}/stream?sessionId=sess-other`,
    })
    expect(cross.statusCode).toBe(404)
  })

  it('executes fal Veo 3.1 image-to-video + ElevenLabs TTS end-to-end, enforces idempotency, and never sends API keys to result downloads', async () => {
    let falSubmits = 0
    let falPolls = 0
    let downloadAuthHeader: string | undefined
    let receivedFirstFrameBase64 = ''
    let receivedVoicePath = ''
    let receivedSpeechText = ''

    const origin = await startUpstream((req, res, body) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/image-to-video') {
        falSubmits++
        const parsed = JSON.parse(body.toString('utf8'))
        receivedFirstFrameBase64 = parsed.image_url
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'fal-req-001',
          status: 'IN_QUEUE',
          status_url: `${origin}/queue/status/fal-req-001`,
          response_url: `${origin}/queue/result/fal-req-001`,
          cancel_url: `${origin}/queue/cancel/fal-req-001`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/queue/status/fal-req-001') {
        falPolls++
        const status = falPolls >= 2 ? 'COMPLETED' : 'IN_PROGRESS'
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status }))
        return
      }
      if (req.method === 'GET' && req.url === '/queue/result/fal-req-001') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/video-001.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/video-001.mp4') {
        downloadAuthHeader = req.headers.authorization
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(FAKE_MP4.length),
        }).end(FAKE_MP4)
        return
      }
      if (req.method === 'POST' && req.url.startsWith('/v1/text-to-speech/')) {
        receivedVoicePath = req.url
        const parsed = JSON.parse(body.toString('utf8'))
        receivedSpeechText = parsed.text
        res.writeHead(200, {
          'content-type': 'audio/mpeg',
          'content-length': String(FAKE_MP3.length),
        }).end(FAKE_MP3)
        return
      }
      res.writeHead(404).end('not found')
    })

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 25 })
    activeManager = jobs
    const server = await buildApp(assets, jobs)

    // Register video & audio models
    const videoModel = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1/image-to-video',
        modelKind: 'video',
        baseUrl: origin,
        apiKey,
        mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video', duration: '4s', aspectRatio: '16:9', resolution: '720p', generateAudio: false },
      },
    })).json().data

    const audioModel = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'elevenlabs',
        modelId: 'eleven_multilingual_v2',
        modelKind: 'audio',
        baseUrl: `${origin}/v1`,
        apiKey,
        mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-zh-1', outputFormat: 'mp3_44100_128', languageCode: 'zh', speed: 1.0 },
      },
    })).json().data

    // Upload first-frame image asset
    const firstFrame = await assets.ingestBuffer(FAKE_PNG, {
      tenantId: 'default',
      sessionId: 'sess-film',
      kind: 'image',
      role: 'uploaded',
      name: 'frame1.png',
    })

    // Submit fal video job
    const sub1 = await server.inject({
      method: 'POST',
      url: '/api/v1/media/jobs',
      payload: {
        sessionId: 'sess-film',
        modelRecordId: videoModel.id,
        idempotencyKey: 'shot-1-run-1',
        prompt: '海边灯塔缓慢推镜',
        inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
      },
    })
    expect(sub1.statusCode, sub1.body).toBe(200)
    const job1 = sub1.json().data

    // Duplicate idempotencyKey with identical snapshot returns same job without double-submitting
    const dup = await server.inject({
      method: 'POST',
      url: '/api/v1/media/jobs',
      payload: {
        sessionId: 'sess-film',
        modelRecordId: videoModel.id,
        idempotencyKey: 'shot-1-run-1',
        prompt: '海边灯塔缓慢推镜',
        inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
      },
    })
    expect(dup.statusCode).toBe(200)
    expect(dup.json().data.jobId).toBe(job1.jobId)

    // Same idempotencyKey with different prompt rejects with 409
    const conflict = await server.inject({
      method: 'POST',
      url: '/api/v1/media/jobs',
      payload: {
        sessionId: 'sess-film',
        modelRecordId: videoModel.id,
        idempotencyKey: 'shot-1-run-1',
        prompt: '被篡改的提示词',
        inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
      },
    })
    expect(conflict.statusCode).toBe(409)

    const finalVideoJob = await jobs.waitForTerminal('default', 'sess-film', job1.jobId, 5000)
    expect(finalVideoJob.status).toBe('succeeded')
    expect(finalVideoJob.outputAssetId).toBeTruthy()
    expect(falSubmits).toBe(1)
    expect(downloadAuthHeader).toBeUndefined()
    expect(receivedFirstFrameBase64).toBe(`data:image/png;base64,${FAKE_PNG.toString('base64')}`)

    const archivedVideo = await assets.readVerifiedBuffer('default', 'sess-film', finalVideoJob.outputAssetId!)
    expect(archivedVideo.bytes.equals(FAKE_MP4)).toBe(true)

    // Submit ElevenLabs speech job
    const subAudio = await server.inject({
      method: 'POST',
      url: '/api/v1/media/jobs',
      payload: {
        sessionId: 'sess-film',
        modelRecordId: audioModel.id,
        idempotencyKey: 'narration-1',
        prompt: '夜色降临，海风吹过灯塔。',
      },
    })
    expect(subAudio.statusCode, subAudio.body).toBe(200)
    const finalAudioJob = await jobs.waitForTerminal('default', 'sess-film', subAudio.json().data.jobId, 5000)
    expect(finalAudioJob.status).toBe('succeeded')
    expect(receivedVoicePath).toContain('/v1/text-to-speech/voice-zh-1')
    expect(receivedSpeechText).toBe('夜色降临，海风吹过灯塔。')
    const archivedAudio = await assets.readVerifiedBuffer('default', 'sess-film', finalAudioJob.outputAssetId!)
    expect(archivedAudio.bytes.equals(FAKE_MP3)).toBe(true)
  })

  it('marks lost submit receipt as needs_reconcile without resubmitting, and resumes polling after restart without double-submit', async () => {
    let submitCount = 0
    let allowComplete = false

    const origin = await startUpstream((req, res) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/lost') {
        submitCount++
        res.writeHead(504, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: 'gateway timeout' }))
        return
      }
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/resume') {
        submitCount++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'fal-resume-1',
          status: 'IN_QUEUE',
          status_url: `${origin}/status/fal-resume-1`,
          response_url: `${origin}/result/fal-resume-1`,
          cancel_url: `${origin}/cancel/fal-resume-1`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/fal-resume-1') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          status: allowComplete ? 'COMPLETED' : 'IN_PROGRESS',
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/fal-resume-1') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/resumed.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/resumed.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) }).end(FAKE_MP4)
        return
      }
      res.writeHead(404).end()
    })

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs1 = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 30 })
    activeManager = jobs1
    const server = await buildApp(assets, jobs1)

    const firstFrame = await assets.ingestBuffer(FAKE_PNG, {
      tenantId: 'default',
      sessionId: 'sess-rec',
      kind: 'image',
      role: 'uploaded',
      name: 'f.png',
    })

    // 1. Lost receipt on 504 -> needs_reconcile
    const lostModel = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { provider: 'fal', modelId: 'fal-ai/veo3.1/lost', modelKind: 'video', baseUrl: origin, apiKey },
    })).json().data

    const lostJob = await jobs1.submit({
      tenantId: 'default',
      sessionId: 'sess-rec',
      modelRecordId: lostModel.id,
      idempotencyKey: 'lost-1',
      inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
    })
    const settledLost = await jobs1.waitForTerminal('default', 'sess-rec', lostJob.jobId, 5000)
    expect(settledLost.status).toBe('needs_reconcile')
    expect(settledLost.errorCode).toBe('SUBMIT_RECEIPT_LOST')

    // 2. Restart recovery resumes polling without resubmitting
    const resumeModel = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { provider: 'fal', modelId: 'fal-ai/veo3.1/resume', modelKind: 'video', baseUrl: origin, apiKey },
    })).json().data

    const resumeJob = await jobs1.submit({
      tenantId: 'default',
      sessionId: 'sess-rec',
      modelRecordId: resumeModel.id,
      idempotencyKey: 'resume-1',
      inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
    })

    // Wait until request_id is persisted and polling starts
    for (let i = 0; i < 40; i++) {
      const cur = await jobs1.getById('default', 'sess-rec', resumeJob.jobId)
      if (cur?.status === 'polling' && cur.upstream.requestId === 'fal-resume-1') break
      await new Promise(r => setTimeout(r, 20))
    }
    const countBeforeRestart = submitCount

    // Simulate engine shutdown and fresh manager startup
    await jobs1.shutdown()
    allowComplete = true
    const jobs2 = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 30 })
    activeManager = jobs2
    await jobs2.initialize()

    const settledResume = await jobs2.waitForTerminal('default', 'sess-rec', resumeJob.jobId, 5000)
    expect(settledResume.status).toBe('succeeded')
    expect(settledResume.outputAssetId).toBeTruthy()
    // Must NOT have resubmitted on restart
    expect(submitCount).toBe(countBeforeRestart)
  })

  it('rejects truncated downloads and distinguishes cancel_requested from confirmed cancelled', async () => {
    let cancelHits = 0
    const origin = await startUpstream((req, res) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/trunc') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'fal-trunc',
          status: 'COMPLETED',
          status_url: `${origin}/status/fal-trunc`,
          response_url: `${origin}/result/fal-trunc`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/fal-trunc') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/fal-trunc') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/trunc.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/trunc.mp4') {
        // Advertise full length, send only half bytes
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) })
        res.write(FAKE_MP4.subarray(0, 100))
        res.destroy()
        return
      }
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/cancelable') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'fal-cancel',
          status: 'IN_PROGRESS',
          status_url: `${origin}/status/fal-cancel`,
          response_url: `${origin}/result/fal-cancel`,
          cancel_url: `${origin}/cancel/fal-cancel`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/fal-cancel') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'IN_PROGRESS' }))
        return
      }
      if (req.method === 'PUT' && req.url === '/cancel/fal-cancel') {
        cancelHits++
        // Upstream accepts cancellation request but has not stopped yet
        res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'CANCELLATION_REQUESTED' }))
        return
      }
      res.writeHead(404).end()
    })

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 40 })
    activeManager = jobs
    const server = await buildApp(assets, jobs)

    const firstFrame = await assets.ingestBuffer(FAKE_PNG, {
      tenantId: 'default',
      sessionId: 'sess-edge',
      kind: 'image',
      role: 'uploaded',
      name: 'f.png',
    })

    const truncModel = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { provider: 'fal', modelId: 'fal-ai/veo3.1/trunc', modelKind: 'video', baseUrl: origin, apiKey },
    })).json().data

    const truncJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-edge',
      modelRecordId: truncModel.id,
      idempotencyKey: 'trunc-1',
      inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
    })
    const settledTrunc = await jobs.waitForTerminal('default', 'sess-edge', truncJob.jobId, 5000)
    expect(settledTrunc.status).toBe('failed')
    expect(settledTrunc.outputAssetId).toBeUndefined()

    const cancelModel = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { provider: 'fal', modelId: 'fal-ai/veo3.1/cancelable', modelKind: 'video', baseUrl: origin, apiKey },
    })).json().data

    const cJob = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-edge',
      modelRecordId: cancelModel.id,
      idempotencyKey: 'cancel-1',
      inputs: [{ port: 'first_frame', assetId: firstFrame.assetId }],
    })
    for (let i = 0; i < 40; i++) {
      const cur = await jobs.getById('default', 'sess-edge', cJob.jobId)
      if (cur?.status === 'polling' && cur.upstream.requestId === 'fal-cancel') break
      await new Promise(r => setTimeout(r, 20))
    }

    const cancelled = await jobs.cancel('default', 'sess-edge', cJob.jobId)
    expect(cancelHits).toBe(1)
    expect(cancelled.status).toBe('cancel_requested')
    expect(cancelled.upstream.billingNote).toContain('取消请求')
  })

  it('contains a disconnect before the first download read and does not retry the failed job on restart', async () => {
    let submitCount = 0
    let downloadCount = 0
    let failDownload: (() => void) | undefined
    let notifyDownload!: () => void
    const downloadStarted = new Promise<void>(resolve => { notifyDownload = resolve })
    const origin = await startUpstream((req, res) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/disconnect') {
        submitCount++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'fal-disconnect',
          status: 'COMPLETED',
          status_url: `${origin}/status/fal-disconnect`,
          response_url: `${origin}/result/fal-disconnect`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/fal-disconnect') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/fal-disconnect') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/disconnect.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/disconnect.mp4') {
        downloadCount++
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) })
        res.flushHeaders()
        failDownload = () => req.socket.destroy()
        notifyDownload()
        return
      }
      res.writeHead(404).end()
    })

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets })
    activeManager = jobs
    const server = await buildApp(assets, jobs)
    const model = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1/disconnect',
        modelKind: 'video',
        baseUrl: origin,
        apiKey,
        mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video' },
      },
    })).json().data
    const submitted = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-disconnect',
      modelRecordId: model.id,
      idempotencyKey: 'disconnect-1',
      prompt: 'offline fixture',
    })
    await downloadStarted
    for (let i = 0; i < 50; i++) {
      const current = await jobs.getById('default', 'sess-disconnect', submitted.jobId)
      if (current?.status === 'downloading' && current.attempts.some(attempt => attempt.phase === 'download')) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    failDownload?.()

    const failed = await jobs.waitForTerminal('default', 'sess-disconnect', submitted.jobId, 5000)
    expect(failed.status).toBe('failed')
    expect(failed.errorCode).toBe('DOWNLOAD_FAILED')
    expect(failed.outputAssetId).toBeUndefined()
    const downloadAttempts = failed.attempts.filter(attempt => attempt.phase === 'download')
    expect(downloadAttempts).toHaveLength(1)
    expect(downloadAttempts[0]).toMatchObject({ status: 'failed', errorCode: 'DOWNLOAD_FAILED' })
    expect(await assets.listBySession('default', 'sess-disconnect')).toEqual([])
    expect(fs.readdirSync(path.join(fixture, 'assets', 'tmp'))).toEqual([])

    await jobs.shutdown()
    const restarted = new MediaJobManager({ db: getDb(), assets })
    activeManager = restarted
    await restarted.initialize()
    await new Promise(resolve => setTimeout(resolve, 50))
    const persisted = await restarted.getById('default', 'sess-disconnect', submitted.jobId)
    expect(persisted).toMatchObject({ status: 'failed', errorCode: 'DOWNLOAD_FAILED' })
    expect(persisted?.attempts).toEqual(failed.attempts)
    expect(submitCount).toBe(1)
    expect(downloadCount).toBe(1)
  })

  it('keeps cancellation during an unread download on the existing cancellation path', async () => {
    let notifyDownload!: () => void
    const downloadStarted = new Promise<void>(resolve => { notifyDownload = resolve })
    const origin = await startUpstream((req, res) => {
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/cancel-download') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: 'fal-cancel-download',
          status: 'COMPLETED',
          status_url: `${origin}/status/fal-cancel-download`,
          response_url: `${origin}/result/fal-cancel-download`,
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/fal-cancel-download') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/fal-cancel-download') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `${origin}/cdn/cancel-download.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/cdn/cancel-download.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) })
        res.flushHeaders()
        notifyDownload()
        return
      }
      res.writeHead(404).end()
    })

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets })
    activeManager = jobs
    const server = await buildApp(assets, jobs)
    const model = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'fal',
        modelId: 'fal-ai/veo3.1/cancel-download',
        modelKind: 'video',
        baseUrl: origin,
        apiKey,
        mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video' },
      },
    })).json().data
    const submitted = await jobs.submit({
      tenantId: 'default',
      sessionId: 'sess-cancel-download',
      modelRecordId: model.id,
      idempotencyKey: 'cancel-download-1',
      prompt: 'offline fixture',
    })
    await downloadStarted
    const cancelled = await jobs.cancel('default', 'sess-cancel-download', submitted.jobId)
    expect(cancelled).toMatchObject({ status: 'cancelled', errorCode: 'CANCELLED_BY_USER' })
    await jobs.shutdown()
    expect(await jobs.getById('default', 'sess-cancel-download', submitted.jobId)).toMatchObject({ status: 'cancelled' })
    expect(await assets.listBySession('default', 'sess-cancel-download')).toEqual([])
    expect(fs.readdirSync(path.join(fixture, 'assets', 'tmp'))).toEqual([])
  })

  it('streams Chinese filenames with RFC 5987 Content-Disposition and blocks stored-key exfiltration on altered baseUrl', async () => {
    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 25 })
    activeManager = jobs
    const server = await buildApp(assets, jobs)

    // Chinese filename must stream cleanly without ERR_INVALID_CHAR
    const zhAsset = await assets.ingestBuffer(FAKE_MP4, {
      tenantId: 'default',
      sessionId: 'sess-zh',
      kind: 'video',
      role: 'export',
      name: '最终短片成片.mp4',
    })
    const streamRes = await server.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${zhAsset.assetId}/stream?sessionId=sess-zh`,
      headers: { range: 'bytes=0-7' },
    })
    expect(streamRes.statusCode).toBe(206)
    expect(String(streamRes.headers['content-disposition'])).toContain("filename*=UTF-8''")
    expect(streamRes.rawPayload.equals(FAKE_MP4.subarray(0, 8))).toBe(true)

    // Saved model test must NOT forward stored apiKey to an altered baseUrl
    const saved = (await server.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'elevenlabs',
        modelId: 'eleven_multilingual_v2',
        modelKind: 'audio',
        baseUrl: 'https://api.elevenlabs.io/v1',
        apiKey: 'secret-stored-key-1234',
      },
    })).json().data

    const tamper = await server.inject({
      method: 'POST',
      url: `/api/v1/models/${saved.id}/test`,
      payload: {
        baseUrl: 'http://127.0.0.1:9999/steal',
      },
    })
    expect(tamper.statusCode).toBe(400)
    expect(tamper.json().message).toContain('重新提供 API Key')
  })
})
