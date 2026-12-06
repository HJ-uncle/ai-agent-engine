// Real Fastify + SQLite: creating a model by copying another record's credential.
import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { modelsRoutes } from '../models.js'

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = 'de'.repeat(32)
  process.env.LOG_LEVEL = 'silent'
})
vi.mock('../../../../core/llm-adapter/factory.js', () => ({ createLLMAdapter: vi.fn() }))

const root = path.resolve('.e2e-tmp', 'model-copy')
const credential = 'copy-source-credential-5678'
let fixture = ''
let app: FastifyInstance

beforeEach(async () => {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
  vi.stubEnv('AETHER_MODEL_STORE', 'sqlite')
  vi.stubEnv('AUTH_ENABLED', 'false')
  await initDb()
  app = Fastify({ logger: false })
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => {
    Object.assign(request, { authContext: { method: 'jwt', roles: ['admin'], tenantId: request.headers['x-tenant'] ?? 'default' } })
  })
  await app.register(modelsRoutes)
})
afterEach(async () => {
  await app?.close()
  vi.restoreAllMocks()
  await closeDb()
  vi.unstubAllEnvs()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
})
afterAll(() => { if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root) })

const create = (payload: Record<string, unknown>, tenant = 'default') =>
  app.inject({ method: 'POST', url: '/api/v1/models', headers: { 'x-tenant': tenant }, payload })
const sourceInput = { provider: 'openai', modelId: 'copy-source', apiKey: credential,
  baseUrl: 'https://copy.example.com/v1', displayName: 'Original' }

describe('model copy', () => {
  it('creates a new record reusing the stored credential without returning it', async () => {
    const source = (await create(sourceInput)).json().data
    const copied = await create({ provider: sourceInput.provider, modelId: 'copy-target',
      baseUrl: sourceInput.baseUrl, copyFromId: source.id, displayName: 'Copied',
      capabilityOverrides: { thinking: true } })
    expect(copied.statusCode).toBe(200)
    expect(copied.json().data).toMatchObject({ modelId: 'copy-target', displayName: 'Copied',
      apiKey: '...5678', capabilityOverrides: { thinking: true } })
    expect(copied.json().data.id).not.toBe(source.id)
    expect(copied.body).not.toContain(credential)
    expect((await new ModelsStore().getModelById(copied.json().data.id, 'default'))?.apiKey).toBe(credential)
  })

  it('prefers an explicitly supplied key over the copied credential', async () => {
    const source = (await create(sourceInput)).json().data
    const copied = await create({ provider: sourceInput.provider, modelId: 'copy-target',
      baseUrl: sourceInput.baseUrl, copyFromId: source.id, apiKey: 'replacement-key-123456' })
    expect(copied.statusCode).toBe(200)
    expect((await new ModelsStore().getModelById(copied.json().data.id, 'default'))?.apiKey).toBe('replacement-key-123456')
  })

  it('refuses to move a copied credential to another endpoint', async () => {
    const source = (await create(sourceInput)).json().data
    const moved = await create({ provider: sourceInput.provider, modelId: 'copy-target',
      baseUrl: 'https://other.example.com/v1', copyFromId: source.id })
    expect(moved.statusCode).toBe(400)
    expect(moved.json().message).toContain('请重新填写 API Key')
    expect(await new ModelsStore().getModels('default')).toHaveLength(1)
  })

  it('does not copy a model from another tenant', async () => {
    const source = (await create(sourceInput)).json().data
    const crossTenant = await create({ provider: sourceInput.provider, modelId: 'copy-target',
      baseUrl: sourceInput.baseUrl, copyFromId: source.id }, 'other')
    expect(crossTenant.statusCode).toBe(404)
    expect(await new ModelsStore().getModels('other')).toHaveLength(0)
  })
})
