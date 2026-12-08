import fs from 'node:fs'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import { createCanvas } from '@napi-rs/canvas'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyMultipart from '@fastify/multipart'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'
import { mediaRoutes } from '../media.js'
import type { FinalResult } from '../../../../core/final-result.js'

vi.hoisted(() => {
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/delegated-media-tools/test-profile'
  process.env.ENCRYPTION_KEY = 'ae'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})

const root = path.resolve('.e2e-tmp/delegated-media-tools/engine-integration')
const PNG_A = createCanvas(12, 8).toBuffer('image/png')
const PNG_B = createCanvas(16, 10).toBuffer('image/png')
const FAKE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42'),
  Buffer.alloc(1024, 0x33),
])
const FAKE_MP3 = Buffer.concat([
  Buffer.from('ID3'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  Buffer.alloc(512, 0x22),
])
const FAKE_WAV = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0x04, 0x00, 0x00]),
  Buffer.from('WAVEfmt '),
  Buffer.alloc(1024, 0x11),
])

let fixture: string
let project: string
let base: string
let app: FastifyInstance
let upstream: Server

type Scenario = 'video-t2v' | 'video-flf' | 'audio-tts' | 'audio-stt' | 'audio-music' | 'plain'
let scenario: Scenario = 'video-t2v'
const observedChatTools: string[][] = []
const observedVideoBodies: Record<string, unknown>[] = []
const observedTtsBodies: Record<string, unknown>[] = []
const observedMusicBodies: Record<string, unknown>[] = []
let observedSttHits = 0

