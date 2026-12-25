// Real Fastify + SQLite contracts. Only the database location and unused LLM factory are substituted.
import Fastify, { type FastifyInstance } from 'fastify'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { up as modelSchema } from '../../../../storage/sqlite/migrations/007_add_models_management.js'
import { up as capabilitySchema } from '../../../../storage/sqlite/migrations/014_add_model_capabilities.js'
import { up as apiFormatSchema } from '../../../../storage/sqlite/migrations/032_add_model_api_format.js'
import { up as modelGatewaysSchema } from '../../../../storage/sqlite/migrations/039_model_gateways.js'
import { modelsRoutes } from '../models.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'a1'.repeat(32) })
vi.mock('../../../../core/llm-adapter/factory.js', () => ({ createLLMAdapter: vi.fn() }))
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
const overrides = { vision: false, thinking: true, parallelTools: false, contextWindow: 123456 }

beforeEach(async () => {
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  await modelSchema(db)
  await capabilitySchema(db)
  await apiFormatSchema(db)
  await modelGatewaysSchema(db)
  await db.batch([
    'ALTER TABLE models ADD COLUMN model_kind TEXT',
    'ALTER TABLE models ADD COLUMN image_host_model TEXT',
    'ALTER TABLE models ADD COLUMN image_headers TEXT',
    'ALTER TABLE models ADD COLUMN media_config TEXT',
    'ALTER TABLE model_gateway_models ADD COLUMN model_kind TEXT',
    'ALTER TABLE model_gateway_models ADD COLUMN image_host_model TEXT',
  ], 'write')
  store = new ModelsStore()
  const model = await store.createModel({ tenantId: 'default', provider: 'openai', modelId: 'gpt-4o',
    apiKey: 'synthetic-key-only-1234', baseUrl: 'https://example.com/v1', displayName: 'Before',
    isEnabled: true, capabilities: overrides })
  id = model.id
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async (request) => {
    Object.assign(request, { authContext: { method: 'jwt', roles: ['admin'], tenantId: request.headers['x-tenant'] ?? 'default' } })
  })
  await app.register(modelsRoutes)
})
afterEach(async () => { await app.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); db.close() })

async function patch(body: unknown) {
  return app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload: body as Record<string, unknown> })
}

