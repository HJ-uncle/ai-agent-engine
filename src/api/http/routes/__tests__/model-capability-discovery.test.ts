import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { modelsRoutes } from '../models.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { readCatalogSnapshot, refreshCatalogCapabilities } from '../../../../storage/models/capability-discovery.js'
import { resolveModelConfig } from '../../../../core/llm-adapter/resolve-model.js'
import { fetchCatalogCapabilities, parseCatalogCapabilities } from '../../../../core/model-capabilities/discovery.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'db'.repeat(32) })
const root = path.resolve('.e2e-tmp', 'catalog-discovery')
const connection = { provider: 'custom', modelId: 'deepseek-flash', apiFormat: 'openai',
  apiKey: 'fixture-catalog-key-first-1234', baseUrl: 'https://gateway.invalid/tenant-a/v1', discoverCapabilities: true }
const entry = { id: connection.modelId, context_window: 1_048_576, max_output_tokens: 8192,
  input_modalities: ['text', 'image'], output_modalities: ['text'], api_capabilities: { chat_completions: { tool_calling: false } },
  extraParams: { ignored: 'not-from-user' }, apiKey: 'not-from-user' }
const facts = { vision: true, toolCalling: false, contextWindow: 1_048_576, maxOutputTokens: 8192 }
const upstream = vi.fn<typeof fetch>()
let app: FastifyInstance
let fixture: string
let tenant: string
let admin: boolean
const post = (path: string, payload: object = {}) => app.inject({ method: 'POST', url: `/api/v1/${path}`, payload })
const update = (id: string, payload: object) => app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload })
const list = async () => (await app.inject('/api/v1/models')).json().data
const refresh = (id: string) => post(`models/${id}/discover-capabilities`)