async function setup() {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  project = path.join(fixture, 'project')
  fs.mkdirSync(project)
  scenario = 'video-t2v'
  observedChatTools.length = 0
  observedVideoBodies.length = 0
  observedTtsBodies.length = 0
  observedMusicBodies.length = 0
  observedSttHits = 0

  upstream = createServer(async (req, res) => {
    const url = req.url ?? ''
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks)

    // Custom fal-compatible endpoint supporting all 3 video operations
    if (req.method === 'POST' && url === '/fal/comfy/minimax-h3/image-to-video') {
      const body = JSON.parse(raw.toString() || '{}') as Record<string, unknown>
      observedVideoBodies.push(body)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        request_id: 'req-video-1',
        status: 'COMPLETED',
        status_url: `${base}/fal/status/req-video-1`,
        response_url: `${base}/fal/result/req-video-1`,
      }))
      return
    }
    if (req.method === 'GET' && url === '/fal/status/req-video-1') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
      return
    }
    if (req.method === 'GET' && url === '/fal/result/req-video-1') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        video: { url: `${base}/fal/files/out.mp4`, content_type: 'video/mp4' },
      }))
      return
    }
    if (req.method === 'GET' && url === '/fal/files/out.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(FAKE_MP4.length) }).end(FAKE_MP4)
      return
    }

    // Custom fal-queue music endpoint (minimax/music-3)
    if (req.method === 'GET' && url === '/fal/models/minimax%2Fmusic-3') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'minimax/music-3' }))
      return
    }
    if (req.method === 'POST' && url === '/fal/minimax/music-3') {
      const body = JSON.parse(raw.toString() || '{}') as Record<string, unknown>
      observedMusicBodies.push(body)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        request_id: 'req-music-1',
        status: 'COMPLETED',
        status_url: `${base}/fal/status/req-music-1`,
        response_url: `${base}/fal/result/req-music-1`,
      }))
      return
    }
    if (req.method === 'GET' && url === '/fal/status/req-music-1') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
      return
    }
    if (req.method === 'GET' && url === '/fal/result/req-music-1') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        audio: { url: `${base}/fal/files/out-music.mp3`, content_type: 'audio/mpeg' },
        duration: 10.0,
      }))
      return
    }
    if (req.method === 'GET' && url === '/fal/files/out-music.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(FAKE_MP3.length) }).end(FAKE_MP3)
      return
    }

    // ElevenLabs TTS
    if (req.method === 'POST' && url.startsWith('/tts/text-to-speech/voice-zh')) {
      observedTtsBodies.push(JSON.parse(raw.toString() || '{}'))
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(FAKE_MP3.length) }).end(FAKE_MP3)
      return
    }

    // OpenAI Whisper STT
    if (req.method === 'POST' && url === '/stt/audio/transcriptions') {
      observedSttHits++
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        text: '测试转写成功，这是一段旁白。',
        segments: [
          { id: 0, start: 0, end: 1.8, text: '测试转写成功，' },
          { id: 1, start: 1.8, end: 3.5, text: '这是一段旁白。' },
        ],
      }))
      return
    }

    if (url !== '/chat/chat/completions') {
      res.writeHead(404).end()
      return
    }

    const body = JSON.parse(raw.toString() || '{}')
    observedChatTools.push((body.tools ?? []).map((t: { function: { name: string } }) => t.function.name))
    const toolTurns = (body.messages ?? []).filter((m: { role: string }) => m.role === 'tool').length

    let delta: Record<string, unknown>
    let finishReason = 'stop'

    if (scenario !== 'plain' && toolTurns === 0) {
      finishReason = 'tool_calls'
      if (scenario === 'video-t2v') {
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-vid-t2v',
            type: 'function',
            function: { name: 'generate_video', arguments: JSON.stringify({ prompt: '海浪拍打沙滩，航拍镜头缓慢推近', duration: '5s' }) },
          }],
        }
      } else if (scenario === 'video-flf') {
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-vid-flf',
            type: 'function',
            function: {
              name: 'generate_video',
              arguments: JSON.stringify({
                prompt: '从首帧平滑过渡到尾帧',
                firstFramePath: 'frame-a.png',
                lastFramePath: 'frame-b.png',
              }),
            },
          }],
        }
      } else if (scenario === 'audio-tts') {
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-audio-tts',
            type: 'function',
            function: { name: 'generate_audio', arguments: JSON.stringify({ text: '欢迎来到新世界。' }) },
          }],
        }
      } else if (scenario === 'audio-music') {
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-audio-music',
            type: 'function',
            function: {
              name: 'generate_music',
              arguments: JSON.stringify({
                prompt: '温暖钢琴与弦乐，62 BPM，电影感纯音乐',
                lyrics: '[Instrumental]',
                duration: '10s',
              }),
            },
          }],
        }
      } else {
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-audio-stt',
            type: 'function',
            function: { name: 'transcribe_audio', arguments: JSON.stringify({ audioPath: 'clip.wav', timestamps: true }) },
          }],
        }
      }
    } else {
      const lastTool = (body.messages ?? []).filter((m: { role: string }) => m.role === 'tool').at(-1)
      delta = {
        role: 'assistant',
        content: lastTool ? `任务完成：${String(lastTool.content).slice(0, 120)}` : '普通回复完成。',
      }
    }

    const chunk = { id: 'fixture-media-chat', model: body.model, choices: [{ index: 0, delta, finish_reason: finishReason }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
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
    LLM_SUMMARIZE_MODEL: '',
  })) {
    vi.stubEnv(k, v)
  }

  await initDb()
  app = Fastify({ logger: false, ajv: { customOptions: { allowUnionTypes: true } } })
  app.addHook('onRequest', async (_request, reply) => { reply.raw.setTimeout = () => reply.raw })
  await app.register(fastifyMultipart)
  await app.register((await import('../workspace.js')).workspaceRoutes)
  await app.register(modelsRoutes)
  await app.register(modelGatewayRoutes)
  await app.register(async api => {
    await api.register(mediaRoutes)
  }, { prefix: '/api/v1' })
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
    await new Promise<void>(ok => upstream.close(() => ok()))
  }
  vi.unstubAllEnvs()
  if (fixture && fs.existsSync(fixture)) {
    fs.rmSync(fixture, { recursive: true, maxRetries: 8, retryDelay: 50 })
  }
})

