/** Desktop HTTP gateways: actionable network validation and idempotent imports after reopening. */
import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'
import { parseModelGatewayDocument, ModelGatewayError } from '../../../../core/model-gateways/contract.js'
import { decrypt } from '../../../../utils/encryption.js'
import { configureInstanceToken } from '../../../../auth/instance-token.js'
import { configureDesktopOwnership } from '../../desktop-ownership.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../../../storage/models/model-gateways.js'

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
const openApp = async (initialize = true) => {
  if (initialize && process.env.AETHER_MODEL_STORE === 'sqlite') {
    vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
    await initDb()
  }
  const server = Fastify({ logger: false })
  await server.register(modelGatewayRoutes)
  await server.register(modelsRoutes)
  return server
}
let fixture: string
let app: FastifyInstance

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
    app = await openApp()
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
    app = await openApp()
    const result = await app.inject({ method: 'POST', url, payload: body(candidate) })
    expect(result.statusCode).toBe(400)
    expect(result.json().message).toContain('不能使用公网 HTTP')
  })
})

describe.each(['file', 'sqlite'])('HTTP gateway import (%s)', backend => {
  it('lists the saved model and reimports the same config with the same identity after reopening', async () => {
    vi.stubEnv('AETHER_MODEL_STORE', backend)
    app = await openApp()
    const first = await app.inject({ method: 'POST', url, payload: body() })
    expect(first.statusCode, first.json().message).toBe(200)
    const created = first.json().data.gateways[0]
    expect(created.created).toEqual([{ id: expect.any(String), modelId: 'preview' }])
    await app.close()
    await closeDb()
    app = await openApp()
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

describe.each(['file', 'sqlite'])('Codex gateway credential storage (%s)', backend => {
  const apiKey = '  synthetic Codex API Key  '
  const headerValue = 'synthetic private header'
  const instanceToken = 'synthetic desktop instance token'
  const codexGateway = { key: 'codex-work', name: gateway.name, apiFormat: gateway.apiFormat, baseUrl: 'https://gateway.invalid/v1',
    auth: { type: 'bearer', requiredHeaders: ['x-test-scope'] }, models: gateway.models }
  const payload = { document: { ...body().document, gateways: [codexGateway] },
    credentials: { 'codex-work': { apiKey, extraHeaders: { 'x-test-scope': headerValue } } } }
  const ownedCodexHeaders = { 'x-aether-import-source': 'codex-toml', 'x-aether-instance-token': instanceToken }

  beforeEach(async () => {
    vi.stubEnv('AETHER_MODEL_STORE', backend)
    configureInstanceToken(instanceToken)
    configureDesktopOwnership(true, '127.0.0.1', false)
    app = await openApp()
  })
  afterEach(() => {
    configureInstanceToken('')
    configureDesktopOwnership(false, undefined, false)
  })

  async function storedCredential(): Promise<string> {
    if (backend === 'file') {
      const doc = JSON.parse(fs.readFileSync(path.join(fixture, 'model-gateways.json'), 'utf8'))
      return doc.secrets.values[doc.gateways[0].secretRef]
    }
    const result = await getDb().execute('SELECT credentials FROM model_gateways')
    return result.rows[0].credentials as string
  }

  it('stores the exact Key in plaintext but not the headers, and reads it again after reopening', async () => {
    const imported = await app.inject({ method: 'POST', url, headers: ownedCodexHeaders, payload })
    expect(imported.statusCode, imported.json().message).toBe(200)
    expect(imported.body.includes(apiKey.trim()) || imported.body.includes(headerValue)).toBe(false)
    const original = await storedCredential()
    const saved = JSON.parse(original)
    expect(saved.apiKey === apiKey).toBe(true)
    expect(original.includes(headerValue)).toBe(false)
    expect(JSON.parse(decrypt(saved.encryptedHeaders))).toEqual({ 'x-test-scope': headerValue })

    await app.close()
    await closeDb()
    app = await openApp()
    const list = await app.inject({ method: 'GET', url: '/api/v1/model-gateways/models' })
    expect(list.statusCode).toBe(200)
    expect(list.body.includes(apiKey.trim()) || list.body.includes(headerValue)).toBe(false)
    const id = imported.json().data.gateways[0].created[0].id
    expect(list.json().data[0]).toMatchObject({ id, modelId: 'preview' })
    const store = new ModelGatewayStore()
    const model = await store.getModelById(id, 'default')
    if (!model) throw new Error('Saved gateway model is missing')
    const resolved = await resolveModelGatewayCredential(store.store, model)
    expect(resolved.apiKey === apiKey).toBe(true)
    expect(resolved.extraHeaders).toEqual({ 'x-test-scope': headerValue })

    const repeated = await app.inject({ method: 'POST', url, headers: ownedCodexHeaders, payload })
    expect(repeated.statusCode, repeated.json().message).toBe(200)
    expect(repeated.json().data.gateways[0]).toMatchObject({ created: [], existing: [{ id, modelId: 'preview' }],
      revision: imported.json().data.gateways[0].revision })
    expect((await storedCredential()) === original).toBe(true)
  })

  it.each(['standalone engine', 'native gateway import', 'missing instance token'])('keeps the whole credential encrypted for %s', async source => {
    if (source === 'standalone engine') configureDesktopOwnership(false, '127.0.0.1', false)
    const headers = source === 'native gateway import' ? { 'x-aether-instance-token': instanceToken }
      : source === 'missing instance token' ? { 'x-aether-import-source': 'codex-toml' } : ownedCodexHeaders
    const imported = await app.inject({ method: 'POST', url, headers, payload })
    expect(imported.statusCode, imported.json().message).toBe(200)
    const stored = await storedCredential()
    expect(stored.includes(apiKey.trim()) || stored.includes(headerValue)).toBe(false)
    expect(JSON.parse(decrypt(stored)).apiKey === apiKey.trim()).toBe(true)
  })
})

describe.each(['file', 'sqlite'])('gateway credential recovery (%s)', backend => {
  beforeEach(async () => { vi.stubEnv('AETHER_MODEL_STORE', backend); app = await openApp() })

  it('directly replaces an unreadable secret on reimport when complete new credentials are provided, without touching other gateways', async () => {
    const other = { ...gateway, key: 'other', name: 'Other' }
    const first = await app.inject({ method: 'POST', url, payload: { ...body(), document: { ...body().document, gateways: [gateway, other] }, credentials: { work: { apiKey: 'synthetic-work' }, other: { apiKey: 'synthetic-other' } }, models: { work: ['preview'], other: ['preview'] } } })
    expect(first.statusCode, first.body).toBe(200)
    const created = first.json().data.gateways
    const otherId = created.find((item: { gatewayKey: string }) => item.gatewayKey === 'other').created[0].id
    const damaged = 'not-valid-ciphertext'
    await damageSecret('work', damaged)

    const withoutSecrets = await app.inject({ method: 'POST', url, payload: { ...body(), credentials: {} } })
    expect(withoutSecrets.statusCode).toBe(503)
    expect(await encryptedSecret('work')).toBe(damaged)

    const restored = await app.inject({ method: 'POST', url, payload: { ...body(), credentials: { work: { apiKey: 'synthetic-new-key' } } } })
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json().data.gateways[0]).toMatchObject({ gatewayKey: 'work', gatewayId: created[0].gatewayId, created: [], existing: created[0].created, revision: created[0].revision + 1 })
    expect(await readSecret('work')).toEqual({ apiKey: 'synthetic-new-key', extraHeaders: {} })
    expect(await readSecret('other')).toEqual({ apiKey: 'synthetic-other', extraHeaders: {} })
    expect(restored.json().data.models).toEqual(expect.arrayContaining([expect.objectContaining({ id: otherId, modelId: 'preview' })]))

    const normal = await app.inject({ method: 'POST', url, payload: { ...body(), credentials: {} } })
    expect(normal.statusCode, normal.body).toBe(200)
    expect(normal.json().data.gateways[0]).toMatchObject({ revision: created[0].revision + 1 })
    expect(await readSecret('work')).toEqual({ apiKey: 'synthetic-new-key', extraHeaders: {} })

    async function damageSecret(key: string, value: string) {
      if (backend === 'file') {
        const file = path.join(fixture, 'model-gateways.json')
        const document = JSON.parse(fs.readFileSync(file, 'utf8'))
        const target = document.gateways.find((item: { key: string }) => item.key === key)
        document.secrets.values[target.secretRef] = value
        fs.writeFileSync(file, JSON.stringify(document))
      } else {
        await getDb().execute({ sql: 'UPDATE model_gateways SET credentials = ? WHERE gateway_key = ?', args: [value, key] })
      }
    }
    async function encryptedSecret(key: string) {
      if (backend === 'file') {
        const document = JSON.parse(fs.readFileSync(path.join(fixture, 'model-gateways.json'), 'utf8'))
        const target = document.gateways.find((item: { key: string }) => item.key === key)
        return document.secrets.values[target.secretRef]
      }
      const result = await getDb().execute({ sql: 'SELECT credentials FROM model_gateways WHERE gateway_key = ?', args: [key] })
      return result.rows[0].credentials as string
    }
    async function readSecret(key: string) {
      return JSON.parse(decrypt(await encryptedSecret(key)))
    }
  })
})

describe.each(['file', 'sqlite'])('gateway context window HTTP (%s)', backend => {
  beforeEach(async () => { vi.stubEnv('AETHER_MODEL_STORE', backend); app = await openApp() })

  it('imports token-safe numbers and updates or clears only contextWindow after reopening', async () => {
    const configured = { ...gateway, models: [{ modelId: 'preview', modelKind: 'chat', contextWindow: 128_000 }, { modelId: 'other', modelKind: 'chat', contextWindow: 64_000 }] }
    const imported = await app.inject({ method: 'POST', url, payload: body(configured) })
    expect(imported.statusCode, imported.body).toBe(200)
    const id = imported.json().data.gateways[0].created[0].id
    const list = async () => (await app.inject('/api/v1/models')).json().data
    expect((await list()).find((model: { id: string }) => model.id === id)).toMatchObject({ capabilityOverrides: { contextWindow: 128_000 }, resolvedCapabilities: { contextWindow: 128_000 } })
    const edited = await app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload: { capabilityOverrides: { contextWindow: 256_000 } } })
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json().data.capabilityOverrides).toEqual({ contextWindow: 256_000 })
    const legacy = await app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload: { capabilities: { contextWindow: 200_000 } } })
    expect(legacy.statusCode, legacy.body).toBe(200)
    expect(legacy.json().data.capabilityOverrides).toEqual({ contextWindow: 200_000 })
    await app.close(); await closeDb(); app = await openApp()
    const cleared = await app.inject({ method: 'PUT', url: `/api/v1/models/${id}`, payload: { capabilityOverrides: { contextWindow: null } } })
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().data.capabilityOverrides).toEqual({})
    expect(cleared.json().data.resolvedCapabilities.contextWindow).not.toBe(200_000)
    expect((await list()).find((model: { id: string }) => model.id === id).capabilityOverrides).toEqual({})
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '128000', null, true])('rejects invalid imported contextWindow %j', async contextWindow => {
    const configured = { ...gateway, models: [{ modelId: 'preview', modelKind: 'chat', contextWindow }] }
    expect(() => parseModelGatewayDocument(body(configured).document)).toThrow(ModelGatewayError)
    const response = await app.inject({ method: 'POST', url, payload: body(configured) })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: 40001, data: { reason: 'INVALID_GATEWAY_CONFIG' } })
    expect(response.json().message).toContain('contextWindow')
  })

  it('rejects non-chat models and non-whitelisted gateway updates without changing the model', async () => {
    const configured = { ...gateway, models: [{ modelId: 'preview', modelKind: 'chat', contextWindow: 128_000 }, { modelId: 'gpt-image-1', modelKind: 'image' }] }
    const imported = await app.inject({ method: 'POST', url, payload: { ...body(configured), models: { work: ['preview', 'gpt-image-1'] } } })
    expect(imported.statusCode, imported.body).toBe(200)
    const created = imported.json().data.gateways[0].created
    const chatId = created.find((model: { modelId: string }) => model.modelId === 'preview').id
    const imageId = created.find((model: { modelId: string }) => model.modelId === 'gpt-image-1').id
    const invalid = await app.inject({ method: 'PUT', url: `/api/v1/models/${chatId}`, payload: { capabilityOverrides: { contextWindow: '128000' } } })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().data.reason).toBe('INVALID_CAPABILITY_OVERRIDES')
    const nonChat = await app.inject({ method: 'PUT', url: `/api/v1/models/${imageId}`, payload: { capabilityOverrides: { contextWindow: 128_000 } } })
    expect(nonChat.statusCode).toBe(400)
    expect(nonChat.json().data.reason).toBe('MODEL_GATEWAY_UNSUPPORTED')
    for (const payload of [
      { baseUrl: 'https://other.invalid/v1' },
      { apiKey: 'synthetic-new-key-1234' },
      { modelKind: 'chat' },
      { capabilityOverrides: { parallelTools: true } },
      { capabilityOverrides: { contextWindow: 64_000 }, baseUrl: gateway.baseUrl },
      {},
    ]) {
      const rejected = await app.inject({ method: 'PUT', url: `/api/v1/models/${chatId}`, payload })
      expect(rejected.statusCode, rejected.body).toBe(400)
      expect(rejected.json().data.reason).toBe('MODEL_GATEWAY_UNSUPPORTED')
    }
    const models = (await app.inject('/api/v1/models')).json().data
    expect(models.find((model: { id: string }) => model.id === chatId).capabilityOverrides).toEqual({ contextWindow: 128_000 })
    expect(models.find((model: { id: string }) => model.id === imageId).capabilityOverrides).toBeNull()
  })

  it('imports and updates chat gateway maxOutputTokens, core toggles, defaults and extraParams cleanly', async () => {
    const configured = {
      ...gateway,
      models: [{
        modelId: 'preview',
        modelKind: 'chat',
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        capabilities: { vision: true, thinking: true, toolCalling: true, streamUsage: false },
        defaultTemperature: 0.3,
        defaultReasoningEffort: 'low',
        extraParams: { top_p: 0.9, seed: 42 },
      }],
    }
    const imported = await app.inject({ method: 'POST', url, payload: body(configured) })
    expect(imported.statusCode, imported.body).toBe(200)
    const id = imported.json().data.gateways[0].created[0].id
    const list = async () => (await app.inject('/api/v1/models')).json().data
    expect((await list()).find((model: { id: string }) => model.id === id).capabilityOverrides).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      vision: true,
      thinking: true,
      toolCalling: true,
      streamUsage: false,
      defaultTemperature: 0.3,
      defaultReasoningEffort: 'low',
      extraParams: { top_p: 0.9, seed: 42 },
    })

    // Replacing extraParams must drop removed keys (no stale RFC 7396 recursive merge residue).
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${id}`,
      payload: {
        capabilityOverrides: {
          maxOutputTokens: 32_000,
          thinking: false,
          defaultTemperature: 0.7,
          defaultReasoningEffort: 'high',
          extraParams: { presence_penalty: 0.2 },
        },
      },
    })
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.capabilityOverrides).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      vision: true,
      thinking: false,
      toolCalling: true,
      streamUsage: false,
      defaultTemperature: 0.7,
      defaultReasoningEffort: 'high',
      extraParams: { presence_penalty: 0.2 },
    })

    const cleared = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${id}`,
      payload: {
        capabilityOverrides: {
          maxOutputTokens: null,
          defaultTemperature: null,
          defaultReasoningEffort: null,
          extraParams: null,
        },
      },
    })
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().data.capabilityOverrides).toEqual({
      contextWindow: 200_000,
      vision: true,
      thinking: false,
      toolCalling: true,
      streamUsage: false,
    })
  })

  it('imports and updates gateway image/video/audio mediaConfig, imageHostModel, and displayName', async () => {
    const configured = {
      ...gateway,
      models: [
        { modelId: 'host-chat', modelKind: 'chat' },
        { modelId: 'gpt-image-flare', modelKind: 'image', imageHostModel: 'host-chat', mediaConfig: { aspectRatio: '1:1', size: '1024x1024', quality: 'low' } },
        { modelId: 'veo-video', modelKind: 'video', mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '4s' } },
        { modelId: 'tts-voice', modelKind: 'audio', mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-1' } },
      ],
    }
    const imported = await app.inject({
      method: 'POST',
      url,
      payload: { ...body(configured), models: { work: ['host-chat', 'gpt-image-flare', 'veo-video', 'tts-voice'] } },
    })
    expect(imported.statusCode, imported.body).toBe(200)
    const created = imported.json().data.gateways[0].created as Array<{ id: string; modelId: string }>
    const imageId = created.find(m => m.modelId === 'gpt-image-flare')!.id
    const chatId = created.find(m => m.modelId === 'host-chat')!.id
    const videoId = created.find(m => m.modelId === 'veo-video')!.id
    const audioId = created.find(m => m.modelId === 'tts-voice')!.id

    const updatedImage = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${imageId}`,
      payload: {
        displayName: 'Flare Custom',
        imageHostModel: null,
        mediaConfig: { aspectRatio: '16:9', size: '1792x1024', quality: 'high', seed: 42 },
      },
    })
    expect(updatedImage.statusCode, updatedImage.body).toBe(200)
    expect(updatedImage.json().data).toMatchObject({
      displayName: 'Flare Custom',
      imageHostModel: null,
      mediaConfig: { aspectRatio: '16:9', size: '1792x1024', quality: 'high', seed: 42 },
    })

    const updatedVideo = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${videoId}`,
      payload: { mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '8s', resolution: '1080p' } },
    })
    expect(updatedVideo.statusCode, updatedVideo.body).toBe(200)
    expect(updatedVideo.json().data.mediaConfig).toMatchObject({ duration: '8s', resolution: '1080p' })

    const updatedAudio = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${audioId}`,
      payload: { mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-2', speed: 1.1 } },
    })
    expect(updatedAudio.statusCode, updatedAudio.body).toBe(200)
    expect(updatedAudio.json().data.mediaConfig).toMatchObject({ voiceId: 'voice-2', speed: 1.1 })

    const updatedChatName = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${chatId}`,
      payload: { displayName: 'Host Chat Renamed' },
    })
    expect(updatedChatName.statusCode, updatedChatName.body).toBe(200)
    expect(updatedChatName.json().data.displayName).toBe('Host Chat Renamed')

    // Reject mediaConfig on chat model and imageHostModel on video model.
    const rejectedChatMedia = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${chatId}`,
      payload: { mediaConfig: { aspectRatio: '1:1' } },
    })
    expect(rejectedChatMedia.statusCode).toBe(400)
    expect(rejectedChatMedia.json().data.reason).toBe('MODEL_GATEWAY_UNSUPPORTED')

    const rejectedVideoHost = await app.inject({
      method: 'PUT',
      url: `/api/v1/models/${videoId}`,
      payload: { imageHostModel: 'host-chat' },
    })
    expect(rejectedVideoHost.statusCode).toBe(400)
    expect(rejectedVideoHost.json().data.reason).toBe('MODEL_GATEWAY_UNSUPPORTED')

    // Reopen and confirm persisted mediaConfig is served by GET /api/v1/models.
    await app.close(); await closeDb(); app = await openApp()
    const list = (await app.inject('/api/v1/models')).json().data as Array<{ id: string; displayName?: string; imageHostModel?: string | null; mediaConfig?: unknown }>
    expect(list.find(m => m.id === imageId)).toMatchObject({
      displayName: 'Flare Custom',
      imageHostModel: null,
      mediaConfig: { aspectRatio: '16:9', size: '1792x1024', quality: 'high', seed: 42 },
    })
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
  app = await openApp(false)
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
