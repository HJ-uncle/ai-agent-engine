/**
 * Actual /chat directMedia turns through local fal/ElevenLabs stand-ins.
 * Covers the frozen V1 wire parameters, durable delivery, and workspace bytes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'
import type { FinalResult } from '../../../../core/final-result.js'
import { DIRECT_MEDIA_CAPABILITY } from '../../../../shared/direct-media-contract.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { rootContinuationDigest } from '../../../../storage/root-admission/continuation.js'
import * as requestAuthentication from '../../middleware.js'
import { controllerSubject } from '../../../../core/collaboration/controller-origin.js'

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = 'dc'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})

const root = path.resolve('.e2e-tmp/direct-media-chat-e2e')
const videoBytes = Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(128, 0x42)])
const audioBytes = Buffer.concat([Buffer.from('49443303000000000010', 'hex'), Buffer.alloc(128, 0x33)])
const apiKey = 'fixture-direct-media-key'
type Slot = 'video' | 'audioTts' | 'audioMusic'
type Received = { url: string; method?: string; body: Record<string, unknown>; authorization?: string }

let app: FastifyInstance
let upstream: Server
let fixture: string
let project: string
let received: Received[]

beforeEach(async () => {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  project = path.join(fixture, 'project')
  fs.mkdirSync(project)
  received = []
  upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const url = request.url ?? ''
    const raw = Buffer.concat(chunks)
    let body: Record<string, unknown> = {}
    if (raw.length) {
      try { body = JSON.parse(raw.toString('utf8')) } catch { /* non-JSON downloads have no request body */ }
    }
    received.push({ url, method: request.method, body, authorization: request.headers.authorization })
    const json = (value: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    const binary = (bytes: Buffer, mimeType: string) => response.writeHead(200, {
      'content-type': mimeType, 'content-length': String(bytes.length),
    }).end(bytes)
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Provider fixture has no loopback address')
    const origin = `http://127.0.0.1:${address.port}`
    if (request.method === 'POST' && (url === '/video-model' || url === '/music-model')) {
      const music = url === '/music-model'
      const id = music ? 'direct-music' : 'direct-video'
      json({
        request_id: id, status: 'IN_QUEUE',
        status_url: `${origin}/status/${id}`, response_url: `${origin}/result/${id}`,
        cancel_url: `${origin}/cancel/${id}`,
      })
      return
    }
    if (url === '/status/direct-video' || url === '/status/direct-music') { json({ status: 'COMPLETED' }); return }
    if (url === '/result/direct-video') { json({ video: { url: `${origin}/cdn/video.mp4` } }); return }
    if (url === '/result/direct-music') { json({ audio: { url: `${origin}/cdn/music.mp3` } }); return }
    if (url === '/cdn/video.mp4') { binary(videoBytes, 'video/mp4'); return }
    if (url === '/cdn/music.mp3') { binary(audioBytes, 'audio/mpeg'); return }
    if (request.method === 'POST' && url.startsWith('/v1/text-to-speech/voice-direct')) { binary(audioBytes, 'audio/mpeg'); return }
    response.writeHead(404).end('provider fixture route not found')
  })
  await new Promise<void>((resolve, reject) => upstream.once('error', reject).listen(0, '127.0.0.1', resolve))
  for (const [key, value] of Object.entries({
    AETHER_GLOBAL_DIR: fixture,
    DATA_DIR: path.join(fixture, 'engine.db'),
    AETHER_ASSOCIATED_DB: path.join(fixture, 'models.db'),
    AETHER_SQLITE_SCHEMA: 'full',
    AETHER_MODEL_STORE: 'sqlite',
    AETHER_CONFIG_STORE: 'sqlite',
    AUTH_ENABLED: 'false',
    AETHER_DESKTOP_OWNED: '1',
    AETHER_ENGINE_HOST: '127.0.0.1',
    WORKSPACE_ROOT: path.join(fixture, 'scratch'),
    AETHER_ALLOWED_WORKSPACE_ROOTS: root,
    AETHER_WORKSPACE_BINDINGS_FILE: path.join(fixture, 'bindings.json'),
    SKILLS_ROOT: path.join(fixture, 'skills'),
    MCP_CONFIG_PATH: path.join(fixture, 'mcp.json'),
    MEMORY_DB_PATH: path.join(fixture, 'memory.db'),
    HISTORY_BACKEND: 'jsonl',
    ENABLE_LONG_TERM_MEMORY: 'false',
    OSM_MODE: 'off',
    QA_LOG_ENABLED: 'false',
    OPENAI_BASE_URL: 'http://127.0.0.1:1/must-not-call-llm',
    OPENAI_API_KEY: 'fixture-fallback-disabled',
    LLM_PRIMARY_MODEL: 'must-not-call-llm',
  })) vi.stubEnv(key, value)
  await initDb()
  app = Fastify({ logger: false, ajv: { customOptions: { allowUnionTypes: true } } })
  app.addHook('onRequest', async (_request, reply) => { reply.raw.setTimeout = () => reply.raw })
  await app.register(modelsRoutes)
  await app.register((await import('../media.js')).mediaRoutes, { prefix: '/api/v1' })
  await app.register(modelGatewayRoutes)
  await app.register((await import('../chat.js')).chatRoutes)
  await app.register((await import('../conversation.js')).conversationRoutes)
}, 30_000)