async function createCatalog() {
  const save = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload })
    expect(res.statusCode, res.body).toBe(200)
    const id = res.json().data.id as string
    const enable = await app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload: { isEnabled: true } })
    expect(enable.statusCode, enable.body).toBe(200)
    return id
  }

  const chat = await save({
    modelId: 'regular-text',
    modelKind: 'chat',
    provider: 'custom',
    apiFormat: 'openai',
    baseUrl: base + '/chat',
    apiKey: 'chat-fixture-secret-key-123456',
  })
  const video = await save({
    modelId: 'comfy/minimax-h3/image-to-video',
    modelKind: 'video',
    provider: 'custom',
    baseUrl: base + '/fal',
    apiKey: 'fal-local-fixture-secret-key-1234',
    mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video', duration: '6s' },
  })
  const tts = await save({
    modelId: 'eleven_multilingual_v2',
    modelKind: 'audio',
    provider: 'elevenlabs',
    baseUrl: base + '/tts',
    apiKey: 'elevenlabs-fixture-secret-key-123',
    mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-zh', outputFormat: 'mp3_44100_128' },
  })
  const stt = await save({
    modelId: 'whisper-1',
    modelKind: 'audio',
    provider: 'openai',
    baseUrl: base + '/stt',
    apiKey: 'whisper-stt-fixture-secret-key-12',
    mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription', responseFormat: 'verbose_json', timestamps: true },
  })
  const music = await save({
    modelId: 'minimax/music-3',
    modelKind: 'audio',
    provider: 'openai',
    baseUrl: base + '/fal',
    apiKey: 'fal-music-fixture-secret-key-1234',
    mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '10s' },
  })
  return { chat, video, tts, stt, music }
}

function expectIncrementalMediaDelivery(body: string, mimeType: string): FinalResult {
  const frames = body.split('\n').filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice(6)) as Record<string, unknown>)
  const resultIndexes = frames.flatMap((frame, index) => frame.finalResult ? [index] : [])
  expect(resultIndexes.length).toBeGreaterThanOrEqual(2)
  const incremental = frames[resultIndexes[0]].finalResult as FinalResult
  expect(incremental).toMatchObject({ schemaVersion: 1, text: '', incremental: 'generated-media' })
  expect(incremental.items[0].toolCallId).toBeTruthy()
  expect(incremental.items).toHaveLength(1)
  expect(incremental.items[0]).toMatchObject({ mimeType })
  expect(incremental.items[0].mediaAssetId).toBeTruthy()
  expect(incremental.assistantMessageId).toBeTruthy()
  expect(incremental.publishedAt).toEqual(expect.any(Number))
  const toolEndIndex = frames.findIndex(frame => frame.toolEnd)
  expect(toolEndIndex).toBeGreaterThan(resultIndexes[0])
  const final = frames[resultIndexes.at(-1)!].finalResult as FinalResult
  expect(final.text).not.toBe('')
  expect(final.items).toEqual(incremental.items)
  return incremental
}

