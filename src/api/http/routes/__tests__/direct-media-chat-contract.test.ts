/** Early V1 request validation and catalog changes must stop before admission, sessions and providers. */
import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import type { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import * as modelResolver from '../../../../core/llm-adapter/resolve-model.js'
import { SessionStore } from '../../../../storage/session/index.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { DIRECT_MEDIA_INVALID } from '../../../../shared/direct-media-contract.js'
import { chatRoutes } from '../chat.js'

const tenant = 'direct-media-contract-tenant'
const sessionId = 'direct-media-contract-session'
const connectionId = 'synthetic-video-connection'
let fixture: string
let app: FastifyInstance
let db: LocalSqliteProcessClient
let fetchMock: ReturnType<typeof vi.fn>
let bindAgent: MockInstance<SessionStore['bindAgent']>
let resolveModel: MockInstance<typeof modelResolver.resolveModelConfig>

function videoRequest() {
  return {
    sessionId,
    message: '生成一段海浪视频',
    modelRef: connectionId,
    directMedia: {
      version: 1,
      slot: 'video',
      connectionId,
      operation: 'text-to-video',
      params: { aspectRatio: '16:9', resolution: '1920x1080', duration: '5' },
    },
  }
}

async function inject(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/chat', payload })
}

beforeAll(async () => {
  await database.closeDb()
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/direct-media-chat-contract-'))
  for (const [name, value] of Object.entries({
    DATA_DIR: path.join(fixture, 'fixture.db'),
    WORKSPACE_ROOT: fixture,
    MEMORY_DB_PATH: path.join(fixture, 'memory.db'),
    AETHER_GLOBAL_DIR: path.join(fixture, 'global'),
    SKILLS_ROOT: path.join(fixture, 'skills'),
    ENABLE_LONG_TERM_MEMORY: 'false',
    OSM_MODE: 'off',
    LOG_LEVEL: 'silent',
    QA_LOG_ENABLED: 'false',
    HISTORY_BACKEND: 'jsonl',
    ENCRYPTION_KEY: 'd3'.repeat(32),
  })) vi.stubEnv(name, value)
  await database.initDb()
  db = database.getDb() as LocalSqliteProcessClient
  fetchMock = vi.fn(() => { throw new Error('DIRECT_MEDIA_MUST_NOT_FETCH') })
  vi.stubGlobal('fetch', fetchMock)
  bindAgent = vi.spyOn(SessionStore.prototype, 'bindAgent')
  resolveModel = vi.spyOn(modelResolver, 'resolveModelConfig')
  app = Fastify({ ajv: { customOptions: { allowUnionTypes: true } } })
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async (request, reply) => {
    Object.assign(request, { authContext: { tenantId: tenant } })
    reply.raw.setTimeout = () => reply.raw
  })
  await app.register(chatRoutes)
}, 30_000)

afterEach(async () => {
  vi.clearAllMocks()
  expect(fetchMock).not.toHaveBeenCalled()
  // Session initialization may clear a stale Agent selection even for an early rejection.
  expect(bindAgent.mock.calls.length).toBeLessThanOrEqual(1)
  expect(resolveModel).not.toHaveBeenCalled()
  expect(await rootRunStore.list(tenant, sessionId)).toEqual([])
  expect(await new SessionStore().getBinding(sessionId, tenant)).toEqual({ agentId: null, metadata: undefined })
})

afterAll(async () => {
  await app.close()
  await database.closeDb()
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  await (await import('../../../../storage/memory/db.js')).closeMemoryDb()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  if (path.dirname(fixture) !== path.resolve('.e2e-tmp') ||
    !path.basename(fixture).startsWith('direct-media-chat-contract-')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})

describe('POST /chat directMedia V1', () => {
  it('returns 409/40900 for an unavailable catalog connection before admission', async () => {
    const response = await inject(videoRequest())
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toMatchObject({ code: 40900, message: '所选媒体连接已变化或不可用，请重新选择，未发送生成请求。', data: null })
  })

  it.each([
    ['malformed parameters', { directMedia: { ...videoRequest().directMedia, params: { aspectRatio: 'sixteen:nine' } } }, DIRECT_MEDIA_INVALID],
    ['agentId mixing', { agentId: 'forbidden-agent' }, DIRECT_MEDIA_INVALID],
    ['collaborators mixing', { collaborators: [] }, DIRECT_MEDIA_INVALID],
    ['a mismatched main model', { modelRef: 'another-connection' }, '直接媒体模型连接与主模型不一致，请重新选择。'],
  ])('returns 400/40001 for %s without entering chat execution', async (_case, override, message) => {
    const response = await inject({ ...videoRequest(), ...override })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.json()).toMatchObject({ code: 40001, message, data: null })
  })
})