describe.each(['sqlite', 'file'])('DeepSeek catalog on %s connections', backend => {
  beforeEach(async () => {
    fs.mkdirSync(root, { recursive: true })
    fixture = fs.mkdtempSync(path.join(root, 'case-'))
    vi.stubEnv('AETHER_GLOBAL_DIR', fixture)
    vi.stubEnv('AETHER_ASSOCIATED_DB', path.join(fixture, 'engine.sqlite'))
    vi.stubEnv('AETHER_MODEL_STORE', backend)
    vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
    vi.stubEnv('CONTEXT_WINDOW_BUDGET', '')
    vi.stubEnv('AUTH_ENABLED', 'true')
    vi.stubGlobal('fetch', upstream.mockReset().mockImplementation(async () => Response.json({ data: [entry] })))
    tenant = 'default'
    admin = true
    await initDb()
    app = Fastify({ logger: false })
    app.addHook('onRequest', async request => {
      Object.assign(request, { authContext: { tenantId: tenant, roles: admin ? ['admin'] : [] } })
    })
    await app.register(modelsRoutes)
    await app.register(modelGatewayRoutes)
  })
  afterEach(async () => {
    await app.close()
    await closeDb()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    if (path.dirname(fixture) !== root || !path.basename(fixture).startsWith('case-')) throw new Error('Invalid fixture directory')
    fs.rmSync(fixture, { recursive: true, force: true })
  })

  it('persists only declared fields, not manual overrides or a live verification, and feeds the same connection to child agents', async () => {
    const created = await post('models', connection)
    expect(created.statusCode).toBe(200)
    expect(created.body).not.toContain('not-from-user')
    expect(created.body).not.toContain(connection.apiKey)
    expect(created.json().data).toMatchObject({ discoveredCapabilities: facts, capabilityOverrides: null,
      resolvedCapabilities: { ...facts, thinking: true }, effectiveContextWindow: 268_000, verificationLevel: 'inferred' })
    const { id } = created.json().data
    expect(String(upstream.mock.calls[0][0])).toBe(`${connection.baseUrl}/models`)
    expect(upstream.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' })
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get('authorization')).toBe(`Bearer ${connection.apiKey}`)
    expect((await update(id, { isEnabled: true })).json().data.discoveredCapabilities).toEqual(facts)
    await closeDb()
    await initDb()
    expect((await list())[0]).toMatchObject({ discoveredCapabilities: facts, capabilityOverrides: null, effectiveContextWindow: 268_000 })
    const config = await resolveModelConfig({ tenantId: tenant, model: id })
    expect(config.capabilities).toMatchObject(facts)
    expect(config.contextWindowConfigured).toBe(false)
    const child = await resolveModelConfig({ tenantId: tenant, parent: config, overrides: { capabilities: { vision: false } } })
    expect(child.capabilities).toMatchObject({ ...facts, vision: false })
    const different = await resolveModelConfig({ tenantId: tenant, model: id, overrides: { apiKey: 'fixture-different' } })
    expect(different.capabilities.vision).toBe(false)
    const patch = { vision: false, toolCalling: true, contextWindow: 500_000, maxOutputTokens: 9999 }
    const updated = (await update(id, { capabilityOverrides: patch })).json().data
    expect(updated).toMatchObject({ capabilityOverrides: patch, resolvedCapabilities: { ...patch, maxOutputTokens: 8192 }, effectiveContextWindow: 500_000 })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('keeps a turn consistent while the newer refresh wins, without carrying facts across credential changes', async () => {
    const { id } = (await post('models', connection)).json().data
    await update(id, { isEnabled: true })
    const saved = (await new ModelsStore().getModelById(id, tenant))!
    const catalogSnapshot = await readCatalogSnapshot(saved)
    expect(catalogSnapshot?.facts).toEqual(facts)
    let release!: (response: Response) => void
    upstream.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
    const slow = refreshCatalogCapabilities(saved)
    upstream.mockResolvedValueOnce(Response.json({ data: [{ id: connection.modelId, input_modalities: ['text'] }] }))
    expect((await refreshCatalogCapabilities(saved)).discoveredCapabilities).toEqual({ vision: false })
    release(Response.json({ data: [entry] }))
    await slow
    const resolve = () => resolveModelConfig({ tenantId: tenant, model: id, catalogSnapshot })
    expect((await resolve()).discoveredCapabilities).toEqual(facts)
    expect((await resolveModelConfig({ tenantId: tenant, model: id })).discoveredCapabilities).toEqual({ vision: false })
    await update(id, { apiKey: 'fixture-catalog-key-replaced' })
    expect((await resolve()).discoveredCapabilities).toBeUndefined()
  })

  it('isolates a damaged cache row and drops unexpected fields on read', async () => {
    const { id } = (await post('models', connection)).json().data
    const other = (await post('models', { ...connection, provider: 'openai' })).json().data
    const write = (record: string, value: string) => getDb().execute({
      sql: 'UPDATE model_catalog_capabilities SET facts = ? WHERE tenant_id = ? AND model_record_id = ?', args: [value, tenant, record],
    })
    await write(id, '{')
    await write(other.id, JSON.stringify({ vision: true, toolCalling: 'true', contextWindow: -1, extraParams: { seed: 123 } }))
    const models = await list()
    expect(models.find((model: { id: string }) => model.id === id).discoveredCapabilities).toBeUndefined()
    expect(models.find((model: { id: string }) => model.id === other.id).discoveredCapabilities).toEqual({ vision: true })
  })

  it('isolates tenants, same-name connections, protocol changes and rotated secrets even with the same masked suffix', async () => {
    const { id } = (await post('models', connection)).json().data
    const other = (await post('models', { ...connection, provider: 'openai', discoverCapabilities: false })).json().data
    expect(other.discoveredCapabilities).toBeUndefined()
    expect(other.resolvedCapabilities.vision).toBe(false)
    admin = false
    expect((await refresh(id)).statusCode).toBe(403)
    admin = true
    tenant = 'another'
    expect((await refresh(id)).statusCode).toBe(404)
    tenant = 'default'
    expect((await post(`models/${id}/discover-capabilities`, { baseUrl: 'https://wrong.invalid' })).statusCode).toBe(400)
    expect(upstream).toHaveBeenCalledTimes(1)
    expect((await update(id, { apiKey: 'fixture-catalog-key-second-1234' })).json().data.discoveredCapabilities).toBeUndefined()
    expect((await list()).every((model: any) => !model.discoveredCapabilities)).toBe(true)
    expect((await refresh(id)).json().data.status).toBe('updated')
    expect((await update(id, { apiFormat: 'anthropic' })).json().data.discoveredCapabilities).toBeUndefined()
    upstream.mockResolvedValueOnce(Response.json({ data: [{ ...entry, api_capabilities: { anthropic_messages: { thinking: false } } }] }))
    expect((await refresh(id)).json().data.discoveredCapabilities).toMatchObject({ thinking: false, vision: true })
    expect(String(upstream.mock.calls.at(-1)![0])).toBe(`${connection.baseUrl}/models`)
    const headers = new Headers(upstream.mock.calls.at(-1)![1]?.headers)
    expect(headers.get('x-api-key')).toBe('fixture-catalog-key-second-1234')
    expect(headers.has('authorization')).toBe(false)
  })

  it('binds a headers-only connection to the saved header version without adding fallback credentials', async () => {
    const token = 'fixture-private-token'
    const created = await post('models', { ...connection, apiKey: undefined, extraHeaders: { 'x-access-token': token } })
    expect(created.statusCode, created.body).toBe(200)
    expect(created.body).not.toContain(token)
    const { id } = created.json().data
    expect((await list())[0].discoveredCapabilities).toEqual(facts)
    const headers = new Headers(upstream.mock.calls[0][1]?.headers)
    expect(headers.get('x-access-token')).toBe(token)
    expect(headers.has('authorization') || headers.has('x-api-key')).toBe(false)
    expect((await update(id, { isEnabled: true })).statusCode).toBe(200)
    expect((await resolveModelConfig({ tenantId: tenant, model: id })).capabilities.vision).toBe(true)
    expect((await update(id, { extraHeaders: { 'x-access-token': 'fixture-new-token' } })).statusCode).toBe(200)
    expect((await list())[0].discoveredCapabilities).toBeUndefined()
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('keeps the last good declaration on transport failure, clears it for ID-only lists, and never lets a failed lookup block a save', async () => {
    upstream.mockRejectedValueOnce(new Error(`secret: ${connection.apiKey}`))
    const saved = await post('models', connection)
    expect(saved.statusCode).toBe(200)
    expect(saved.body).not.toContain(connection.apiKey)
    const { id } = saved.json().data
    expect((await refresh(id)).json().data.status).toBe('updated')
    upstream.mockResolvedValueOnce(new Response(connection.apiKey, { status: 403 }))
    expect((await refresh(id)).json().data).toEqual({ status: 'unavailable', discoveredCapabilities: facts })
    upstream.mockResolvedValueOnce(Response.json({ data: [{ id: connection.modelId }, { ...entry, id: 'deepseek-flash-other' }] }))
    expect((await refresh(id)).json().data).toEqual({ status: 'undeclared' })
    expect((await list())[0].resolvedCapabilities).toMatchObject({ vision: false, toolCalling: true })
  })

  it('refreshes imported Responses connections by record ID and invalidates on gateway credential rotation', async () => {
    const gateway = { key: 'company', name: 'Company', apiFormat: 'openai-responses', baseUrl: connection.baseUrl,
      auth: { type: 'bearer' }, models: [{ modelId: connection.modelId }] }
    const load = (apiKey: string) => post('model-gateways/import', { document: { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [gateway] }, credentials: { company: { apiKey } } })
    const imported = await load(connection.apiKey)
    expect(imported.statusCode).toBe(200)
    const id = imported.json().data.models[0].id
    expect(upstream).not.toHaveBeenCalled()
    upstream.mockResolvedValueOnce(Response.json({ data: [{ ...entry, api_capabilities: { responses: {} } }] }))
    expect((await refresh(id)).json().data.status).toBe('updated')
    expect((await list())[0].resolvedCapabilities.vision).toBe(true)
    expect((await resolveModelConfig({ tenantId: tenant, model: id })).capabilities.vision).toBe(true)
    expect((await load('fixture-replacement-key-1234')).statusCode).toBe(200)
    expect((await list())[0].discoveredCapabilities).toBeUndefined()
    expect((await resolveModelConfig({ tenantId: tenant, model: id })).capabilities.vision).toBe(false)
  })
})

it('rejects ambiguous/mismatched declarations and never turns malformed fields into permissions', () => {
  const parse = (...data: unknown[]) => parseCatalogCapabilities({ data }, connection.modelId, 'chat_completions')
  expect(parse(entry, entry)).toBeUndefined()
  expect(parse({ ...entry, output_modalities: ['image'] })).toBeUndefined()
  expect(parse({ ...entry, api_capabilities: { anthropic_messages: {} } })).toBeUndefined()
  expect(parse({ ...entry, input_modalities: ['image', false], context_window: -1, max_output_tokens: 'infinite' })).toEqual({ toolCalling: false })
  expect(parse({ ...entry, input_modalities: ['text'], api_capabilities: { chat_completions: { context_window: 32768 } } })).toEqual({ vision: false, contextWindow: 32768, maxOutputTokens: 8192 })
})

it('reads only the saved gateway path over HTTP and rejects redirects or oversized responses', async () => {
  const server = Fastify({ logger: false })
  const seen: string[] = []
  server.addHook('onRequest', async request => { seen.push(`${request.method} ${request.url}`) })
  server.get('/team/anthropic/v1/models', async (request, reply) => {
    if (request.headers['x-api-key'] !== connection.apiKey || request.headers.authorization) return reply.code(403).send()
    return { data: [{ ...entry, api_capabilities: { anthropic_messages: { tool_calling: false } } }] }
  })
  server.get('/redirect/models', async (_, reply) => reply.code(302).header('location', '/other/models').send())
  server.get('/large/models', async () => ({ data: [entry], padding: ' '.repeat(2 * 1024 * 1024) }))
  const origin = await server.listen({ host: '127.0.0.1', port: 0 })
  try {
    const read = (path: string) => fetchCatalogCapabilities({ ...connection, apiFormat: 'auto', baseUrl: origin + path }, connection)
    await expect(read('/team/anthropic')).resolves.toEqual(facts)
    await expect(read('/redirect')).rejects.toThrow()
    await expect(read('/large')).rejects.toThrow()
    expect(seen).toEqual(['GET /team/anthropic/v1/models', 'GET /redirect/models', 'GET /large/models'])
  } finally { await server.close() }
})
