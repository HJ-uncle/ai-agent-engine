/** Mixed legacy/gateway catalog, real loopback Work call, and recovery without deleting settings. */
import fs from 'node:fs'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { closeMemoryDb } from '../../../../storage/memory/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { resolveModelConfig } from '../../../../core/llm-adapter/resolve-model.js'
import { encrypt } from '../../../../utils/encryption.js'
import { modelsRoutes } from '../models.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { chatRoutes } from '../chat.js'
import { utilityRoutes } from '../utility.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); process.env.LOG_LEVEL = 'silent'; process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/model-credential-isolation/bootstrap' })
const root = path.resolve('.e2e-tmp', 'model-credential-isolation'), modelName = 'shared-fixture-model'
const keys = { gateway: 'fixture-only-gateway-2471', healthy: 'fixture-only-healthy-6173', recovery: 'fixture-only-recovery-8392' }
const calls: Array<{ path: string; model: string; account: string; stream: boolean }> = []
let fixture: string, origin: string, app: FastifyInstance, upstream: Server

async function open() {
  const server = Fastify({ logger: false, ajv: { customOptions: { allowUnionTypes: true } } }); server.decorateRequest('authContext', null)
  server.addHook('onRequest', async (req, reply) => {
    Object.assign(req, { authContext: { tenantId: req.headers['x-fixture-tenant'] ?? 'default', roles: ['admin'] } })
    reply.raw.setTimeout = () => reply.raw
  })
  await server.register(modelGatewayRoutes); await server.register(modelsRoutes); await server.register(utilityRoutes); await server.register(chatRoutes)
  return server
}

beforeEach(async () => {
  fs.mkdirSync(root, { recursive: true }); fixture = fs.mkdtempSync(path.join(root, 'case-')); calls.length = 0
  upstream = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk.toString()
    const { model, stream } = JSON.parse(raw)
    const account = Object.entries(keys).find(([, key]) => req.headers.authorization === 'Bearer ' + key)?.[0] ?? 'unknown'
    calls.push({ path: req.url ?? '', model, account, stream: stream === true })
    if (req.url === '/gateway/responses' && account === 'gateway' && model === modelName) {
      const output = { id: 'receipt', model, status: 'completed', output_text: 'fixture gateway replied',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', annotations: [], text: 'fixture gateway replied' }] }], usage: { input_tokens: 2, output_tokens: 3 } }
      if (stream) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        'event: response.output_text.delta\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: output.output_text }) + '\n\n' +
        'event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: output }) + '\n\n')
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(output))
    }
    if (req.url === '/legacy/chat/completions' && account === 'recovery' && model === modelName && stream) {
      return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'recovered' } }] }) + '\n\n' +
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
    }
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'unexpected fixture route' } }))
  })
  await new Promise<void>((resolve, reject) => upstream.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = upstream.address(); if (!address || typeof address === 'string') throw new Error('fixture did not listen')
  origin = 'http://127.0.0.1:' + address.port
  for (const [key, value] of Object.entries({ AETHER_GLOBAL_DIR: fixture, AETHER_ASSOCIATED_DB: path.join(fixture, 'model.sqlite'), AETHER_SQLITE_SCHEMA: 'full',
    AETHER_CONFIG_STORE: 'sqlite', DEFAULT_SECURITY_MODE: 'standard', AUTH_ENABLED: 'false', AETHER_DESKTOP_OWNED: '1', AETHER_ENGINE_HOST: '127.0.0.1',
    WORKSPACE_ROOT: fixture, MCP_CONFIG_PATH: path.join(fixture, 'mcp.json'), SKILLS_ROOT: path.join(fixture, 'skills'), MEMORY_DB_PATH: path.join(fixture, 'memory.db'),
    ENABLE_LONG_TERM_MEMORY: 'false', HISTORY_BACKEND: 'jsonl', OSM_MODE: 'off', QA_LOG_ENABLED: 'false', OPENAI_API_KEY: 'isolated-unused-default',
    OPENAI_BASE_URL: origin + '/wrong-default', LLM_PROVIDER: 'openai', LLM_PRIMARY_MODEL: 'wrong-default', LLM_FALLBACK_MODEL: '', LLM_SUMMARIZE_MODEL: '' })) vi.stubEnv(key, value)
  await initDb()
})

