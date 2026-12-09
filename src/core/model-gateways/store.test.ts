import fs from 'node:fs'
import path from 'node:path'
import type { Client } from '@libsql/client'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../storage/sqlite/db.js'
import { ModelsStore } from '../../storage/sqlite/models.js'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import type { ModelGatewayInput } from './contract.js'
import { FileModelGatewaysStore, ModelGatewayStore, presentGatewayModel, type ModelGatewayImportEntry } from '../../storage/models/model-gateways.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'b7'.repeat(32) })

const root = path.resolve('.e2e-tmp', 'model-gateway-store')
const document: { kind: string; schemaVersion: number; gateways: ModelGatewayInput[] } = {
  kind: 'aether-model-gateways', schemaVersion: 1,
  gateways: [{ key: 'fixture', name: 'Fixture gateway', apiFormat: 'openai-responses', baseUrl: 'https://fixture.invalid/v1', auth: { type: 'bearer' }, models: [{ modelId: 'model-one', displayName: 'Original name' }] }],
}
const entry: ModelGatewayImportEntry = { gateway: document.gateways[0], secrets: { apiKey: 'synthetic-gateway-secret' } }
let fixture: string
let db: Client | undefined

beforeEach(() => {
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  db = undefined
  vi.spyOn(database, 'getDb').mockImplementation(() => {
    db ??= new LocalSqliteProcessClient({ url: pathToFileURL(path.join(fixture, 'gateway.sqlite')).href })
    return db
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  db?.close()
  if (db instanceof LocalSqliteProcessClient) await db.whenClosed()
  // Only files owned by this test are removed; the worker must already be gone.
  for (const name of fs.readdirSync(fixture)) {
    const target = path.join(fixture, name)
    if (!fs.lstatSync(target).isFile()) throw new Error(`Unexpected fixture entry: ${name}`)
    fs.rmSync(target, { force: true, maxRetries: 10, retryDelay: 100 })
  }
  fs.rmdirSync(fixture, { maxRetries: 10, retryDelay: 100 })
})

describe.each(['file', 'sqlite'] as const)('%s model gateway persistence', backend => {
  function store() { return new ModelGatewayStore({ backend, fileRoot: fixture }) }

  it('persists stable model UUIDs, repeats reads, and never exposes secrets', async () => {
    const first = await store().importGateways('default', [entry])
    const repeated = await store().importGateways('default', [entry])
    expect(repeated.gateways[0].created).toEqual([])
    expect(repeated.gateways[0].existing).toEqual([{ id: first.gateways[0].created[0].id, modelId: 'model-one' }])
    expect(repeated.gateways[0].revision).toBe(first.gateways[0].revision)
    expect(await store().getModels('default')).toEqual(repeated.models)
    expect(JSON.stringify(presentGatewayModel(repeated.models[0]))).not.toContain('synthetic-gateway-secret')
    expect(repeated.models[0]).toMatchObject({ provider: 'gateway:fixture', modelId: 'model-one', displayName: 'Original name' })
    if (backend === 'file') {
      expect(fs.readFileSync(path.join(fixture, 'model-gateways.json'), 'utf8')).not.toContain('synthetic-gateway-secret')
      expect(fs.existsSync(path.join(fixture, 'secrets', 'gateways.json'))).toBe(false)
      expect(fs.existsSync(path.join(fixture, 'models.json'))).toBe(false)
    }
  })

  it('commits the entire import batch or preserves every earlier gateway', async () => {
    const second: ModelGatewayImportEntry = { gateway: { ...entry.gateway, key: 'second' } }
    await expect(store().importGateways('default', [entry, second])).rejects.toThrow('新建网关必须提供凭据')
    expect(await store().getModels('default')).toEqual([])
    const imported = await store().importGateways('default', [entry])
    await new ModelGatewayStore({ backend, fileRoot: fixture }).importGateways('default', [{ gateway: { ...entry.gateway, models: [{ modelId: 'model-two' }] } }])
    expect((await store().getModels('default')).filter(model => model.modelId === 'model-two')).toHaveLength(1)
    expect(imported.gateways[0].created).toHaveLength(1)
  })

  it('updates only supplied context windows, preserves other overrides, and reads updates after reopening', async () => {
    const gateway = { ...entry.gateway, models: [
      { modelId: 'model-one', modelKind: 'chat' as const, contextWindow: 128_000 },
      { modelId: 'model-two', modelKind: 'chat' as const, contextWindow: 64_000 },
    ] }
    await store().importGateways('default', [{ ...entry, gateway, modelIds: ['model-one'] }])
    const empty = await store().importGateways('default', [{ gateway, modelIds: [] }])
    expect(empty.models).toHaveLength(1)
    expect(empty.models[0].capabilities).toEqual({ contextWindow: 128_000 })
    expect(empty.gateways[0].created).toEqual([])
    expect(empty.gateways[0].existing).toEqual([])
    const first = await store().importGateways('default', [{ gateway, modelIds: ['model-one'] }])
    expect(first.models).toHaveLength(1)
    expect(first.models[0].capabilities).toEqual({ contextWindow: 128_000 })
    await store().updateCapabilities(first.models[0].id, 'default', { thinking: false })
    const omitted = await store().importGateways('default', [{ gateway: { ...gateway, models: [{ modelId: 'model-one', modelKind: 'chat' }] } }])
    expect(omitted.models[0].capabilities).toEqual({ thinking: false, contextWindow: 128_000 })
    await store().importGateways('default', [{ gateway, modelIds: ['model-two'] }])
    expect(await store().getModels('default')).toHaveLength(2)
    expect((await store().getModels('default')).find(model => model.modelId === 'model-one')?.capabilities).toEqual({ thinking: false, contextWindow: 128_000 })
    const changed = await store().updateCapabilities(first.models[0].id, 'default', { contextWindow: 256_000 })
    expect(changed?.capabilities).toEqual({ thinking: false, contextWindow: 256_000 })
    expect((await store().getModelById(first.models[0].id, 'default'))?.capabilities).toEqual({ thinking: false, contextWindow: 256_000 })
    const cleared = await store().updateCapabilities(first.models[0].id, 'default', { contextWindow: null })
    expect(cleared?.capabilities).toEqual({ thinking: false })
    expect((await new ModelGatewayStore({ backend, fileRoot: fixture }).getModelById(first.models[0].id, 'default'))?.capabilities).toEqual({ thinking: false })
  })

  it('rejects context window updates for non-chat models without changing persisted overrides', async () => {
    const gateway = { ...entry.gateway, models: [{ modelId: 'gpt-image-1', modelKind: 'image' as const }] }
    await store().importGateways('default', [{ ...entry, gateway }])
    const model = (await store().getModels('default'))[0]
    await expect(store().updateCapabilities(model.id, 'default', { contextWindow: 128_000 })).rejects.toMatchObject({ code: 'MODEL_GATEWAY_UNSUPPORTED' })
    expect((await store().getModelById(model.id, 'default'))?.capabilities).toBeNull()
  })

  it('rejects a conflicting key without redirecting the saved connection', async () => {
    await store().importGateways('default', [entry])
    const conflict = { ...entry, gateway: { ...entry.gateway, baseUrl: 'https://other.invalid/v1' }, secrets: { apiKey: 'different-secret' } }
    await expect(store().importGateways('default', [conflict])).rejects.toMatchObject({ code: 'MODEL_GATEWAY_KEY_CONFLICT' })
    expect((await store().getModels('default'))[0].baseUrl).toBe('https://fixture.invalid/v1')
  })
})

describe('legacy isolation', () => {
  it('does not mix imported gateway models into legacy file models', async () => {
    await new FileModelGatewaysStore(fixture).importGateways('default', [entry])
    expect(await new ModelsStore({ backend: 'file', fileRoot: fixture }).getModels('default')).toEqual([])
  })
})