afterEach(async () => {
  const { activeStreams } = await import('../../../../core/stream-pipeline/stream-bus.js')
  for (const [key, stream] of activeStreams) {
    if (stream.disconnectTimeout) clearTimeout(stream.disconnectTimeout)
    await stream.endOrdered()
    activeStreams.delete(key)
  }
  await app.close()
  await closeDb()
  await (await import('../../../../storage/memory/db.js')).closeMemoryDb()
  upstream.closeAllConnections()
  await new Promise<void>(resolve => upstream.close(() => resolve()))
  vi.unstubAllEnvs()
  if (path.dirname(fs.realpathSync(fixture)) !== fs.realpathSync(root) || !path.basename(fixture).startsWith('case-')) {
    throw new Error('Unsafe direct media fixture cleanup')
  }
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
})

async function model(slot: Slot): Promise<{ id: string; modelId: string }> {
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('Provider fixture has no loopback address')
  const origin = `http://127.0.0.1:${address.port}`
  const config = slot === 'video'
    ? { provider: 'fal', modelId: 'video-model', modelKind: 'video', baseUrl: origin,
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '4s', aspectRatio: '16:9', resolution: '720p' } }
    : slot === 'audioTts'
      ? { provider: 'elevenlabs', modelId: 'eleven_multilingual_v2', modelKind: 'audio', baseUrl: origin + '/v1',
        mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'stored-voice', outputFormat: 'mp3_44100_128' } }
      : { provider: 'fal', modelId: 'music-model', modelKind: 'audio', baseUrl: origin,
        mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '10s', outputFormat: 'wav' } }
  const response = await app.inject({ method: 'POST', url: '/api/v1/models', payload: { ...config, apiKey } })
  expect(response.statusCode, response.body).toBe(200)
  return response.json().data
}

async function directChat(slot: Slot, connection: { id: string; modelId: string }, params: Record<string, unknown>) {
  const sessionId = `direct-${slot}`
  const response = await app.inject({ method: 'POST', url: '/chat', payload: {
    sessionId, message: `请生成${slot === 'video' ? '一段海浪视频' : slot === 'audioTts' ? '一句欢迎配音' : '一段轻快配乐'}`,
    model: connection.id, directMedia: {
      version: 1, slot, connectionId: connection.id,
      operation: slot === 'video' ? 'text-to-video' : slot === 'audioTts' ? 'text-to-speech' : 'text-to-music', params,
    }, workspacePaths: [project], memoryScope: 'off', thinkingMode: false,
  } })
  expect(response.statusCode, response.body).toBe(200)
  const snapshot = await app.inject('/chat/snapshot?sessionId=' + sessionId)
  expect(snapshot.statusCode, snapshot.body).toBe(200)
  return snapshot.json().data
}