afterEach(async () => {
  for (const [id, stream] of activeStreams) { if (stream.disconnectTimeout) clearTimeout(stream.disconnectTimeout); await stream.endOrdered(); activeStreams.delete(id) }
  await app?.close(); await closeDb(); await closeMemoryDb()
  upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done())); vi.unstubAllEnvs()
  if (fs.lstatSync(fixture).isSymbolicLink() || path.dirname(fs.realpathSync(fixture)) !== fs.realpathSync(root) || !path.basename(fixture).startsWith('case-')) throw new Error('Unexpected fixture path')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})
afterAll(() => { if (fs.existsSync(root) && !fs.readdirSync(root).length) fs.rmdirSync(root) })

function saved(modelId: string, apiKey: string, tenantId = 'default') {
  return new ModelsStore().createModel({ tenantId, provider: 'custom', modelId, apiKey, isEnabled: true, apiFormat: 'openai', baseUrl: origin + '/legacy' })
}
async function changeSecret(backend: string, id: string, replacement: string) {
  if (backend === 'sqlite') { await getDb().execute({ sql: 'UPDATE models SET api_key = ? WHERE id = ?', args: [replacement, id] }); return }
  const file = path.join(fixture, 'secrets', 'models.json'), stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (replacement) stored.values['model/' + id + '/api-key'] = replacement
  else delete stored.values['model/' + id + '/api-key']
  fs.writeFileSync(file, JSON.stringify(stored))
}
function importGateway() {
  return app.inject({ method: 'POST', url: '/api/v1/model-gateways/import', payload: {
    document: { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [{ key: 'fixture', name: 'Fixture', baseUrl: origin + '/gateway',
      apiFormat: 'openai-responses', allowInsecureHttp: true, auth: { type: 'bearer' }, models: [{ modelId: modelName }] }] }, credentials: { fixture: { apiKey: keys.gateway } } } })
}
async function listed() {
  const res = await app.inject('/api/v1/models'); expect(res.statusCode, res.body).toBe(200)
  return res.json().data as Array<{ id: string; apiKey: string; credentialStatus?: string }>
}
const [iv, tag, data] = encrypt('unused-fixture-plaintext').split(':')
const damaged = [iv, (tag[0] === '0' ? '1' : '0') + tag.slice(1), data].join(':')

