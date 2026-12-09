/** Real SQLite + Fastify API-format persistence and test-request contracts; no external LLM calls. */
import Fastify, { type FastifyInstance } from 'fastify'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { ModelsStore, type ModelConfig } from '../../../../storage/sqlite/models.js'
import { up as modelSchema } from '../../../../storage/sqlite/migrations/007_add_models_management.js'
import { up as capabilitySchema } from '../../../../storage/sqlite/migrations/014_add_model_capabilities.js'
import { up as apiFormatSchema } from '../../../../storage/sqlite/migrations/032_add_model_api_format.js'
import { encrypt } from '../../../../utils/encryption.js'
import { modelsRoutes } from '../models.js'
import type { LLMStreamChunk } from '../../../../core/llm-adapter/types.js'

const mocks = vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = 'a1'.repeat(32)
  const complete = vi.fn(async () => ({
    content: 'hello', promptTokens: 1, completionTokens: 1, finishReason: 'stop' as const,
  }))
  const stream = vi.fn(async function* (_messages?: unknown, _options?: Record<string, unknown>): AsyncGenerator<LLMStreamChunk> {
    yield { content: 'hello', done: false }
    yield { done: true, finishReason: 'stop' }
  })
  return { complete, stream, createAdapter: vi.fn(() => ({ complete, stream })) }
})
vi.mock('../../../../core/llm-adapter/factory.js', () => ({ createConnectionTestAdapter: mocks.createAdapter }))
vi.mock('../../../../storage/models/model-gateways.js', () => ({
  ModelGatewayStore: class {
    async getModels() { return [] }
    async getModelById() { return null }
  },
}))

let db: Client
let app: FastifyInstance
let store: ModelsStore
let id: string
const savedKey = 'synthetic-api-format-key-1234'
const connection = {
  provider: 'custom', modelId: 'gpt-4o-fixture', apiKey: savedKey,
  baseUrl: 'https://example.com/original-gateway',
}

beforeEach(async () => {
  mocks.createAdapter.mockClear()
  mocks.complete.mockClear()
  mocks.stream.mockClear()
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  await modelSchema(db)
  await capabilitySchema(db)
  // Insert before the new migration so compatibility is checked against a real legacy row.
  await db.execute({
    sql: 'INSERT INTO models (id, tenant_id, provider, model_id, api_key, base_url) VALUES (?, ?, ?, ?, ?, ?)',
    args: ['legacy-format-model', 'default', 'custom', 'legacy-model', encrypt(savedKey), connection.baseUrl],
  })
  await apiFormatSchema(db)
  await db.batch([
    'ALTER TABLE models ADD COLUMN model_kind TEXT',
    'ALTER TABLE models ADD COLUMN image_host_model TEXT',
    'ALTER TABLE models ADD COLUMN image_headers TEXT',
    'ALTER TABLE models ADD COLUMN media_config TEXT',
  ], 'write')
  store = new ModelsStore()
  const model = await store.createModel({
    ...connection, tenantId: 'default', isEnabled: true, apiFormat: 'anthropic',
    displayName: 'Saved format', capabilities: { vision: false, contextWindow: 256000 },
  })
  id = model.id
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async (request) => {
    Object.assign(request, { authContext: { method: 'jwt', roles: ['admin'], tenantId: 'default' } })
  })
  await app.register(modelsRoutes)
})

afterEach(async () => {
  await app?.close()
  vi.restoreAllMocks()
  db?.close()
})

function create(payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST', url: '/api/v1/models',
    payload: { ...connection, modelId: 'created-format-model', ...payload },
  })
}

function patch(payload: Record<string, unknown>) {
  return app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload })
}

async function listed(modelId: string): Promise<ModelConfig | undefined> {
  const response = await app.inject('/api/v1/models')
  expect(response.statusCode).toBe(200)
  return (response.json().data as ModelConfig[]).find(model => model.id === modelId)
}