describe('D1 model capability updates', () => {
  it('honors an explicit model contextWindow when global budget is unset and applies explicit policy changes on read', async () => {
    vi.stubEnv('CONTEXT_WINDOW_BUDGET', '')
    await store.updateModel(id, 'default', { capabilities: { contextWindow: 1_000_000 } })
    const read = async () => (await app.inject('/api/v1/models')).json().data[0]
    expect(await read()).toMatchObject({ capabilities: { contextWindow: 1_000_000 }, resolvedCapabilities: { contextWindow: 1_000_000 },
      capabilityOverrides: { contextWindow: 1_000_000 }, effectiveContextWindow: 1_000_000 })
    vi.stubEnv('CONTEXT_WINDOW_BUDGET', '192000')
    expect((await read()).effectiveContextWindow).toBe(192_000)
    expect((await store.getModelById(id, 'default'))?.capabilities?.contextWindow).toBe(1_000_000)
  })

  it('caps an inferred 1M contextWindow to 268K when neither model override nor global budget is configured', async () => {
    vi.stubEnv('CONTEXT_WINDOW_BUDGET', '')
    const gemini = await store.createModel({ tenantId: 'default', provider: 'openai', modelId: 'gemini-2.5-pro',
      apiKey: 'synthetic-key-only-5678', baseUrl: 'https://example.com/v1', displayName: 'Gemini', isEnabled: true })
    const listed = (await app.inject('/api/v1/models')).json().data.find((item: any) => item.id === gemini.id)
    expect(listed).toMatchObject({
      capabilityOverrides: null,
      resolvedCapabilities: { contextWindow: 1_000_000 },
      effectiveContextWindow: 268_000,
    })
  })

  it('renames without writing inferred capabilities or losing persisted overrides', async () => {
    const listed = (await app.inject('/api/v1/models')).json().data[0]
    expect(listed.capabilityOverrides).toEqual(overrides)
    expect(listed.resolvedCapabilities).toMatchObject({ ...overrides, toolCalling: true })
    expect(listed.capabilities).toEqual(listed.resolvedCapabilities)
    expect(listed.apiKey).toBe('...1234')
    const response = await patch({ displayName: 'After' })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.capabilityOverrides).toEqual(overrides)
    expect((await store.getModelById(id, 'default'))?.capabilities).toEqual(overrides)
  })

  it('updates one override and preserves unknown stored keys and encrypted credentials', async () => {
    await db.execute({ sql: 'UPDATE models SET capabilities = ? WHERE id = ?', args: [JSON.stringify({ ...overrides, futureCapability: { mode: 'keep' } }), id] })
    const before = (await db.execute({ sql: 'SELECT api_key FROM models WHERE id = ?', args: [id] })).rows[0].api_key
    const response = await patch({ capabilityOverrides: { thinking: false } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.capabilityOverrides).toEqual({ ...overrides, thinking: false, futureCapability: { mode: 'keep' } })
    expect((await db.execute({ sql: 'SELECT api_key FROM models WHERE id = ?', args: [id] })).rows[0].api_key).toBe(before)
  })

  it('distinguishes omission, per-key null, whole null, and explicit false', async () => {
    await patch({ capabilityOverrides: {} })
    expect((await store.getModelById(id, 'default'))?.capabilities).toEqual(overrides)
    const inherited = await patch({ capabilityOverrides: { vision: null } })
    expect(inherited.json().data.capabilityOverrides).toEqual({ thinking: true, parallelTools: false, contextWindow: 123456 })
    expect(inherited.json().data.resolvedCapabilities.vision).toBe(true)
    const explicit = await patch({ capabilityOverrides: { vision: false } })
    expect(explicit.json().data.resolvedCapabilities.vision).toBe(false)
    const reset = await patch({ capabilityOverrides: null })
    expect(reset.json().data.capabilityOverrides).toBeNull()
    expect(reset.json().data.resolvedCapabilities.vision).toBe(true)
    expect((await store.getModelById(id, 'default'))?.capabilities).toBeNull()
  })

  it('merges independent concurrent store edits instead of last-writer replacement', async () => {
    await Promise.all([
      store.updateModel(id, 'default', { capabilityOverrides: { vision: true } }),
      store.updateModel(id, 'default', { capabilityOverrides: { thinking: false } }),
    ])
    expect((await store.getModelById(id, 'default'))?.capabilities).toEqual({ ...overrides, vision: true, thinking: false })
  })

  it('keeps legacy write alias partial and rejects ambiguous aliases', async () => {
    expect((await patch({ capabilities: { thinking: false } })).json().data.capabilityOverrides).toEqual({ ...overrides, thinking: false })
    expect((await patch({ capabilities: {}, capabilityOverrides: null })).statusCode).toBe(400)
  })

  it.each([{ vision: 'false' }, { contextWindow: 0 }, { contextWindow: 1.5 }, { unknown: true }, [], true])('rejects invalid patch %j before changing model', async (capabilityOverrides) => {
    expect((await patch({ displayName: 'must-not-save', capabilityOverrides })).statusCode).toBe(400)
    expect((await store.getModelById(id, 'default'))?.displayName).toBe('Before')
    expect((await store.getModelById(id, 'default'))?.capabilities).toEqual(overrides)
  })

  it('creates with sparse overrides and returns the same split contract', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/models', payload: {
      provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'synthetic-key-only-5678', baseUrl: 'https://example.com/v1',
      capabilityOverrides: { thinking: false, vision: null },
    } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.capabilityOverrides).toEqual({ thinking: false })
    expect(response.json().data.resolvedCapabilities.vision).toBe(true)
    expect(response.json().data.apiKey).toBe('...5678')
  })

  it('persists, replaces, and validates maxOutputTokens, defaultTemperature, defaultReasoningEffort, and extraParams', async () => {
    const saved = await patch({
      capabilityOverrides: {
        maxOutputTokens: 32_768,
        defaultTemperature: 0.4,
        defaultReasoningEffort: 'low',
        extraParams: { top_p: 0.9, seed: 7 },
      },
    })
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().data.capabilityOverrides).toMatchObject({
      maxOutputTokens: 32_768,
      defaultTemperature: 0.4,
      defaultReasoningEffort: 'low',
      extraParams: { top_p: 0.9, seed: 7 },
    })

    // Replacing extraParams must drop old keys rather than recursively merging them.
    const replaced = await patch({ capabilityOverrides: { extraParams: { top_k: 20 } } })
    expect(replaced.statusCode, replaced.body).toBe(200)
    expect(replaced.json().data.capabilityOverrides.extraParams).toEqual({ top_k: 20 })

    // Empty object normalizes to clearing extraParams.
    const cleared = await patch({ capabilityOverrides: { extraParams: {}, maxOutputTokens: null } })
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().data.capabilityOverrides.extraParams).toBeUndefined()
    expect(cleared.json().data.capabilityOverrides.maxOutputTokens).toBeUndefined()

    // Provider-specific effort names are valid; reserved toggles and malformed names are not.
    const custom = await patch({ capabilityOverrides: { defaultReasoningEffort: 'extreme' } })
    expect(custom.statusCode).toBe(200)
    expect(custom.json().data.capabilityOverrides.defaultReasoningEffort).toBe('extreme')

    // Reject reserved/invalid values before modifying stored model.
    for (const bad of [
      { maxOutputTokens: 0 },
      { defaultTemperature: -0.1 },
      { defaultTemperature: 2.5 },
      { defaultReasoningEffort: 'off' },
      { defaultReasoningEffort: 'bad effort' },
      { extraParams: { api_key: 'leak' } },
      { extraParams: { model: 'other' } },
      { extraParams: { messages: [] } },
      { extraParams: ['not-an-object'] },
    ]) {
      expect((await patch({ capabilityOverrides: bad })).statusCode).toBe(400)
    }
    expect((await store.getModelById(id, 'default'))?.capabilities?.defaultReasoningEffort).toBe('extreme')
  })

  it('cannot overwrite another tenant or a deleted model', async () => {
    const response = await app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, headers: { 'x-tenant': 'other' }, payload: { capabilityOverrides: null } })
    expect(response.statusCode).toBe(404)
    await store.deleteModel(id, 'default')
    expect(await store.updateModel(id, 'default', { capabilityOverrides: null })).toBeNull()
    const raw = (await db.execute({ sql: 'SELECT capabilities FROM models WHERE id = ?', args: [id] })).rows[0].capabilities
    expect(JSON.parse(String(raw))).toEqual(overrides)
  })
})
