/** A custom image ID must survive real HTTP writes, both persistence backends and catalog upgrades. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer, type RequestListener, type Server } from 'node:http'
import { Writable } from 'node:stream'
import { createCanvas } from '@napi-rs/canvas'
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import { pino } from 'pino'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../../../../observability/logger.js'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { up as addImageHeaders } from '../../../../storage/sqlite/migrations/042_model_image_headers.js'
import { up as addImageHost } from '../../../../storage/sqlite/migrations/041_image_host_model.js'
import { up as addModelKind } from '../../../../storage/sqlite/migrations/040_model_kind.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'

vi.hoisted(() => {
  process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/image-model-catalog/bootstrap'
  process.env.LOG_LEVEL = 'silent'; process.env.ENCRYPTION_KEY = 'bc'.repeat(32)
})
const root = path.resolve('.e2e-tmp', 'image-model-catalog')
const collection = '/api/v1/models', gatewayCollection = '/api/v1/model-gateways/models'
const token = 'fixture-image-credential-001'
let fixture: string, app: FastifyInstance | undefined, upstream: Server | undefined, withTurns = false
const calls: Array<{ method?: string; path?: string; bearer?: string; key?: string | string[]; extra?: string | string[] }> = []

beforeEach(() => {
  fs.mkdirSync(root, { recursive: true }); fixture = fs.mkdtempSync(path.join(root, 'case-')); calls.length = 0
  for (const [key, value] of Object.entries({ AETHER_GLOBAL_DIR: fixture, AETHER_ASSOCIATED_DB: path.join(fixture, 'model.db'),
    AETHER_SQLITE_SCHEMA: 'full', AUTH_ENABLED: 'false', AETHER_DESKTOP_OWNED: '1', AETHER_ENGINE_HOST: '127.0.0.1' })) vi.stubEnv(key, value)
})
afterEach(async () => {
  if (withTurns) {
    const { activeStreams } = await import('../../../../core/stream-pipeline/stream-bus.js')
    for (const [id, stream] of activeStreams) { if (stream.disconnectTimeout) clearTimeout(stream.disconnectTimeout); await stream.endOrdered(); activeStreams.delete(id) }
    await (await import('../../../../storage/memory/db.js')).closeMemoryDb(); withTurns = false
  }
  vi.restoreAllMocks()
  await app?.close(); app = undefined; await closeDb()
  if (upstream) { const server = upstream; upstream = undefined; server.closeAllConnections(); await new Promise<void>((done, reject) => server.close(err => err ? reject(err) : done())) }
  vi.unstubAllEnvs()
  if (fs.lstatSync(fixture).isSymbolicLink() || path.dirname(fs.realpathSync(fixture)) !== fs.realpathSync(root) || !path.basename(fixture).startsWith('case-')) throw new Error('Unexpected fixture path')
  fs.rmSync(fixture, { recursive: true, maxRetries: 8, retryDelay: 50 })
})
afterAll(() => { if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root) })

async function open(backend: 'file' | 'sqlite', turnOrigin?: string, logs?: string[]) {
  if (app) { await app.close(); await closeDb() }
  vi.stubEnv('AETHER_MODEL_STORE', backend)
  if (turnOrigin) {
    withTurns = true
    for (const [key, value] of Object.entries({ WORKSPACE_ROOT: path.join(fixture, 'private'), AETHER_ALLOWED_WORKSPACE_ROOTS: root, AETHER_WORKSPACE_BINDINGS_FILE: path.join(fixture, 'bindings.json'), SKILLS_ROOT: path.join(fixture, 'skills'), MCP_CONFIG_PATH: path.join(fixture, 'mcp.json'),
      AETHER_CONFIG_STORE: 'sqlite', DEFAULT_SECURITY_MODE: 'standard', MEMORY_DB_PATH: path.join(fixture, 'memory.db'), HISTORY_BACKEND: 'jsonl', ENABLE_LONG_TERM_MEMORY: 'false', OSM_MODE: 'off', QA_LOG_ENABLED: 'false',
      OPENAI_API_KEY: 'fixture-only-no-default', OPENAI_BASE_URL: turnOrigin + '/wrong-default', LLM_PROVIDER: 'openai', LLM_PRIMARY_MODEL: 'fixture-unselected', LLM_FALLBACK_MODEL: '', LLM_SUMMARIZE_MODEL: '' })) vi.stubEnv(key, value)
  }
  if (backend === 'sqlite' || turnOrigin) await initDb()
  const capture = logs && pino(new Writable({ write(chunk, _encoding, done) { logs.push(chunk.toString()); done() } }))
  if (capture) vi.spyOn(logger, 'child').mockImplementation(bindings => capture.child(bindings))
  const options: FastifyServerOptions = { ...(capture ? { loggerInstance: capture } : { logger: false }), ajv: { customOptions: { allowUnionTypes: true } } }
  const server = Fastify(options)
  app = server
  if (turnOrigin) server.addHook('onRequest', async (_req, reply) => { reply.raw.setTimeout = () => reply.raw })
  await server.register(modelsRoutes); await server.register(modelGatewayRoutes)
  if (turnOrigin) await server.register((await import('../chat.js')).chatRoutes)
  return server
}
function ordinary(modelId: string, patch: Record<string, unknown> = {}) {
  return { modelId, provider: 'custom', baseUrl: 'https://image-model.invalid/v1', apiKey: token, ...patch }
}
type Entry = { id: string; modelId: string; modelKind: string; displayName?: string; imageHostModel?: string | null }
async function listed(url = collection): Promise<Entry[]> {
  const response = await app!.inject(url); expect(response.statusCode, response.body).toBe(200); return response.json().data
}
async function importModels(models: { modelId: string; displayName?: string; modelKind?: string; imageHostModel?: string | null }[], selected?: string[], baseUrl = 'https://imported-models.invalid/v1', extraHeaders: Record<string, string> = { 'x-project': 'images' }) {
  return app!.inject({ method: 'POST', url: '/api/v1/model-gateways/import', payload: {
    document: { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [{ key: 'sample', name: 'Sample',
      baseUrl, ...(baseUrl.startsWith('http:') ? { allowInsecureHttp: true } : {}), apiFormat: 'openai-responses',
      auth: { type: 'bearer', requiredHeaders: Object.keys(extraHeaders) }, models }] },
    ...(selected ? { models: { sample: selected } } : {}), credentials: { sample: { apiKey: token, extraHeaders } },
  } })
}
async function startUpstream(listener?: RequestListener) {
  const server = createServer(listener ?? ((req, res) => {
    calls.push({ method: req.method, path: req.url, bearer: req.headers.authorization, key: req.headers['x-api-key'], extra: req.headers['x-project'] })
    const id = req.url?.split('/').pop()
    res.writeHead(req.method !== 'GET' ? 400 : id === 'unlisted-image' ? 404 : id === 'no-get-image' ? 405 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ id }))
  })); upstream = server
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No loopback port')
  return `http://127.0.0.1:${address.port}/vendor/v1`
}

describe.each(['file', 'sqlite'] as const)('image model catalog (%s)', backend => {
  it('persists explicit categories through CRUD and reopening, infers old image names, and rejects invalid updates', async () => {
    const server = await open(backend)
    const create = async (name: string, patch: Record<string, unknown>, kind: string) => {
      const response = await server.inject({ method: 'POST', url: collection, payload: ordinary(name, patch) })
      expect(response.statusCode, response.body).toBe(200); expect(response.json().data).toMatchObject({ modelId: name, modelKind: kind, isEnabled: kind === 'image' })
      return response.json().data.id as string
    }
    const id = await create('studio-local-v3', { modelKind: 'image' }, 'image')
    await create('gpt-image-1', {}, 'image'); await create('gpt-image-text-alias', { modelKind: 'chat' }, 'chat')
    await create('vision-assistant', { capabilityOverrides: { vision: true } }, 'chat')
    const put = (payload: Record<string, unknown>) => server.inject({ method: 'PUT', url: `${collection}/${id}`, payload })
    expect((await put({ displayName: 'Illustrator' })).json().data).toMatchObject({ id, modelKind: 'image' })
    expect((await put({ modelKind: 'chat' })).json().data.modelKind).toBe('chat'); expect((await put({ modelKind: 'image' })).json().data.modelKind).toBe('image')
    const invalid = await put({ modelKind: 'vision', displayName: 'corrupted' }); expect(invalid.statusCode).toBe(400)
    const invalidCreate = await server.inject({ method: 'POST', url: collection, payload: ordinary('no-entry', { modelKind: 'vision' }) }); expect(invalidCreate.statusCode).toBe(400)
    await open(backend)
    const entries = await listed(); expect(entries).toHaveLength(4)
    expect(entries.find(entry => entry.id === id)).toMatchObject({ modelKind: 'image', displayName: 'Illustrator' })
    expect(Object.fromEntries(entries.map(m => [m.modelId, m.modelKind]))).toEqual({ 'studio-local-v3': 'image', 'gpt-image-1': 'image', 'gpt-image-text-alias': 'chat', 'vision-assistant': 'chat' })
  })

  it('stores a Responses host across restart and reimport only when explicitly selected, validates both host and image, and clears it on direct mode', async () => {
    const server = await open(backend)
    const post = (payload: Record<string, unknown>) => server.inject({ method: 'POST', url: collection, payload })
    const valid = await post(ordinary('manual-art', { modelKind: 'image', imageHostModel: 'host-A' })); expect(valid.json().data.imageHostModel).toBe('host-A')
    const id = valid.json().data.id as string
    for (const bad of ['', 'two words', 'bad\u0001', 'manual-art', 'a'.repeat(257), false]) {
      expect((await post(ordinary('manual-art', { modelKind: 'image', imageHostModel: bad }))).statusCode).toBe(400)
      expect((await server.inject({ method: 'PUT', url: collection + '/' + id, payload: { imageHostModel: bad } })).statusCode).toBe(400)
    }
    expect((await post(ordinary('chat-model', { modelKind: 'chat', imageHostModel: 'host-A' }))).statusCode).toBe(400)
    expect((await server.inject({ method: 'POST', url: collection + '/new/test', payload: ordinary('manual-art', { modelKind: 'image', imageHostModel: 'manual-art' }) })).statusCode).toBe(400)
    const a = { modelId: 'gpt-image-2.6-flare', modelKind: 'image' }, b = { modelId: 'art-B', modelKind: 'image' }
    const imported = await importModels([a, b]); expect(imported.statusCode, imported.body).toBe(200)
    const gatewayId = imported.json().data.models.find((m: Entry) => m.modelId === a.modelId).id
    const configured = await importModels([a,b].map(m => ({ ...m, imageHostModel: 'host-X' })), [a.modelId]); expect(configured.statusCode, configured.body).toBe(200)
    const reread = await importModels([a,b]); expect(reread.statusCode, reread.body).toBe(200)
    await open(backend); const rows = await listed()
    expect(rows.find(m => m.id === id)?.imageHostModel).toBe('host-A'); expect(rows.find(m => m.id === gatewayId)?.imageHostModel).toBe('host-X'); expect(rows.find(m => m.modelId === b.modelId)?.imageHostModel ?? null).toBeNull()
    expect((await importModels([{ ...a, imageHostModel: null }])).json().data.models.find((m: Entry) => m.id === gatewayId).imageHostModel).toBeNull()
    expect((await app!.inject({ method: 'PUT', url: collection + '/' + id, payload: { modelKind: 'chat' } })).json().data.imageHostModel).toBeNull()
    expect((await importModels([{ ...b, imageHostModel: b.modelId }])).statusCode).toBe(400)
  })

  it('keeps existing Responses header rules when reimporting or reopening a gateway', async () => {
    await open(backend)
    const models = [{ modelId: 'response-draw', modelKind: 'image', imageHostModel: 'response-host' }]
    const headers = { 'Content-Type': 'application/json; charset=utf-8' }
    const first = await importModels(models, undefined, undefined, headers)
    expect(first.statusCode).toBe(200)
    const saved = first.json().data.models[0]
    await open(backend)
    const second = await importModels(models, undefined, undefined, headers)
    expect(second.statusCode).toBe(200)
    expect(second.json().data.models[0]).toMatchObject({ id: saved.id, imageHostModel: 'response-host' })
  })

  it('fills missing explicit categories on reimport without replacing IDs, overwriting a choice or upgrading an unselected record', async () => {
    await open(backend)
    const original = [{ modelId: 'render-one', displayName: 'Original name' }, { modelId: 'render-two' }, { modelId: 'render-three', modelKind: 'chat' }, { modelId: 'dall-e-3' }]
    const first = await importModels(original); expect(first.statusCode, first.body).toBe(200)
    const before = await listed(gatewayCollection); const identities = Object.fromEntries(before.map(model => [model.modelId, model.id]))
    expect(before.find(m => m.modelId === 'render-one')?.modelKind).toBe('chat')
    const changed = await importModels(original.map(entry => ({ ...entry, displayName: 'New label', modelKind: 'image' })), ['render-one', 'render-three'])
    expect(changed.statusCode, changed.body).toBe(200); expect(changed.json().data.gateways[0].created).toEqual([])
    expect(changed.json().data.gateways[0].existing).toEqual(['render-one', 'render-three'].map(modelId => ({ modelId, id: identities[modelId] })))
    await open(backend)
    for (const list of [await listed(), await listed(gatewayCollection)]) {
      expect(Object.fromEntries(list.map(m => [m.modelId, m.id]))).toEqual(identities)
      expect(Object.fromEntries(list.map(m => [m.modelId, m.modelKind]))).toEqual({ 'render-one': 'image', 'render-two': 'chat', 'render-three': 'chat', 'dall-e-3': 'image' })
      expect(list.find(m => m.modelId === 'render-one')?.displayName).toBe('Original name')
    }
  })

  it('routes the desktop direct and queued model identities to their own provider, including identical image slugs and a legacy chat turn', async () => {
    const slug = 'studio-render', ordinaryKey = 'fixture-private-drawing-account', chatKey = 'fixture-legacy-chat-account'
    const sent: { path?: string; model?: string; account: string; project?: string | string[]; n?: number }[] = []
    const image = createCanvas(7, 5).toBuffer('image/png').toString('base64')
    const origin = await startUpstream(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk.toString()
      const body = JSON.parse(raw || '{}')
      const account = req.headers['x-api-key'] === ordinaryKey ? 'manual' : req.headers.authorization === `Bearer ${token}` ? 'imported' : req.headers.authorization === `Bearer ${chatKey}` ? 'legacy' : 'wrong'
      sent.push({ path: req.url, account, model: body.model, project: req.headers['x-project'], n: body.n })
      if (req.url === '/vendor/v1/manual/images/generations' && account === 'manual' || req.url === '/vendor/v1/gateway/images/generations' && account === 'imported') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ b64_json: image }] })); return
      }
      if (req.url === '/vendor/v1/text/chat/completions' && account === 'legacy') {
        const chunk = { id: 'legacy-output', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'legacy-chat-answer' }, finish_reason: 'stop' }] }
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`); return
      }
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Wrong provider or credentials' } }))
    })
    const project = path.join(fixture, 'project'); fs.mkdirSync(project)
    const server = await open(backend, origin)
    const add = async (payload: ReturnType<typeof ordinary>) => {
      const created = await server.inject({ method: 'POST', url: collection, payload }); expect(created.statusCode, created.body).toBe(200)
      const id = created.json().data.id as string
      if ('modelKind' in payload && payload.modelKind === 'image') expect(created.json().data.isEnabled).toBe(true)
      else { const enabled = await server.inject({ method: 'PUT', url: `${collection}/${id}`, payload: { isEnabled: true } }); expect(enabled.statusCode, enabled.body).toBe(200) }
      return id
    }
    const manualId = await add(ordinary(slug, { modelKind: 'image', apiFormat: 'anthropic', apiKey: ordinaryKey, baseUrl: origin + '/manual' }))
    const imported = await importModels([{ modelId: slug, modelKind: 'image' }], undefined, origin + '/gateway'); expect(imported.statusCode, imported.body).toBe(200)
    const gatewayId = imported.json().data.models[0].id as string; expect(gatewayId).not.toBe(manualId)
    const chatSlug = 'legacy-chat-model'; await add(ordinary(chatSlug, { apiFormat: 'openai', apiKey: chatKey, baseUrl: origin + '/text' }))
    const collidingTextId = await add(ordinary(slug, { provider: 'openai', modelKind: 'chat', apiFormat: 'openai', apiKey: chatKey, baseUrl: origin + '/text' }))
    for (const [sessionId, selection, expectedId, actualId, output] of [
      ['image-manual', { model: manualId, requiredModelKind: 'image' }, manualId, slug, '图片已生成'],
      ['image-gateway', { model: slug, modelRef: gatewayId, requiredModelKind: 'image' }, gatewayId, slug, '图片已生成'],
      ['text-legacy', { model: chatSlug }, chatSlug, chatSlug, 'legacy-chat-answer'],
      ['text-same-slug', { model: collidingTextId }, collidingTextId, slug, 'legacy-chat-answer'],
    ] as const) {
      const turn = await server.inject({ method: 'POST', url: '/chat', headers: { 'x-aether-run-lifetime': 'durable' }, payload: {
        message: 'Fixture request', sessionId, ...selection, workspacePaths: [project], memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [], thinkingMode: false,
      } })
      expect(turn.statusCode, turn.body).toBe(200); expect(turn.body).toContain(output)
      const snapshot = await server.inject(`/chat/snapshot?sessionId=${sessionId}`)
      expect(snapshot.json().data.run).toMatchObject({ modelId: expectedId, actualModelId: actualId, status: 'succeeded' })
    }
    // A model may change after the desktop checks its catalog or while a frozen request crosses the network.
    const reclassified = await server.inject({ method: 'PUT', url: `${collection}/${manualId}`, payload: { modelKind: 'chat' } })
    expect(reclassified.statusCode).toBe(200)
    for (const selection of [{ model: manualId }, { model: slug }, { model: 'changed-upstream-id', modelRef: gatewayId }]) {
      const declined = await server.inject({ method: 'POST', url: '/chat', payload: { message: 'Do not send', sessionId: 'changed-image', ...selection, requiredModelKind: 'image', workspacePaths: [project] } })
      expect(declined.statusCode, declined.body).toBe(409); expect(declined.body).toContain('未发送生成请求')
    }
    for (const expected of [{ requiredModelKind: 'image', requiredImageHostModel: 'changed-host' }, { requiredImageHostModel: 'missing-kind' }]) {
      const declined = await server.inject({ method: 'POST', url: '/chat', payload: { message: 'Do not send', sessionId: 'changed-host', model: slug, modelRef: gatewayId, ...expected, workspacePaths: [project] } })
      expect(declined.statusCode, declined.body).toBe(409); expect(declined.body).toContain('未发送生成请求')
    }
    expect(sent).toEqual([
      { path: '/vendor/v1/manual/images/generations', model: slug, account: 'manual', n: 1 },
      { path: '/vendor/v1/gateway/images/generations', model: slug, account: 'imported', project: 'images', n: 1 },
      { path: '/vendor/v1/text/chat/completions', model: chatSlug, account: 'legacy' },
      { path: '/vendor/v1/text/chat/completions', model: slug, account: 'legacy' },
    ])
  }, 30_000)

  it('uses saved custom headers for Images only, retains them on reimport, and never exposes their values', async () => {
    const initial = randomUUID(), current = randomUUID(), added = randomUUID()
    const logs: string[] = []
    const seen: Array<{ path: string; method: string; project: string; second: boolean; bearer: boolean; noStandardAuth: boolean; model: string }> = []
    const pixels = createCanvas(3, 2).toBuffer('image/png').toString('base64')
    const origin = await startUpstream(async (req, res) => {
      let raw = ''; for await (const part of req) raw += part.toString()
      const body = JSON.parse(raw || '{}')
      const header = req.headers['x-project']
      seen.push({ path: req.url ?? '', method: req.method ?? '', project: header === current ? 'current' : header === initial ? 'initial' : 'wrong',
        second: req.headers['x-second'] === added, bearer: req.headers.authorization === 'Bearer ' + token,
        noStandardAuth: !req.headers.authorization && !req.headers['x-api-key'], model: body.model ?? '' })
      const denied = body.prompt === 'Reject the image' || req.url?.endsWith('/rejected')
      res.writeHead(denied ? 401 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(denied ? { error: { message: String(header) } } : req.method === 'GET'
        ? { id: req.url?.split('/').pop() } : { data: [{ b64_json: pixels }], diagnostic: String(header) }))
    })
    const project = path.join(fixture, 'project'); fs.mkdirSync(project)
    let server = await open(backend, origin, logs)
    const safe = (text: string) => { for (const value of [initial, current, added]) expect(text.includes(value)).toBe(false) }
    const manual = { provider: 'custom', modelId: 'manual-draw', modelKind: 'image', baseUrl: origin + '/manual', apiKey: token, extraHeaders: { 'X-Project': initial } }
    const created = await server.inject({ method: 'POST', url: collection, payload: manual })
    safe(created.body); expect(created.statusCode).toBe(200)
    const modelId = created.json().data.id as string
    expect(created.json().data).toMatchObject({ extraHeaderNames: ['x-project'] }); expect(created.json().data).not.toHaveProperty('extraHeaders')
    const put = (payload: Record<string, unknown>) => server.inject({ method: 'PUT', url: `${collection}/${modelId}`, payload })
    const probe = (id: string, payload: Record<string, unknown> = {}) => server.inject({ method: 'POST', url: `${collection}/${id}/test`, payload })
    for (const response of [await put({ baseUrl: origin + '/other' }), await put({ baseUrl: origin + '/other', extraHeaders: { 'x-project': current } }),
      await probe(modelId, { baseUrl: origin + '/other' }), await probe(modelId, { baseUrl: origin + '/other', extraHeaders: { 'x-project': current } }),
      await put({ modelKind: 'chat' }), await put({ extraHeaders: { authorization: initial } }), await put({ apiKey: null, extraHeaders: { 'x-project': null } })]) {
      safe(response.body); expect(response.statusCode).toBe(400)
    }
    expect(seen).toEqual([])
    const draft = await probe('new', manual); safe(draft.body); expect(draft.json().data.success).toBe(true)
    const importGateway = (baseUrl: string, extraHeaders: Record<string, string>) => server.inject({ method: 'POST', url: '/api/v1/model-gateways/import', payload: {
      document: { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [{ key: 'private-images', name: 'Private Images',
        baseUrl, allowInsecureHttp: true, apiFormat: 'openai', auth: { type: 'none', requiredHeaders: Object.keys(extraHeaders) }, models: [{ modelId: 'gateway-draw', modelKind: 'image' }] }] },
      credentials: { 'private-images': { extraHeaders } },
    } })
    const first = await importGateway(origin + '/gateway', { 'x-project': current }); safe(first.body); expect(first.statusCode).toBe(200)
    const gatewayId = first.json().data.models[0].id as string
    const conflict = await importGateway(origin + '/other', { 'x-project': initial }); safe(conflict.body); expect(conflict.statusCode).toBe(409)
    const merged = await importGateway(origin + '/gateway', { 'x-second': added }); safe(merged.body); expect(merged.statusCode).toBe(200)
    expect(merged.json().data.models[0].id).toBe(gatewayId)
    const repeat = await importGateway(origin + '/gateway', {}); safe(repeat.body); expect(repeat.statusCode).toBe(200)
    expect(repeat.json().data.gateways[0].revision).toBe(merged.json().data.gateways[0].revision)
    server = await open(backend, origin, logs)
    const listedModels = await server.inject(collection); safe(listedModels.body); expect(listedModels.statusCode).toBe(200)
    const saved = listedModels.json().data.find((model: Entry) => model.id === modelId)
    expect(saved.extraHeaderNames).toEqual(['x-project']); expect(saved).not.toHaveProperty('extraHeaders')
    const { resolveModelConfig } = await import('../../../../core/llm-adapter/resolve-model.js')
    for (const id of [modelId, gatewayId]) {
      await expect(resolveModelConfig({ tenantId: 'default', model: id })).rejects.toThrow('不能用于聊天请求')
    }
    const override = await probe(gatewayId, { extraHeaders: { 'x-project': initial } }); safe(override.body); expect(override.statusCode).toBe(400)
    const invalid = await probe('new', { ...manual, apiKey: undefined, modelId: 'rejected' }); safe(invalid.body); expect(invalid.json().data.success).toBe(false)
    expect((await probe(gatewayId)).json().data.success).toBe(true)
    const turn = async (sessionId: string, image: 'manual' | 'gateway', rejected = false) => {
      const response = await server.inject({ method: 'POST', url: '/chat', headers: { 'x-aether-run-lifetime': 'durable' }, payload: {
        message: rejected ? 'Reject the image' : 'Draw one image', sessionId, requiredModelKind: 'image',
        ...(image === 'manual' ? { model: modelId } : { model: 'gateway-draw', modelRef: gatewayId }),
        workspacePaths: [project], memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [], thinkingMode: false,
      } })
      safe(response.body); expect(response.statusCode).toBe(200)
      const snapshot = await server.inject(`/chat/snapshot?sessionId=${sessionId}`)
      safe(snapshot.body); expect(snapshot.json().data.run.status).toBe(rejected ? 'failed' : 'succeeded')
    }
    await turn('manual-with-key', 'manual')
    const changed = await put({ apiKey: null, extraHeaders: { 'x-project': current } }); safe(changed.body); expect(changed.statusCode).toBe(200)
    expect(changed.json().data.apiKey).toBe('')
    await turn('manual-only-header', 'manual')
    await turn('gateway-with-headers', 'gateway')
    await turn('gateway-rejected', 'gateway', true)
    expect(seen.map(({ path, method, project, second, bearer, noStandardAuth, model }) => [path, method, project, second, bearer, noStandardAuth, model])).toEqual([
      ['/vendor/v1/manual/models/manual-draw', 'GET', 'initial', false, true, false, ''],
      ['/vendor/v1/manual/models/rejected', 'GET', 'initial', false, false, true, ''],
      ['/vendor/v1/gateway/models/gateway-draw', 'GET', 'current', true, false, true, ''],
      ['/vendor/v1/manual/images/generations', 'POST', 'initial', false, true, false, 'manual-draw'],
      ['/vendor/v1/manual/images/generations', 'POST', 'current', false, false, true, 'manual-draw'],
      ['/vendor/v1/gateway/images/generations', 'POST', 'current', true, false, true, 'gateway-draw'],
      ['/vendor/v1/gateway/images/generations', 'POST', 'current', true, false, true, 'gateway-draw'],
    ])
    const captured = logs.join(''); safe(captured)
    expect(captured.includes('Image model connection check failed')).toBe(true)
    expect(captured.includes('Image generation failed')).toBe(true)
    for (const file of backend === 'file' ? ['models.json', 'secrets/models.json', 'model-gateways.json'] : ['model.db']) {
      safe(fs.readFileSync(path.join(fixture, file), 'utf8'))
    }
  }, 30_000)

  it('queries metadata once using the actual credentials for drafts, saved custom models and gateways, never purchasing an image', async () => {
    const server = await open(backend), baseUrl = await startUpstream()
    const probe = (id: string, payload: Record<string, unknown> = {}) => server.inject({ method: 'POST', url: `${collection}/${id}/test`, payload })
    const draft = await probe('new', ordinary('gpt-image-1', { baseUrl: baseUrl + '/images/generations' })); expect(draft.json().data, draft.body).toMatchObject({ success: true, verification: 'image-metadata' })
    const save = await server.inject({ method: 'POST', url: collection, payload: ordinary('vendor-draw', { modelKind: 'image', apiFormat: 'anthropic', baseUrl }) }); expect(save.statusCode, save.body).toBe(200)
    const test = await probe(save.json().data.id); expect(test.json().data.success, test.body).toBe(true)
    const imported = await importModels([{ modelId: 'gateway-draw', modelKind: 'image' }], undefined, baseUrl); expect(imported.statusCode, imported.body).toBe(200)
    const gatewayId = imported.json().data.models[0].id
    expect((await probe(gatewayId)).json().data.success).toBe(true)
    expect((await probe(gatewayId, { modelKind: 'chat' })).statusCode).toBe(400)
    for (const id of ['unlisted-image', 'no-get-image']) {
      const unverified = await probe('new', ordinary(id, { modelKind: 'image', baseUrl }))
      expect(unverified.json().data).toMatchObject({ success: false, verification: 'unverified', error: expect.stringContaining('查询') })
    }
    expect(calls).toEqual([
      { method: 'GET', path: '/vendor/v1/models/gpt-image-1', bearer: `Bearer ${token}` },
      { method: 'GET', path: '/vendor/v1/models/vendor-draw', key: token },
      { method: 'GET', path: '/vendor/v1/models/gateway-draw', bearer: `Bearer ${token}`, extra: 'images' },
      { method: 'GET', path: '/vendor/v1/models/unlisted-image', bearer: `Bearer ${token}` },
      { method: 'GET', path: '/vendor/v1/models/no-get-image', bearer: `Bearer ${token}` },
    ])
  })
})

it('upgrades pre-category tables twice without replacing records or assigning a default that hides legacy inference', async () => {
  const db = getDb()
  for (const table of ['models', 'model_gateway_models']) {
    await db.execute(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, model_id TEXT)`)
    await db.execute(`INSERT INTO ${table} VALUES ('stable', 'gpt-image-1')`)
  }
  await addModelKind(db); await addModelKind(db); await addImageHost(db); await addImageHost(db)
  await addImageHeaders(db); await addImageHeaders(db)
  expect((await db.execute('SELECT image_headers FROM models WHERE id = ?', ['stable'])).rows[0]?.image_headers).toBeNull()
  for (const table of ['models', 'model_gateway_models']) {
    expect((await db.execute(`SELECT * FROM ${table}`)).rows[0]).toMatchObject({ id: 'stable', model_id: 'gpt-image-1', model_kind: null, image_host_model: null })
    await expect(db.execute(`UPDATE ${table} SET model_kind = 'vision'`)).rejects.toThrow(/CHECK/i)
  }
})