describe('model API format', () => {
  it('migrates an existing row to auto without changing its credentials', async () => {
    expect(await listed('legacy-format-model')).toMatchObject({ apiFormat: 'auto', apiKey: '...1234' })
    expect(await store.getModelById('legacy-format-model', 'default')).toMatchObject({
      apiFormat: 'auto', apiKey: savedKey, baseUrl: connection.baseUrl,
    })
  })

  it.each(['http://127.0.0.1:11434/v1', 'http://localhost:8080/v1', 'http://192.168.1.20:9000/v1'])(
    'accepts a local or private model endpoint %s without a public-host gate', async baseUrl => {
      const response = await create({ baseUrl, modelId: `local-${baseUrl.replace(/[^a-z0-9]/gi, '-')}` })
      expect(response.statusCode).toBe(200)
      expect(response.json().data.baseUrl).toBe(baseUrl)
    })

  it.each(['auto', 'openai', 'anthropic'] as const)('persists and reads an explicitly created %s format', async apiFormat => {
    const response = await create({ apiFormat })
    expect(response.statusCode).toBe(200)
    const created = response.json().data as ModelConfig
    expect(created).toMatchObject({ apiFormat, apiKey: '...1234', provider: 'custom' })
    expect(await listed(created.id)).toMatchObject({ apiFormat })
    expect(await store.getModelById(created.id, 'default')).toMatchObject({ apiFormat, apiKey: savedKey })
  })

  it.each([{}, { apiFormat: null }, { apiFormat: '' }])('normalizes a default create input %j to auto', async input => {
    const response = await create(input)
    expect(response.statusCode).toBe(200)
    expect(response.json().data.apiFormat).toBe('auto')
    expect((await store.getModelById(response.json().data.id, 'default'))?.apiFormat).toBe('auto')
  })

  it('preserves an omitted format and changes only the selected connection field', async () => {
    const renamed = await patch({ displayName: 'Renamed' })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().data.apiFormat).toBe('anthropic')
    const changed = await patch({ apiFormat: 'openai' })
    expect(changed.statusCode).toBe(200)
    expect(await listed(id)).toMatchObject({ apiFormat: 'openai', displayName: 'Renamed' })
    expect(await store.getModelById(id, 'default')).toMatchObject({
      ...connection, apiFormat: 'openai', displayName: 'Renamed',
      capabilities: { vision: false, contextWindow: 256000 },
    })
  })

  it.each([null, '', 'auto'])('resets an explicit saved format using %j', async apiFormat => {
    const response = await patch({ apiFormat })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.apiFormat).toBe('auto')
    expect((await store.getModelById(id, 'default'))?.apiFormat).toBe('auto')
  })

  it('restores a deleted identity with the new format rather than the tombstone format', async () => {
    await store.deleteModel(id, 'default')
    const response = await create({ modelId: connection.modelId, apiFormat: 'openai' })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ id, apiFormat: 'openai' })
    expect((await store.getModelById(id, 'default'))?.apiFormat).toBe('openai')
  })

  it('tests a temporary model using its explicitly selected format', async () => {
    const temporary = { ...connection, provider: 'deepseek', modelId: 'deepseek-chat', apiFormat: 'anthropic' }
    const response = await app.inject({ method: 'POST', url: '/api/v1/models/new/test', payload: temporary })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.success).toBe(true)
    expect(mocks.createAdapter).toHaveBeenCalledOnce()
    expect(mocks.stream).toHaveBeenCalledOnce()
    expect(mocks.createAdapter).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: temporary.provider, model: temporary.modelId, baseUrl: temporary.baseUrl,
      apiKey: savedKey, apiFormat: 'anthropic',
    }))
    expect(await store.getModels('default')).toHaveLength(2)
    expect(mocks.stream).toHaveBeenCalledWith([{ role: 'user', content: 'Say "hello" and nothing else.' }], expect.objectContaining({ model: temporary.modelId, thinkingEnabled: false }))
    expect(mocks.stream.mock.calls[0]?.[1]).not.toHaveProperty('maxTokens')
    expect(mocks.complete).not.toHaveBeenCalled()
  })

  it.each([
    ['blank text', [{ content: '   ', done: false }, { done: true, finishReason: 'stop' }]],
    ['tool calls without text', [{ toolCalls: [{ name: 'read_file', args: '{"path":"fixture"}' }], done: false }, { done: true, finishReason: 'tool_calls' }]],
    ['missing terminal', [{ content: 'hello', done: false }]],
    ['truncation', [{ content: 'hello', done: false }, { done: true, finishReason: 'length' }]],
    ['error after terminal', [{ content: 'hello', done: false }, { done: true, finishReason: 'stop' }, { done: true, finishReason: 'error' }]],
  ] as const)('does not pass a chat stream with %s', async (_case, chunks) => {
    const streamChunks = chunks.map((chunk): LLMStreamChunk => ({
      ...chunk, toolCalls: 'toolCalls' in chunk ? chunk.toolCalls.map(call => ({ ...call })) : undefined,
    }))
    mocks.stream.mockImplementationOnce(async function* () { for (const chunk of streamChunks) yield chunk })
    const response = await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test` })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.success).toBe(false)
    expect(response.json().data.error).toBeTruthy()
    expect(await listed(id)).toMatchObject({ verificationLevel: 'inferred' })
  })

  it('fails when the transport breaks after delivering text', async () => {
    mocks.stream.mockImplementationOnce(async function* () {
      yield { content: 'partial', done: false }
      throw new Error('synthetic stream interrupted')
    })
    const response = await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test` })
    expect(response.json().data).toMatchObject({ success: false, error: 'synthetic stream interrupted' })
    expect(await listed(id)).toMatchObject({ verificationLevel: 'inferred' })
  })

  it('accepts only non-empty text and a normal terminal event', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test` })
    expect(response.json().data).toMatchObject({ success: true, thinkingSupported: false })
    expect(mocks.stream).toHaveBeenCalledOnce()
    expect(await listed(id)).toMatchObject({ verificationLevel: 'live_tested', verificationMethod: 'chat-stream' })
  })

  it('tests a saved model with its stored format and decrypted key', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test` })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.success).toBe(true)
    expect(mocks.createAdapter).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: connection.provider, model: connection.modelId, baseUrl: connection.baseUrl,
      apiKey: savedKey, apiFormat: 'anthropic',
    }))
  })

  it('tests unsaved model and format choices with the saved key only at the same endpoint', async () => {
    const response = await app.inject({
      method: 'POST', url: `/api/v1/models/${id}/test`,
      payload: { provider: 'anthropic', modelId: 'different-model', baseUrl: connection.baseUrl, apiFormat: 'openai' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.success).toBe(true)
    expect(mocks.createAdapter).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'anthropic', model: 'different-model', baseUrl: connection.baseUrl,
      apiKey: savedKey, apiFormat: 'openai',
    }))
    expect(await store.getModelById(id, 'default')).toMatchObject({ ...connection, apiFormat: 'anthropic' })
  })

  it('does not forward a saved key when testing a different endpoint', async () => {
    const response = await app.inject({
      method: 'POST', url: `/api/v1/models/${id}/test`,
      payload: { baseUrl: 'https://example.com/different-endpoint' },
    })
    expect(response.statusCode).toBe(400)
    expect(mocks.createAdapter).not.toHaveBeenCalled()
    expect(mocks.stream).not.toHaveBeenCalled()
  })

  it.each([null, ''])('resets a temporary test format with %j without changing the stored format', async apiFormat => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test`, payload: { apiFormat } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.success).toBe(true)
    expect(mocks.createAdapter).toHaveBeenLastCalledWith(expect.objectContaining({ apiFormat: 'auto', apiKey: savedKey }))
    expect((await store.getModelById(id, 'default'))?.apiFormat).toBe('anthropic')
  })

  it.each(['responses', 'OpenAI', true, 1, {}, []])('rejects invalid format %j before writes or provider calls', async apiFormat => {
    const created = await create({ apiFormat })
    const updated = await patch({ apiFormat, displayName: 'must-not-save' })
    const tested = await app.inject({ method: 'POST', url: `/api/v1/models/${id}/test`, payload: { apiFormat } })
    const temporary = await app.inject({ method: 'POST', url: '/api/v1/models/new/test', payload: { ...connection, apiFormat } })
    const detected = await app.inject({
      method: 'POST', url: '/api/v1/models/detect-capabilities',
      payload: { provider: 'custom', modelId: 'gpt-4o', apiFormat },
    })
    for (const response of [created, updated, tested, temporary, detected]) expect(response.statusCode).toBe(400)
    expect(mocks.createAdapter).not.toHaveBeenCalled()
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(mocks.stream).not.toHaveBeenCalled()
    expect(await store.getModels('default')).toHaveLength(2)
    expect(await store.getModelById(id, 'default')).toMatchObject({ apiFormat: 'anthropic', displayName: 'Saved format' })
  })

  it('resolves capabilities for the selected format instead of native Ollama when explicitly overridden', async () => {
    const detect = (apiFormat: string) => app.inject({
      method: 'POST', url: '/api/v1/models/detect-capabilities',
      payload: { provider: 'ollama', modelId: 'gpt-4o', baseUrl: 'https://example.com/gateway', apiFormat },
    })
    const automatic = await detect('auto')
    expect(automatic.statusCode).toBe(200)
    expect(automatic.json().data).toMatchObject({ vision: false, toolCalling: false })
    for (const apiFormat of ['openai', 'anthropic']) {
      const explicit = await detect(apiFormat)
      expect(explicit.statusCode).toBe(200)
      expect(explicit.json().data).toMatchObject({ vision: true, toolCalling: true })
    }
    const created = await create({ provider: 'ollama', modelId: 'gpt-4o', apiFormat: 'openai' })
    expect(created.statusCode).toBe(200)
    expect(created.json().data.resolvedCapabilities).toMatchObject({ vision: true, toolCalling: true })
    expect(mocks.createAdapter).not.toHaveBeenCalled()
  })
})
