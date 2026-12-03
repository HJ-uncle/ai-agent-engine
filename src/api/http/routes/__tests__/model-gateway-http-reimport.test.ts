/** Desktop HTTP gateways: actionable network validation and idempotent imports after reopening. */
import fs from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../../../../storage/sqlite/db.js'
import { modelGatewayRoutes } from '../model-gateways.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = '2b'.repeat(32) })
const gatewayLookup = vi.hoisted(() => vi.fn<(host: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string; family: number }>>>())
vi.mock('node:dns/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns/promises')>(), lookup: gatewayLookup,
}))

const root = path.resolve('.e2e-tmp', 'gateway-http-reimport')
const gateway = { key: 'work', name: 'Work', apiFormat: 'openai-responses', baseUrl: 'http://127.0.0.1:7890/v1',
  allowInsecureHttp: true, auth: { type: 'bearer' }, models: [{ modelId: 'preview' }] }
const url = '/api/v1/model-gateways/import'
const body = (input = gateway) => ({ document: { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [input] },
  credentials: { work: { apiKey: 'synthetic-http-gateway' } }, models: { work: ['preview'] } })
const openApp = () => Fastify({ logger: false }).register(modelGatewayRoutes)
let fixture: string
let app: ReturnType<typeof openApp>

beforeEach(() => {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  vi.stubEnv('AETHER_GLOBAL_DIR', fixture)
  vi.stubEnv('AETHER_ASSOCIATED_DB', path.join(fixture, 'gateway.sqlite'))
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('AETHER_ENGINE_HOST', '127.0.0.1')
  vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
})
afterEach(async () => {
  await app?.close()
  await closeDb()
  gatewayLookup.mockReset()
  vi.unstubAllEnvs()
  for (const name of fs.readdirSync(fixture)) {
    const file = path.join(fixture, name)
    if (!fs.lstatSync(file).isFile()) throw new Error(`Unexpected fixture entry: ${name}`)
    fs.unlinkSync(file)
  }
  fs.rmdirSync(fixture)
})
afterAll(() => {
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() && !fs.readdirSync(root).length) fs.rmdirSync(root)
})

describe('HTTP gateway address validation', () => {
  const hostname = 'private-gateway.invalid'
  const candidate = { ...gateway, baseUrl: 'http://' + hostname + '/synthetic-private-path/v1' }

  it.each(['not found', 'empty result'])('explains a DNS failure (%s) without exposing connection details or saving a model', async failure => {
    vi.stubEnv('AETHER_MODEL_STORE', 'file')
    if (failure === 'not found') gatewayLookup.mockRejectedValueOnce(new Error('ENOTFOUND synthetic-resolver-detail ' + hostname))
    else gatewayLookup.mockResolvedValueOnce([])
    app = openApp()
    const result = await app.inject({ method: 'POST', url, payload: body(candidate) })
    expect(result.statusCode, result.json().message).toBe(400)
    expect(result.json()).toMatchObject({ code: 40001, data: { reason: 'INVALID_GATEWAY_CONFIG' } })
    expect(result.json().message).toMatch(/无法解析.*网关.*域名/)
    expect(result.json().message).toMatch(/内网|VPN/)
    expect(result.body).not.toMatch(/private-gateway|synthetic-|ENOTFOUND|存储失败/)
    expect(gatewayLookup).toHaveBeenCalledWith(hostname, { all: true, verbatim: true })
    const list = await app.inject({ method: 'GET', url: '/api/v1/model-gateways/models' })
    expect(list.statusCode).toBe(200)
    expect(list.json().data).toEqual([])
  })

  it('still rejects HTTP when the hostname resolves to both private and public addresses', async () => {
    vi.stubEnv('AETHER_MODEL_STORE', 'file')
    gatewayLookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }, { address: '192.0.2.1', family: 4 }])
    app = openApp()
    const result = await app.inject({ method: 'POST', url, payload: body(candidate) })
    expect(result.statusCode).toBe(400)
    expect(result.json().message).toContain('不能使用公网 HTTP')
  })
})