describe('delegated video & audio chat tools', () => {
  beforeEach(() => setup())

  it('advertises delegated media capabilities and executes generate_video (t2v + first-last-frame on custom endpoint)', async () => {
    const caps = (await app.inject('/api/v1/model-gateways/capabilities')).json().data
    expect(caps).toMatchObject({
      delegatedVideoGeneration: true,
      delegatedAudioGeneration: true,
      delegatedAudioTranscription: true,
      delegatedAudioMusicGeneration: true,
    })

    const { chat, video } = await createCatalog()

    // 1. Text-to-video on custom comfy/minimax-h3/image-to-video endpoint
    scenario = 'video-t2v'
    const res1 = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '帮我生成一个海浪视频',
        sessionId: 'sess-video-1',
        model: chat,
        videoGenerationModelRef: video,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(res1.statusCode, res1.body).toBe(200)
    const streamedVideo = expectIncrementalMediaDelivery(res1.body, 'video/mp4')
    expect(observedChatTools[0]).toContain('generate_video')
    expect(observedVideoBodies).toHaveLength(1)
    expect(observedVideoBodies[0]).toMatchObject({ prompt: '海浪拍打沙滩，航拍镜头缓慢推近', duration: '5s' })
    expect(observedVideoBodies[0].image_url).toBeUndefined()

    const videoDir = path.join(project, '生成视频')
    const savedVideos = fs.readdirSync(videoDir)
    expect(savedVideos).toHaveLength(1)
    expect(fs.readFileSync(path.join(videoDir, savedVideos[0]))).toEqual(FAKE_MP4)

    const snap1 = (await app.inject('/chat/snapshot?sessionId=sess-video-1')).json().data
    expect(snap1.run.status).toBe('succeeded')
    const results1 = (snap1.history as Array<{ metadata?: { finalResult?: FinalResult } }>)
      .flatMap(m => m.metadata?.finalResult ? [m.metadata.finalResult] : [])
    expect(results1).toHaveLength(1)
    const videoItem = results1[0].items.find(i => i.mimeType === 'video/mp4')
    expect(videoItem?.mediaAssetId).toBeTruthy()
    expect(videoItem).toEqual(streamedVideo.items[0])

    // Verify streaming delivery via /api/v1/media/assets/:assetId/stream
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${videoItem!.mediaAssetId}/stream?sessionId=sess-video-1`,
    })
    expect(streamRes.statusCode).toBe(200)
    expect(streamRes.rawPayload).toEqual(FAKE_MP4)

    // 2. First-last-frame-to-video on the SAME custom endpoint sends image_url + first_frame_url + last_frame_url
    fs.writeFileSync(path.join(project, 'frame-a.png'), PNG_A)
    fs.writeFileSync(path.join(project, 'frame-b.png'), PNG_B)
    scenario = 'video-flf'
    const res2 = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '把这两张图做成首尾帧视频',
        sessionId: 'sess-video-2',
        model: chat,
        videoGenerationModelRef: video,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(res2.statusCode, res2.body).toBe(200)
    expect(observedVideoBodies).toHaveLength(2)
    expect(String(observedVideoBodies[1].first_frame_url)).toContain('data:image/png;base64,')
    expect(String(observedVideoBodies[1].image_url)).toBe(observedVideoBodies[1].first_frame_url)
    expect(String(observedVideoBodies[1].last_frame_url)).toContain('data:image/png;base64,')
  }, 60000)

  it('executes generate_audio (TTS), generate_music (fal-queue), and transcribe_audio (STT), and enforces kind/role/allowedTools gates', async () => {
    const { chat, video, tts, stt, music } = await createCatalog()

    // Probe read-only metadata on fal-queue music model (even when provider is openai)
    const probeRes = await app.inject({ method: 'POST', url: `/api/v1/models/${music}/test`, payload: {} })
    expect(probeRes.statusCode, probeRes.body).toBe(200)
    expect(probeRes.json().data).toMatchObject({ success: true, verification: 'media-metadata' })

    // 1. TTS
    scenario = 'audio-tts'
    const resTts = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '帮我给这句话配音',
        sessionId: 'sess-audio-tts',
        model: chat,
        audioTtsModelRef: tts,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(resTts.statusCode, resTts.body).toBe(200)
    expectIncrementalMediaDelivery(resTts.body, 'audio/mpeg')
    expect(observedChatTools[0]).toContain('generate_audio')
    expect(observedTtsBodies).toHaveLength(1)
    expect(observedTtsBodies[0]).toMatchObject({ text: '欢迎来到新世界。', model_id: 'eleven_multilingual_v2' })

    const audioDir = path.join(project, '生成音频')
    const savedAudios = fs.readdirSync(audioDir)
    expect(savedAudios).toHaveLength(1)
    expect(fs.readFileSync(path.join(audioDir, savedAudios[0]))).toEqual(FAKE_MP3)

    const snapTts = (await app.inject('/chat/snapshot?sessionId=sess-audio-tts')).json().data
    const ttsResults = (snapTts.history as Array<{ metadata?: { finalResult?: FinalResult } }>)
      .flatMap(m => m.metadata?.finalResult ? [m.metadata.finalResult] : [])
    expect(ttsResults).toHaveLength(1)
    expect(ttsResults[0].items[0].mediaAssetId).toBeTruthy()
    expect(ttsResults[0].items[0].mimeType).toBe('audio/mpeg')

    // 2. STT
    fs.writeFileSync(path.join(project, 'clip.wav'), FAKE_WAV)
    scenario = 'audio-stt'
    const resStt = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '把 clip.wav 转成文字和字幕',
        sessionId: 'sess-audio-stt',
        model: chat,
        audioTranscriptionModelRef: stt,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(resStt.statusCode, resStt.body).toBe(200)
    expect(observedSttHits).toBe(1)
    expect(resStt.body).toContain('测试转写成功')

    // 2.5 Music (fal-queue text-to-music)
    scenario = 'audio-music'
    observedChatTools.length = 0
    const resMusic = await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: '帮我出一段 10 秒的钢琴纯音乐',
        sessionId: 'sess-audio-music',
        model: chat,
        audioMusicModelRef: music,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(resMusic.statusCode, resMusic.body).toBe(200)
    expectIncrementalMediaDelivery(resMusic.body, 'audio/mpeg')
    expect(observedChatTools[0]).toContain('generate_music')
    expect(observedMusicBodies).toHaveLength(1)
    expect(observedMusicBodies[0]).toMatchObject({
      prompt: '温暖钢琴与弦乐，62 BPM，电影感纯音乐',
      lyrics: '[Instrumental]',
      duration: 10,
    })

    const snapMusic = (await app.inject('/chat/snapshot?sessionId=sess-audio-music')).json().data
    const musicResults = (snapMusic.history as Array<{ metadata?: { finalResult?: FinalResult } }>)
      .flatMap(m => m.metadata?.finalResult ? [m.metadata.finalResult] : [])
    expect(musicResults).toHaveLength(1)
    expect(musicResults[0].items[0]).toMatchObject({
      mimeType: 'audio/mpeg',
      durationMs: 10000,
    })
    expect(musicResults[0].items[0].mediaAssetId).toBeTruthy()
    const streamMusic = await app.inject({
      method: 'GET',
      url: `/api/v1/media/assets/${musicResults[0].items[0].mediaAssetId}/stream?sessionId=sess-audio-music`,
    })
    expect(streamMusic.statusCode).toBe(200)
    expect(streamMusic.rawPayload).toEqual(FAKE_MP3)

    // 3. Wrong role / disabled / allowedTools: [] do not expose tools
    scenario = 'plain'
    observedChatTools.length = 0
    await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: 'hello',
        sessionId: 'sess-mismatch',
        model: chat,
        videoGenerationModelRef: chat,
        audioTtsModelRef: music,
        audioTranscriptionModelRef: tts,
        audioMusicModelRef: stt,
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(observedChatTools[0]).not.toContain('generate_video')
    expect(observedChatTools[0]).not.toContain('generate_audio')
    expect(observedChatTools[0]).not.toContain('transcribe_audio')
    expect(observedChatTools[0]).not.toContain('generate_music')

    observedChatTools.length = 0
    await app.inject({
      method: 'POST',
      url: '/chat',
      payload: {
        message: 'hello',
        sessionId: 'sess-empty-tools',
        model: chat,
        videoGenerationModelRef: video,
        audioTtsModelRef: tts,
        audioTranscriptionModelRef: stt,
        audioMusicModelRef: music,
        allowedTools: [],
        workspacePaths: [project],
        memoryScope: 'off',
        mcpServers: [],
        thinkingMode: false,
      },
    })
    expect(observedChatTools[0]).not.toContain('generate_video')
    expect(observedChatTools[0]).not.toContain('generate_audio')
    expect(observedChatTools[0]).not.toContain('transcribe_audio')
    expect(observedChatTools[0]).not.toContain('generate_music')
  }, 60000)
})