describe('directMediaV1 provider-to-deliverable integration', () => {
  it.each([
    ['video', { aspectRatio: '9:16', resolution: '720p', duration: '6s' }, '/video-model', videoBytes],
    ['audioTts', { voiceId: 'voice-direct', speed: 1.15 }, '/v1/text-to-speech/voice-direct?output_format=mp3_44100_128', audioBytes],
    ['audioMusic', { duration: '30s', outputFormat: 'mp3' }, '/music-model', audioBytes],
  ] as const)('delivers %s through the local provider and freezes only this turn parameters', async (slot, params, endpoint, bytes) => {
    const connection = await model(slot)
    const data = await directChat(slot, connection, params)
    expect(data.run.status).toBe('succeeded')
    expect(data.run.actualModelId).toBe(connection.modelId)
    expect(data.run.requestConfig.directMedia).toEqual({
      version: 1, slot, connectionId: connection.id,
      operation: slot === 'video' ? 'text-to-video' : slot === 'audioTts' ? 'text-to-speech' : 'text-to-music', params,
    })
    const submissions = received.filter(call => call.method === 'POST')
    expect(submissions).toHaveLength(1)
    expect(submissions[0].url).toBe(endpoint)
    expect(submissions[0].authorization).toBe(slot === 'audioTts' ? undefined : `Key ${apiKey}`)
    if (slot === 'video') expect(submissions[0].body).toMatchObject({ aspect_ratio: '9:16', resolution: '720p', duration: '6s' })
    if (slot === 'audioTts') expect(submissions[0].body).toMatchObject({ voice_settings: { speed: 1.15 }, model_id: connection.modelId })
    if (slot === 'audioMusic') expect(submissions[0].body).toMatchObject({ duration: 30, output_format: 'mp3' })
    expect(received.some(call => call.url.includes('chat/completions'))).toBe(false)
    const download = received.find(call => call.url.startsWith('/cdn/'))
    if (slot !== 'audioTts') {
      expect(download?.authorization).toBeUndefined()
    } else {
      expect(download).toBeUndefined()
    }
    const result = data.history.flatMap((message: { metadata?: { finalResult?: FinalResult } }) =>
      message.metadata?.finalResult ? [message.metadata.finalResult] : []).at(-1) as FinalResult
    expect(result.items).toHaveLength(1)
    expect(result.items[0].mediaAssetId).toEqual(expect.any(String))
    expect(result.items[0].mediaJobId).toEqual(expect.any(String))
    expect(fs.readFileSync(result.items[0].path).equals(bytes)).toBe(true)
    expect(path.dirname(result.items[0].path)).toBe(path.join(project, slot === 'video' ? '生成视频' : '生成音频'))
  }, 30_000)

  it('rejects an invalid default speech speed before submitting a provider job', async () => {
    await model('audioTts')
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Provider fixture has no loopback address')
    const created = await app.inject({ method: 'POST', url: '/api/v1/models', payload: {
      provider: 'elevenlabs', modelId: 'invalid_speed_tts', modelKind: 'audio',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey,
      mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'stored-voice', speed: 1.5 },
    } })
    expect(created.statusCode, created.body).toBe(200)
    const configured = created.json().data as { id: string }
    const listed = await app.inject('/api/v1/models')
    const stored = listed.json().data.find((item: { id: string }) => item.id === configured.id)
    expect(stored.mediaConfig).toMatchObject({ voiceId: 'stored-voice', speed: 1.5 })
    const loaded = await new ModelsStore().getModelById(configured.id, 'default')
    expect(loaded?.mediaConfig).toMatchObject({ voiceId: 'stored-voice', speed: 1.5 })
    const response = await app.inject({ method: 'POST', url: '/chat', payload: {
      sessionId: 'direct-invalid-speed', message: '配音不能晚失败', model: configured.id,
      directMedia: { version: 1, slot: 'audioTts', connectionId: configured.id, operation: 'text-to-speech', params: {} },
    } })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.json().message).toContain('0.7 至 1.2')
    expect(received.filter(call => call.method === 'POST')).toHaveLength(0)
  })

  it('delivers and streams a session asset without a workspace', async () => {
    const connection = await model('audioMusic')
    const response = await app.inject({ method: 'POST', url: '/chat', payload: {
      sessionId: 'direct-no-workspace', message: '生成无需项目的音乐', model: connection.id,
      directMedia: { version: 1, slot: 'audioMusic', connectionId: connection.id, operation: 'text-to-music', params: {} },
      memoryScope: 'off', thinkingMode: false,
    } })
    expect(response.statusCode, response.body).toBe(200)
    const snapshot = await app.inject('/chat/snapshot?sessionId=direct-no-workspace')
    const result = snapshot.json().data.history.flatMap((message: { metadata?: { finalResult?: FinalResult } }) =>
      message.metadata?.finalResult ? [message.metadata.finalResult] : []).at(-1) as FinalResult
    expect(result.items[0].mediaAssetId).toEqual(expect.any(String))
    expect(result.items[0].path.startsWith(project)).toBe(false)
    const range = await app.inject({ method: 'GET', url: `/api/v1/media/assets/${result.items[0].mediaAssetId}/stream?sessionId=direct-no-workspace`,
      headers: { range: 'bytes=4-19' } })
    expect(range.statusCode, range.body).toBe(206)
    expect(range.headers['content-range']).toBe(`bytes 4-19/${audioBytes.length}`)
    expect(range.rawPayload.equals(audioBytes.subarray(4, 20))).toBe(true)
  })

  it('rejects ordinary continuation of direct media without another provider submission', async () => {
    const actor = controllerSubject({ kind: 'account', tenantId: 'default', userId: 'direct-media-user' }, 'jwt')
    vi.spyOn(requestAuthentication, 'controllerSubjectFromRequest').mockReturnValue(actor)
    const connection = await model('audioTts')
    const data = await directChat('audioTts', connection, { voiceId: 'voice-direct', speed: 1.1 })
    const before = await rootRunStore.get('default', data.run.runId)
    expect(before?.request.directMedia).toEqual({
      version: 1, slot: 'audioTts', connectionId: connection.id, operation: 'text-to-speech', params: { voiceId: 'voice-direct', speed: 1.1 },
    })
    const context = await rootRunStore.userAdmissionContext('default', 'direct-audioTts')
    const transport = { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 as const }
    const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const,
      predecessor: context.predecessor!, turnId: before!.turnId }
    const continuation = { ...selector, requestKey: 'direct-media-continuation', bodyDigest: rootContinuationDigest({ sessionId: 'direct-audioTts' }, transport, selector) }
    const response = await app.inject({ method: 'POST', url: '/chat', headers: {
      'x-aether-tool-profile': transport.toolProfile, 'x-aether-run-lifetime': transport.runLifetime, 'x-aether-subagent-protocol': '2',
    }, payload: { sessionId: 'direct-audioTts', continuation } })
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json().message).toContain('媒体生成无法续跑')
    expect(received.filter(call => call.method === 'POST')).toHaveLength(1)
  })

  it('advertises the implemented capability independently of configured models', async () => {
    const response = await app.inject('/api/v1/model-gateways/capabilities')
    expect(response.statusCode).toBe(200)
    expect(response.json().data[DIRECT_MEDIA_CAPABILITY]).toBe(true)
  })
})