describe.each(['file', 'sqlite'])('HTTP gateway import (%s)', backend => {
  it('lists the saved model and reimports the same config with the same identity after reopening', async () => {
    vi.stubEnv('AETHER_MODEL_STORE', backend)
    app = openApp()
    const first = await app.inject({ method: 'POST', url, payload: body() })
    expect(first.statusCode, first.json().message).toBe(200)
    const created = first.json().data.gateways[0]
    expect(created.created).toEqual([{ id: expect.any(String), modelId: 'preview' }])
    await app.close()
    await closeDb()
    app = openApp()
    const lookup = await app.inject({ method: 'GET', url: '/api/v1/model-gateways/models' })
    expect(lookup.statusCode).toBe(200)
    expect(lookup.json().data).toEqual([expect.objectContaining({ id: created.created[0].id, baseUrl: gateway.baseUrl })])
    const again = await app.inject({ method: 'POST', url, payload: body() })
    expect(again.statusCode, again.json().message).toBe(200)
    expect(again.json().data.gateways).toEqual([expect.objectContaining({ gatewayId: created.gatewayId,
      revision: created.revision, created: [], existing: created.created })])
    const withoutConsent = body()
    const { allowInsecureHttp: _ignored, ...noConsent } = gateway
    const unconfirmed = await app.inject({ method: 'POST', url, payload: { ...withoutConsent,
      document: { ...withoutConsent.document, gateways: [noConsent] } } })
    expect(unconfirmed.statusCode).toBe(400)
    const different = await app.inject({ method: 'POST', url, payload: body({ ...gateway, baseUrl: 'http://127.0.0.1:9870/v1' }) })
    expect(different.statusCode).toBe(409)
    vi.stubEnv('AETHER_DESKTOP_OWNED', '0')
    const remote = await app.inject({ method: 'POST', url, payload: body() })
    expect(remote.statusCode).toBe(400)
  })
})

// The previous schema had no HTTP policy column. Reuse its identity only when a fresh import matches.
it('upgrades an existing SQLite gateway without granting consent or changing its identity on read', async () => {
  vi.stubEnv('AETHER_MODEL_STORE', 'sqlite')
  const db = getDb()
  await db.execute(`CREATE TABLE model_gateways (id TEXT PRIMARY KEY, tenant_id TEXT, gateway_key TEXT,
    name TEXT, api_format TEXT, base_url TEXT, auth_type TEXT, required_headers TEXT, revision INTEGER,
    credentials TEXT, updated_at INTEGER, UNIQUE(tenant_id, gateway_key))`)
  await db.execute({ sql: 'INSERT INTO model_gateways VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)',
    args: ['saved-gateway', 'default', gateway.key, gateway.name, gateway.apiFormat, gateway.baseUrl, 'bearer', '[]', 3] })
  app = openApp()
  const list = await app.inject({ method: 'GET', url: '/api/v1/model-gateways/models' })
  expect(list.statusCode).toBe(200)
  const storedPolicy = async () => (await db.execute("SELECT allow_insecure_http FROM model_gateways WHERE id = 'saved-gateway'")).rows[0].allow_insecure_http
  expect(await storedPolicy()).toBeNull()
  const conflict = await app.inject({ method: 'POST', url, payload: body({ ...gateway, baseUrl: 'http://127.0.0.1:9870/v1' }) })
  expect(conflict.statusCode).toBe(409)
  expect(await storedPolicy()).toBeNull()
  const imported = await app.inject({ method: 'POST', url, payload: body() })
  expect(imported.statusCode, imported.json().message).toBe(200)
  expect(imported.json().data.gateways[0].gatewayId).toBe('saved-gateway')
  expect(await storedPolicy()).toBe(1)
})