describe.each(['file', 'sqlite'])('mixed model catalog (%s)', backend => {
  it('keeps the imported gateway and healthy row usable across restart; repairs just the legacy row in place', async () => {
    vi.stubEnv('AETHER_MODEL_STORE', backend); app = await open()
    const bad = await saved(modelName, 'unused-fixture-original'), good = await saved('healthy-other', keys.healthy)
    const other = await saved('other-tenant', 'synthetic-other-tenant', 'different-tenant')
    await changeSecret(backend, bad.id, damaged)
    const first = await importGateway(); expect(first.statusCode, first.body).toBe(200)
    const identity = first.json().data.gateways[0].created[0]
    // A fresh catalog must not depend on an in-memory import result or a second click.
    await app.close(); await closeDb(); app = await open()
    const catalog = await listed()
    expect(catalog.map(row => row.id).sort()).toEqual([bad.id, good.id, identity.id].sort())
    expect(catalog.find(row => row.id === bad.id)).toMatchObject({ credentialStatus: 'unavailable', apiKey: '' })
    expect(catalog.find(row => row.id === good.id)).toMatchObject({ apiKey: '...6173' })
    expect(catalog.find(row => row.id === identity.id)).not.toHaveProperty('credentialStatus')
    const raw = JSON.stringify(catalog); for (const secret of [damaged, keys.gateway, keys.healthy, other.id]) expect(raw.includes(secret)).toBe(false)
    const repeated = await importGateway(); expect(repeated.statusCode, repeated.body).toBe(200)
    expect(repeated.json().data.gateways[0]).toMatchObject({ created: [], existing: [identity] })
    expect((await listed()).map(row => row.id).sort()).toEqual(catalog.map(row => row.id).sort())
    const resolved = await resolveModelConfig({ tenantId: 'default', model: good.id, overrides: { apiKey: undefined, provider: undefined, baseUrl: undefined } })
    expect(resolved.apiKey === keys.healthy && resolved.provider === 'custom').toBe(true)
    // The Work entry receives a bad ordinary model with the same upstream name as a healthy gateway.
    const turn = (withGateway: boolean) => app.inject({ method: 'POST', url: '/chat', headers: { 'x-aether-run-lifetime': 'durable' },
      payload: { sessionId: 'fixture-' + (withGateway ? 'gateway' : 'broken'), model: modelName, ...(withGateway ? { modelRef: identity.id } : {}),
        message: 'Fixture hello', thinkingMode: false, ragTopK: 1, workspacePaths: [fixture], memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] } })
    const failed = await turn(false); expect(failed.statusCode, failed.body).toBe(503)
    expect(failed.json().data.reason).toBe('MODEL_CREDENTIAL_UNREADABLE')
    const utility = await app.inject({ method: 'POST', url: '/utility/chat', payload: { model: bad.id, userPrompt: 'Do not forward me to any default' } })
    expect(utility.json().code).not.toBe(200); expect(calls).toEqual([])
    const ok = await turn(true); expect(ok.statusCode, ok.body).toBe(200); expect(ok.body).toContain('fixture gateway replied')
    expect(calls).toEqual([{ path: '/gateway/responses', model: modelName, account: 'gateway', stream: true }])
    const probe = await app.inject({ method: 'POST', url: '/api/v1/models/' + bad.id + '/test', payload: { apiKey: keys.recovery } })
    expect(probe.json().data).toMatchObject({ success: true })
    expect(calls.at(-1)).toEqual({ path: '/legacy/chat/completions', model: modelName, account: 'recovery', stream: true })
    const gatewayProbe = await app.inject({ method: 'POST', url: '/api/v1/models/' + identity.id + '/test', payload: {} })
    expect(gatewayProbe.json().data).toMatchObject({ success: true })
    expect(calls.at(-1)).toEqual({ path: '/gateway/responses', model: modelName, account: 'gateway', stream: true })
    expect((await listed()).find(row => row.id === bad.id)?.credentialStatus).toBe('unavailable')
    const repaired = await app.inject({ method: 'PUT', url: '/api/v1/models/' + bad.id, payload: { apiKey: keys.recovery } })
    expect(repaired.statusCode, repaired.body).toBe(200); expect(repaired.json().data).toMatchObject({ id: bad.id, apiKey: '...8392' })
    const after = await listed(); expect(after.map(row => row.id).sort()).toEqual(catalog.map(row => row.id).sort())
    expect(after.some(row => row.credentialStatus)).toBe(false)
    expect((await resolveModelConfig({ tenantId: 'default', model: bad.id })).apiKey === keys.recovery).toBe(true)
  }, 40_000)

  it('distinguishes a missing key, keyless native Ollama, and storage failure', async () => {
    vi.stubEnv('AETHER_MODEL_STORE', backend); app = await open()
    const lost = await saved('missing-ref', 'synthetic-before-loss'); await changeSecret(backend, lost.id, '')
    const local = await new ModelsStore().createModel({ tenantId: 'default', modelId: 'local-ollama', provider: 'ollama', apiKey: '', baseUrl: origin, isEnabled: true })
    const catalog = await listed(); expect(catalog.find(row => row.id === lost.id)?.credentialStatus).toBe('unavailable')
    expect(catalog.find(row => row.id === local.id)).not.toHaveProperty('credentialStatus')
    await expect(resolveModelConfig({ tenantId: 'default', model: lost.id })).rejects.toMatchObject({ code: 'MODEL_CREDENTIAL_MISSING' })
    if (backend === 'file') fs.writeFileSync(path.join(fixture, 'models.json'), 'broken-fixture-document')
    else await getDb().execute('ALTER TABLE models RENAME TO unavailable_fixture_models')
    const failed = await app.inject('/api/v1/models'); expect(failed.statusCode).toBe(500); expect(failed.json().data).toBeNull()
  })
})
