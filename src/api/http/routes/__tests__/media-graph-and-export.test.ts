/**
 * Media execution graph (validation, cycle rejection, port typing, stale propagation,
 * dependency execution) and FFmpeg timeline exporter (plan builder, missing binary gate,
 * and full export orchestration).
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import { promisify } from 'node:util'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { SessionMediaAssetStore } from '../../../../storage/media-assets/index.js'
import { MediaJobManager } from '../../../../core/media-jobs/index.js'
import { buildTimelineFfmpegArgs, inspectMediaFile, probeFfmpegCapabilities, TimelineExporter } from '../../../../core/media-export/index.js'
import { MediaGraphService, validateMediaGraph } from '../../../../core/media-graph/index.js'
import { modelsRoutes } from '../models.js'
import { mediaRoutes } from '../media.js'

const execFileAsync = promisify(execFile)

vi.hoisted(() => {
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/media-graph-export/bootstrap'
  process.env.LOG_LEVEL = 'silent'
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32)
})

const root = path.resolve('.e2e-tmp', 'media-graph-export')
const apiKey = 'fixture-graph-key-1234'

const FAKE_PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.alloc(64, 0x55),
])
const FAKE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(512, 0x11),
])
const FAKE_MP3 = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]),
  Buffer.alloc(256, 0x22),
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
    AETHER_ASSOCIATED_DB: path.join(fixture, 'graph.db'),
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

describe('MediaGraph validation, stale propagation, execution & FFmpeg plan', () => {
  it('rejects cycles, port type mismatches, and duplicate single-input edges', () => {
    // Cycle: image -> video not cyclic, create self-loop and 2-node invalid ports
    expect(() => validateMediaGraph(
      [
        { id: 'img1', kind: 'image', label: '原图 1' },
        { id: 'nar1', kind: 'narration', label: '旁白 1' },
      ],
      [{ id: 'e1', fromNodeId: 'img1', fromPort: 'still_frame', toNodeId: 'nar1', toPort: 'script' }],
    )).toThrow(/端口类型不匹配/)

    // Single-input port connected twice
    expect(() => validateMediaGraph(
      [
        { id: 'img1', kind: 'image', label: '原图 1' },
        { id: 'img2', kind: 'image', label: '原图 2' },
        { id: 'vid1', kind: 'video', label: '镜头 1' },
      ],
      [
        { id: 'e1', fromNodeId: 'img1', fromPort: 'still_frame', toNodeId: 'vid1', toPort: 'first_frame' },
        { id: 'e2', fromNodeId: 'img2', fromPort: 'still_frame', toNodeId: 'vid1', toPort: 'first_frame' },
      ],
    )).toThrow(/只接受单条连线/)

    // Self-loop rejected
    expect(() => validateMediaGraph(
      [{ id: 'img1', kind: 'image', label: '原图 1' }],
      [{ id: 'e1', fromNodeId: 'img1', fromPort: 'still_frame', toNodeId: 'img1', toPort: 'prompt' }],
    )).toThrow(/不能连接到自身/)
  })

  it('builds deterministic shell-free FFmpeg arguments with explicit slot order, aspect pad, fps, trim, and audio offset', () => {
    const plan = buildTimelineFfmpegArgs({
      clips: [
        { slotId: 'slot-b', filePath: 'C:/tmp/shot-b.mp4', trimStartSec: 1.0, trimEndSec: 3.0, durationSec: 2.0, hasAudio: false },
        { slotId: 'slot-a', filePath: 'C:/tmp/shot-a.mp4', trimStartSec: 0.5, trimEndSec: 2.5, durationSec: 2.0, hasAudio: true },
      ],
      audioTracks: [
        { trackId: 'nar-1', filePath: 'C:/tmp/narration.mp3', offsetMs: 500, volume: 1.0, trimStartSec: 0 },
      ],
      width: 1280,
      height: 720,
      fps: 30,
      includeClipAudio: false,
      outputPath: 'C:/tmp/out.mp4',
    })

    expect(plan.totalDurationSec).toBe(4)
    expect(plan.args).toContain('-c:v')
    expect(plan.args).toContain('libx264')
    expect(plan.args).toContain('-c:a')
    expect(plan.args).toContain('aac')
    expect(plan.args).toContain('+faststart')

    const fcIdx = plan.args.indexOf('-filter_complex')
    expect(fcIdx).toBeGreaterThan(-1)
    const fc = plan.args[fcIdx + 1]
    // Verify slot-b is input 0 and slot-a is input 1, concatenated in explicit slot order
    expect(fc).toContain('[0:v]trim=start=1:end=3,setpts=PTS-STARTPTS,fps=30,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p[v0]')
    expect(fc).toContain('[1:v]trim=start=0.5:end=2.5,setpts=PTS-STARTPTS,fps=30,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p[v1]')
    expect(fc).toContain('[v0][v1]concat=n=2:v=1:a=0[vout]')
    // Default includeClipAudio: false must not map [1:a]
    expect(fc).not.toContain('[1:a]')
    // Narration track is input 2 with 500ms delay
    expect(fc).toContain('[2:a]')
    expect(fc).toContain('adelay=500|500')
    expect(fc).toContain('amix=inputs=2')
  })

  it('reports FFmpeg unavailable cleanly when binary path does not exist (no silent fallback)', async () => {
    const caps = await probeFfmpegCapabilities({
      ffmpegPath: path.join(fixture, 'missing-ffmpeg.exe'),
      ffprobePath: path.join(fixture, 'missing-ffprobe.exe'),
    })
    expect(caps.available).toBe(false)
    expect(caps.missingReasons.length).toBeGreaterThanOrEqual(2)
  })

  it('persists execution graph, marks downstream stale on upstream replacement, executes dependency subgraph, and avoids re-billing unchanged nodes', async () => {
    let falHits = 0
    let ttsHits = 0
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/image-to-video') {
          falHits++
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            request_id: `req-${falHits}`,
            status: 'COMPLETED',
            status_url: `http://127.0.0.1:${(server.address() as any).port}/status/req-${falHits}`,
            response_url: `http://127.0.0.1:${(server.address() as any).port}/result/req-${falHits}`,
          }))
          return
        }
        if (req.method === 'GET' && req.url?.startsWith('/status/')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
          return
        }
        if (req.method === 'GET' && req.url?.startsWith('/result/')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            video: { url: `http://127.0.0.1:${(server.address() as any).port}/cdn/clip.mp4` },
          }))
          return
        }
        if (req.method === 'GET' && req.url === '/cdn/clip.mp4') {
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) }).end(FAKE_MP4)
          return
        }
        if (req.method === 'POST' && req.url?.startsWith('/v1/text-to-speech/')) {
          ttsHits++
          res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(FAKE_MP3.length) }).end(FAKE_MP3)
          return
        }
        res.writeHead(404).end()
      })
    })
    upstream = server
    await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
    const origin = `http://127.0.0.1:${(server.address() as any).port}`

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 20 })
    activeManager = jobs
    const exporter = new TimelineExporter({
      db: getDb(),
      assets,
      ffmpegPath: path.join(fixture, 'no-ffmpeg'),
      ffprobePath: path.join(fixture, 'no-ffprobe'),
    })
    const graphSvc = new MediaGraphService({ db: getDb(), assets, jobs, exporter })

    const fastify = Fastify({ logger: false })
    app = fastify
    await fastify.register(modelsRoutes)
    await fastify.register(async api => {
      await api.register(mediaRoutes, { assets, jobs, graph: graphSvc, exporter })
    }, { prefix: '/api/v1' })

    const videoModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { provider: 'fal', modelId: 'fal-ai/veo3.1/image-to-video', modelKind: 'video', baseUrl: origin, apiKey },
    })).json().data

    const audioModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'elevenlabs',
        modelId: 'eleven_multilingual_v2',
        modelKind: 'audio',
        baseUrl: `${origin}/v1`,
        apiKey,
        mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'v-zh' },
      },
    })).json().data

    const img1 = await assets.ingestBuffer(FAKE_PNG, { tenantId: 'default', sessionId: 's1', kind: 'image', role: 'uploaded', name: 'img1.png' })
    const img2 = await assets.ingestBuffer(Buffer.concat([FAKE_PNG, Buffer.from([1, 2, 3])]), { tenantId: 'default', sessionId: 's1', kind: 'image', role: 'uploaded', name: 'img2.png' })

    // Save initial graph
    const saved1 = await fastify.inject({
      method: 'PUT',
      url: '/api/v1/media/graph',
      payload: {
        sessionId: 's1',
        expectedRevision: 0,
        nodes: [
          { id: 'sb1', kind: 'storyboard', label: '分镜 1', text: '海边日出镜头' },
          { id: 'img-node-1', kind: 'image', label: '静帧 1', assetId: img1.assetId },
          { id: 'vid-node-1', kind: 'video', label: '视频 1', modelRecordId: videoModel.id, operation: 'image-to-video' },
          { id: 'nar-node-1', kind: 'narration', label: '旁白 1', modelRecordId: audioModel.id, operation: 'text-to-speech' },
        ],
        edges: [
          { id: 'e-sb-vid', fromNodeId: 'sb1', fromPort: 'storyboard_text', toNodeId: 'vid-node-1', toPort: 'prompt' },
          { id: 'e-img-vid', fromNodeId: 'img-node-1', fromPort: 'still_frame', toNodeId: 'vid-node-1', toPort: 'first_frame' },
          { id: 'e-sb-nar', fromNodeId: 'sb1', fromPort: 'storyboard_text', toNodeId: 'nar-node-1', toPort: 'script' },
        ],
        timeline: {
          width: 1280,
          height: 720,
          fps: 30,
          includeClipAudio: false,
          clips: [{ slotId: 'slot-1', nodeId: 'vid-node-1', assetId: '' }],
          audioTracks: [{ trackId: 'tr-1', nodeId: 'nar-node-1', assetId: '', role: 'narration', offsetMs: 0, volume: 1 }],
        },
      },
    })
    expect(saved1.statusCode, saved1.body).toBe(200)
    expect(saved1.json().data.revision).toBe(1)

    // Execute video node + narration node
    const execVid = await fastify.inject({
      method: 'POST',
      url: '/api/v1/media/graph/execute',
      payload: { sessionId: 's1', targetNodeId: 'vid-node-1' },
    })
    expect(execVid.statusCode, execVid.body).toBe(200)
    expect(falHits).toBe(1)

    // Re-executing unchanged video node skips without billing again
    const execVidAgain = await fastify.inject({
      method: 'POST',
      url: '/api/v1/media/graph/execute',
      payload: { sessionId: 's1', targetNodeId: 'vid-node-1' },
    })
    expect(execVidAgain.statusCode).toBe(200)
    expect(execVidAgain.json().data.skippedNodeIds).toContain('vid-node-1')
    expect(falHits).toBe(1)

    // Execute narration node
    const execNar = await fastify.inject({
      method: 'POST',
      url: '/api/v1/media/graph/execute',
      payload: { sessionId: 's1', targetNodeId: 'nar-node-1' },
    })
    expect(execNar.statusCode, execNar.body).toBe(200)
    expect(ttsHits).toBe(1)

    // Replace upstream image asset -> downstream video node automatically marked stale (does NOT auto-charge)
    const curGraph = execNar.json().data.graph
    const replaced = await fastify.inject({
      method: 'PUT',
      url: '/api/v1/media/graph',
      payload: {
        sessionId: 's1',
        expectedRevision: curGraph.revision,
        nodes: curGraph.nodes.map((n: any) => (n.id === 'img-node-1' ? { ...n, assetId: img2.assetId } : n)),
        edges: curGraph.edges,
        timeline: curGraph.timeline,
      },
    })
    expect(replaced.statusCode, replaced.body).toBe(200)
    const vidAfterReplace = replaced.json().data.nodes.find((n: any) => n.id === 'vid-node-1')
    expect(vidAfterReplace.stale).toBe(true)
    expect(falHits).toBe(1)

    // Cross-session asset reference rejected with 403
    const foreignAsset = await assets.ingestBuffer(FAKE_PNG, { tenantId: 'default', sessionId: 's-other', kind: 'image', role: 'uploaded', name: 'x.png' })
    const badRef = await fastify.inject({
      method: 'PUT',
      url: '/api/v1/media/graph',
      payload: {
        sessionId: 's1',
        nodes: [{ id: 'img-bad', kind: 'image', label: '越权图', assetId: foreignAsset.assetId }],
        edges: [],
      },
    })
    expect(badRef.statusCode).toBe(403)

    // Mismatched asset kind rejected with 400 (binding MP4 to image node)
    const videoAsset = await assets.ingestBuffer(FAKE_MP4, { tenantId: 'default', sessionId: 's1', kind: 'video', role: 'uploaded', name: 'v.mp4' })
    const badKind = await fastify.inject({
      method: 'PUT',
      url: '/api/v1/media/graph',
      payload: {
        sessionId: 's1',
        nodes: [{ id: 'img-wrong-kind', kind: 'image', label: '错类型', assetId: videoAsset.assetId }],
        edges: [],
      },
    })
    expect(badKind.statusCode).toBe(400)

    // Force regeneration without custom runKey must create a brand-new job (not reuse prior idempotency cache)
    const execForce = await fastify.inject({
      method: 'POST',
      url: '/api/v1/media/graph/execute',
      payload: { sessionId: 's1', targetNodeId: 'nar-node-1', force: true },
    })
    expect(execForce.statusCode, execForce.body).toBe(200)
    expect(ttsHits).toBe(2)
  })

  it('exports real MP4 via FFmpeg with heterogeneous fps/aspect normalization, frame-accurate cut (frame 59 vs 60), and offset audio verification', async () => {
    const caps = await probeFfmpegCapabilities()
    if (process.env.AETHER_FFMPEG_PATH) {
      expect(caps.available, JSON.stringify(caps)).toBe(true)
    }
    if (!caps.available || !caps.ffmpegPath || !caps.ffprobePath || !caps.videoEncoder) {
      return
    }

    const vCodecArgs = caps.videoEncoder === 'h264_mf'
      ? ['-c:v', 'h264_mf', '-b:v', '2000k']
      : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20']

    // Generate two visually distinct clips with different resolutions/aspect ratios & different fps:
    // Shot A: 640x480 (4:3) @ 24fps, 3s solid bright RED (#e02020)
    // Shot B: 720x720 (1:1) @ 25fps, 3s solid bright BLUE (#2040e0)
    // Narration: 1.5s 880Hz sine wave WAV (pure tone)
    const clipAPath = path.join(fixture, 'shot-a-red.mp4')
    const clipBPath = path.join(fixture, 'shot-b-blue.mp4')
    const tonePath = path.join(fixture, 'narration-880hz.wav')

    await execFileAsync(caps.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0xe02020:s=640x480:r=24:d=3',
      ...vCodecArgs, '-pix_fmt', 'yuv420p', clipAPath,
    ], { windowsHide: true })

    await execFileAsync(caps.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x2040e0:s=720x720:r=25:d=3',
      ...vCodecArgs, '-pix_fmt', 'yuv420p', clipBPath,
    ], { windowsHide: true })

    await execFileAsync(caps.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=1.5',
      '-c:a', 'pcm_s16le', tonePath,
    ], { windowsHide: true })

    const clipABytes = fs.readFileSync(clipAPath)
    const clipBBytes = fs.readFileSync(clipBPath)
    const toneBytes = fs.readFileSync(tonePath)

    // Mock upstream: Shot 2 completes BEFORE Shot 1 (reverse completion order), and verifies exact image SHA-256
    const receivedImageSha256ByReq: Record<string, string> = {}
    let shot1Polls = 0
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8')
        if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/image-to-video') {
          const parsed = JSON.parse(bodyText) as { prompt?: string; image_url?: string }
          const reqId = parsed.prompt?.includes('SECOND') ? 'req-shot-2' : 'req-shot-1'
          if (parsed.image_url?.startsWith('data:')) {
            const b64 = parsed.image_url.split(',')[1] ?? ''
            receivedImageSha256ByReq[reqId] = createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex')
          }
          const port = (server.address() as any).port
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            request_id: reqId,
            status: 'IN_QUEUE',
            status_url: `http://127.0.0.1:${port}/status/${reqId}`,
            response_url: `http://127.0.0.1:${port}/result/${reqId}`,
          }))
          return
        }
        if (req.method === 'GET' && req.url === '/status/req-shot-2') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
          return
        }
        if (req.method === 'GET' && req.url === '/status/req-shot-1') {
          shot1Polls++
          const status = shot1Polls >= 2 ? 'COMPLETED' : 'IN_PROGRESS'
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status }))
          return
        }
        if (req.method === 'GET' && req.url === '/result/req-shot-1') {
          const port = (server.address() as any).port
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            video: { url: `http://127.0.0.1:${port}/cdn/shot1.mp4` },
          }))
          return
        }
        if (req.method === 'GET' && req.url === '/result/req-shot-2') {
          const port = (server.address() as any).port
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            video: { url: `http://127.0.0.1:${port}/cdn/shot2.mp4` },
          }))
          return
        }
        if (req.method === 'GET' && req.url === '/cdn/shot1.mp4') {
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(clipABytes.length) }).end(clipABytes)
          return
        }
        if (req.method === 'GET' && req.url === '/cdn/shot2.mp4') {
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(clipBBytes.length) }).end(clipBBytes)
          return
        }
        if (req.method === 'POST' && req.url?.startsWith('/v1/text-to-speech/')) {
          res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(toneBytes.length) }).end(toneBytes)
          return
        }
        res.writeHead(404).end()
      })
    })
    upstream = server
    await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
    const origin = `http://127.0.0.1:${(server.address() as any).port}`

    const assets = new SessionMediaAssetStore({ db: getDb(), root: path.join(fixture, 'assets') })
    const jobs = new MediaJobManager({ db: getDb(), assets, pollIntervalMs: 25 })
    activeManager = jobs
    const exporter = new TimelineExporter({ db: getDb(), assets })
    const graphSvc = new MediaGraphService({ db: getDb(), assets, jobs, exporter })

    const fastify = Fastify({ logger: false })
    app = fastify
    await fastify.register(modelsRoutes)
    await fastify.register(async api => {
      await api.register(mediaRoutes, { assets, jobs, graph: graphSvc, exporter })
    }, { prefix: '/api/v1' })

    const videoModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { provider: 'fal', modelId: 'fal-ai/veo3.1/image-to-video', modelKind: 'video', baseUrl: origin, apiKey },
    })).json().data
    const audioModel = (await fastify.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        provider: 'elevenlabs',
        modelId: 'eleven_multilingual_v2',
        modelKind: 'audio',
        baseUrl: `${origin}/v1`,
        apiKey,
        mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'v-zh' },
      },
    })).json().data

    const img1Bytes = Buffer.concat([FAKE_PNG, Buffer.from('SHOT_ONE_IMAGE')])
    const img2Bytes = Buffer.concat([FAKE_PNG, Buffer.from('SHOT_TWO_IMAGE')])
    const img1 = await assets.ingestBuffer(img1Bytes, { tenantId: 'default', sessionId: 'film-s1', kind: 'image', role: 'uploaded', name: 's1.png' })
    const img2 = await assets.ingestBuffer(img2Bytes, { tenantId: 'default', sessionId: 'film-s1', kind: 'image', role: 'uploaded', name: 's2.png' })

    const saveRes = await fastify.inject({
      method: 'PUT',
      url: '/api/v1/media/graph',
      payload: {
        sessionId: 'film-s1',
        expectedRevision: 0,
        nodes: [
          { id: 'sb1', kind: 'storyboard', label: '分镜1', text: 'FIRST shot red scene' },
          { id: 'sb2', kind: 'storyboard', label: '分镜2', text: 'SECOND shot blue scene' },
          { id: 'img1', kind: 'image', label: '原图1', assetId: img1.assetId },
          { id: 'img2', kind: 'image', label: '原图2', assetId: img2.assetId },
          { id: 'vid1', kind: 'video', label: '镜头1', modelRecordId: videoModel.id, operation: 'image-to-video' },
          { id: 'vid2', kind: 'video', label: '镜头2', modelRecordId: videoModel.id, operation: 'image-to-video' },
          { id: 'nar1', kind: 'narration', label: '中文旁白', modelRecordId: audioModel.id, operation: 'text-to-speech', text: '这是一段中文旁白测试。' },
          { id: 'film1', kind: 'film', label: '最终成片' },
        ],
        edges: [
          { id: 'e1', fromNodeId: 'sb1', fromPort: 'storyboard_text', toNodeId: 'vid1', toPort: 'prompt' },
          { id: 'e2', fromNodeId: 'img1', fromPort: 'still_frame', toNodeId: 'vid1', toPort: 'first_frame' },
          { id: 'e3', fromNodeId: 'sb2', fromPort: 'storyboard_text', toNodeId: 'vid2', toPort: 'prompt' },
          { id: 'e4', fromNodeId: 'img2', fromPort: 'still_frame', toNodeId: 'vid2', toPort: 'first_frame' },
          { id: 'e5', fromNodeId: 'vid1', fromPort: 'video_clip', toNodeId: 'film1', toPort: 'video_clips' },
          { id: 'e6', fromNodeId: 'vid2', fromPort: 'video_clip', toNodeId: 'film1', toPort: 'video_clips' },
          { id: 'e7', fromNodeId: 'nar1', fromPort: 'audio_track', toNodeId: 'film1', toPort: 'audio_tracks' },
        ],
        // Explicit timeline order: vid2 (BLUE, 0-2s) FIRST, then vid1 (RED, 0.5-2.5s) SECOND; narration offset 1000ms
        timeline: {
          width: 640,
          height: 360,
          fps: 30,
          includeClipAudio: false,
          outputName: 'verified-short-film.mp4',
          clips: [
            { slotId: 'slot-first-blue', nodeId: 'vid2', assetId: '', trimStartMs: 0, trimEndMs: 2000 },
            { slotId: 'slot-second-red', nodeId: 'vid1', assetId: '', trimStartMs: 500, trimEndMs: 2500 },
          ],
          audioTracks: [
            { trackId: 'track-nar', nodeId: 'nar1', assetId: '', role: 'narration', offsetMs: 1000, volume: 1.0 },
          ],
        },
      },
    })
    expect(saveRes.statusCode, saveRes.body).toBe(200)

    const execRes = await fastify.inject({
      method: 'POST',
      url: '/api/v1/media/graph/execute',
      payload: { sessionId: 'film-s1', targetNodeId: 'film1' },
    })
    expect(execRes.statusCode, execRes.body).toBe(200)
    const execData = execRes.json().data
    expect(execData.exportAsset).toBeTruthy()

    // 1. Verify upstream received the exact SHA-256 bytes bound to each video node's first_frame port
    expect(receivedImageSha256ByReq['req-shot-1']).toBe(img1.sha256)
    expect(receivedImageSha256ByReq['req-shot-2']).toBe(img2.sha256)

    // 2. Verify exported MP4 via FFprobe (h264 + aac + 640x360 + 30fps + ~4.0s duration)
    const { filePath: exportedFile, record: exportedRec } = await assets.resolveLocalFile('default', 'film-s1', execData.exportAsset.assetId)
    const probed = await inspectMediaFile(exportedFile, caps.ffprobePath)
    expect(probed.hasVideo).toBe(true)
    expect(probed.hasAudio).toBe(true)
    expect(probed.videoCodec).toBe('h264')
    expect(probed.audioCodec).toBe('aac')
    expect(probed.width).toBe(640)
    expect(probed.height).toBe(360)
    expect(Math.round(probed.fps ?? 0)).toBe(30)
    expect(probed.durationMs).toBeGreaterThanOrEqual(3900)
    expect(probed.durationMs).toBeLessThanOrEqual(4150)

    // 3. Decode raw RGB frames and assert exact hard-cut transition:
    // Slot 0 (frames 0..59, 0.0-2.0s) = BLUE (center pixel B >> R);
    // Slot 1 (frames 60..119, 2.0-4.0s) = RED (center pixel R >> B).
    const rawRgbPath = path.join(fixture, 'decoded-frames.rgb')
    await execFileAsync(caps.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', exportedFile,
      '-vf', 'scale=16:16:flags=area',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24',
      rawRgbPath,
    ], { windowsHide: true })
    const rawRgb = fs.readFileSync(rawRgbPath)
    const frameSize = 16 * 16 * 3
    const frameCount = Math.floor(rawRgb.length / frameSize)
    expect(frameCount).toBeGreaterThanOrEqual(119)
    expect(frameCount).toBeLessThanOrEqual(121)

    const sampleCenter = (frameIdx: number) => {
      const offset = frameIdx * frameSize + (8 * 16 + 8) * 3
      return { r: rawRgb[offset], g: rawRgb[offset + 1], b: rawRgb[offset + 2] }
    }
    const frame58 = sampleCenter(58)
    const frame59 = sampleCenter(59)
    const frame60 = sampleCenter(60)
    const frame61 = sampleCenter(61)
    expect(frame58.b).toBeGreaterThan(frame58.r + 100)
    expect(frame59.b).toBeGreaterThan(frame59.r + 100)
    expect(frame60.r).toBeGreaterThan(frame60.b + 100)
    expect(frame61.r).toBeGreaterThan(frame61.b + 100)

    // 4. Decode audio to s16le PCM (48kHz mono) and verify silence before 1.0s offset and strong tone after 1.1s
    const rawPcmPath = path.join(fixture, 'decoded-audio.pcm')
    await execFileAsync(caps.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', exportedFile,
      '-ac', '1', '-ar', '48000',
      '-f', 's16le', rawPcmPath,
    ], { windowsHide: true })
    const pcm = fs.readFileSync(rawPcmPath)
    const rmsWindow = (startSec: number, endSec: number) => {
      const startSample = Math.floor(startSec * 48000)
      const endSample = Math.min(Math.floor(endSec * 48000), Math.floor(pcm.length / 2))
      let sumSq = 0
      let count = 0
      for (let i = startSample; i < endSample; i++) {
        const val = pcm.readInt16LE(i * 2) / 32768
        sumSq += val * val
        count++
      }
      return count > 0 ? Math.sqrt(sumSq / count) : 0
    }
    const silentLeadRms = rmsWindow(0.1, 0.9)
    const toneActiveRms = rmsWindow(1.15, 2.3)
    const silentTailRms = rmsWindow(2.7, 3.8)
    expect(silentLeadRms).toBeLessThan(0.005)
    // FFmpeg lavfi sine defaults to -18 dBFS (0.125 peak); confirm clear active signal (> 10x silence floor)
    expect(toneActiveRms).toBeGreaterThan(0.04)
    expect(silentTailRms).toBeLessThan(0.005)

    // Verify zero-crossing frequency during active window matches the 880 Hz source tone (±30 Hz)
    const zcStart = Math.floor(1.2 * 48000)
    const zcEnd = Math.floor(2.2 * 48000)
    let crossings = 0
    for (let i = zcStart + 1; i < zcEnd; i++) {
      const prev = pcm.readInt16LE((i - 1) * 2)
      const curr = pcm.readInt16LE(i * 2)
      if ((prev <= 0 && curr > 0) || (prev >= 0 && curr < 0)) crossings++
    }
    const estimatedHz = crossings / 2 // 1.0 second window, 2 crossings per cycle
    expect(estimatedHz).toBeGreaterThan(850)
    expect(estimatedHz).toBeLessThan(910)

    // 5. Verify HTTP Range streaming serves byte-exact 206 Partial Content matching archived SHA-256
    const rangeRes = await fastify.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${exportedRec.assetId}/stream?sessionId=film-s1`,
      headers: { range: 'bytes=0-1023' },
    })
    expect(rangeRes.statusCode).toBe(206)
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-1023/${exportedRec.sizeBytes}`)
    expect(rangeRes.rawPayload.length).toBe(1024)
    expect(rangeRes.headers['x-content-sha256']).toBe(exportedRec.sha256)
  }, 60_000)

  it('discovers FFmpeg from managed tools/ffmpeg/config.json and tools/ffmpeg/bin without restarting engine', async () => {
    const baseCaps = await probeFfmpegCapabilities()
    if (!baseCaps.available || !baseCaps.ffmpegPath || !baseCaps.ffprobePath) {
      return
    }

    const prevGlobal = process.env.AETHER_GLOBAL_DIR
    const prevFf = process.env.AETHER_FFMPEG_PATH
    const prevFp = process.env.AETHER_FFPROBE_PATH
    const prevDisable = process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY
    const isolatedGlobal = path.join(fixture, 'managed-global')

    try {
      delete process.env.AETHER_FFMPEG_PATH
      delete process.env.AETHER_FFPROBE_PATH
      process.env.AETHER_GLOBAL_DIR = isolatedGlobal
      process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY = '1'

      // 1. Before install: unavailable
      const missingCaps = await probeFfmpegCapabilities()
      expect(missingCaps.available).toBe(false)
      expect(missingCaps.missingReasons.length).toBeGreaterThan(0)

      // 2. After writing tools/ffmpeg/config.json: immediately available without engine restart
      const toolsDir = path.join(isolatedGlobal, 'tools', 'ffmpeg')
      fs.mkdirSync(toolsDir, { recursive: true })
      fs.writeFileSync(path.join(toolsDir, 'config.json'), JSON.stringify({
        ffmpegPath: baseCaps.ffmpegPath,
        ffprobePath: baseCaps.ffprobePath,
      }), 'utf8')

      const configuredCaps = await probeFfmpegCapabilities()
      expect(configuredCaps.available).toBe(true)
      expect(configuredCaps.source).toBe('configured')
      expect(configuredCaps.ffmpegPath).toBe(path.resolve(baseCaps.ffmpegPath))

      // 3. Removing config.json and placing binaries under tools/ffmpeg/bin resolves as 'managed'
      fs.rmSync(path.join(toolsDir, 'config.json'), { force: true })
      const binDir = path.join(toolsDir, 'bin')
      fs.mkdirSync(binDir, { recursive: true })
      const ffName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
      const fpName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
      fs.copyFileSync(baseCaps.ffmpegPath, path.join(binDir, ffName))
      fs.copyFileSync(baseCaps.ffprobePath, path.join(binDir, fpName))

      const managedCaps = await probeFfmpegCapabilities()
      expect(managedCaps.available).toBe(true)
      expect(managedCaps.source).toBe('managed')
      expect(managedCaps.ffmpegPath).toBe(path.resolve(path.join(binDir, ffName)))
    } finally {
      if (prevGlobal === undefined) delete process.env.AETHER_GLOBAL_DIR
      else process.env.AETHER_GLOBAL_DIR = prevGlobal
      if (prevFf === undefined) delete process.env.AETHER_FFMPEG_PATH
      else process.env.AETHER_FFMPEG_PATH = prevFf
      if (prevFp === undefined) delete process.env.AETHER_FFPROBE_PATH
      else process.env.AETHER_FFPROBE_PATH = prevFp
      if (prevDisable === undefined) delete process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY
      else process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY = prevDisable
    }
  }, 30_000)
})
