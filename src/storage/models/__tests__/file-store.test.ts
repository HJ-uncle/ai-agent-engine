import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileModelsStore } from '../file-store.js'
import { ModelsStore } from '../../sqlite/models.js'

const fixtureRoot = path.resolve('.e2e-tmp', 'file-model-store')
let root: string

function model(apiKey = 'synthetic-file-model-key-1234') {
  return {
    tenantId: 'default',
    provider: 'openai-compatible',
    modelId: 'file-model',
    apiKey,
    baseUrl: 'https://example.invalid/v1',
    apiFormat: 'openai' as const,
    displayName: 'File model',
    isEnabled: true,
    version: '1',
    capabilities: { toolCalling: true, contextWindow: 128_000 },
  }
}

beforeEach(() => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  root = fs.mkdtempSync(path.join(fixtureRoot, 'case-'))
})

afterEach(() => {
  const resolved = path.resolve(root)
  if (path.dirname(resolved) !== fixtureRoot || !path.basename(resolved).startsWith('case-')) throw new Error('Unsafe file model fixture cleanup')
  fs.rmSync(resolved, { recursive: true, force: true })
})

describe('FileModelsStore', () => {
  it('stores model metadata separately from encrypted API keys', async () => {
    const store = new FileModelsStore(root)
    const created = await store.createModel(model())
    expect(created.apiKey).toBe('synthetic-file-model-key-1234')
    expect(store.hasDocument()).toBe(true)

    const document = fs.readFileSync(path.join(root, 'models.json'), 'utf8')
    const secrets = fs.readFileSync(path.join(root, 'secrets', 'models.json'), 'utf8')
    expect(document).not.toContain('synthetic-file-model-key-1234')
    expect(document).toContain('secretRef')
    expect(secrets).not.toContain('synthetic-file-model-key-1234')
    expect(await store.getModelById(created.id, 'default')).toMatchObject({ modelId: 'file-model', apiKey: 'synthetic-file-model-key-1234' })
  })

  it('reopens the persisted model credential with the same engine key', async () => {
    const created = await new FileModelsStore(root).createModel(model())
    const restartedStore = new FileModelsStore(root)
    await expect(restartedStore.getModelById(created.id, 'default')).resolves.toMatchObject({
      id: created.id,
      apiKey: 'synthetic-file-model-key-1234',
    })
  })

  it('reports an unreadable saved credential instead of treating it as absent', async () => {
    const created = await new FileModelsStore(root).createModel(model())
    const secretsFile = path.join(root, 'secrets', 'models.json')
    const document = JSON.parse(fs.readFileSync(secretsFile, 'utf8'))
    const saved = document.values[`model/${created.id}/api-key`]
    const [iv, authTag, ciphertext] = saved.split(':')
    const tamperedTag = `${authTag[0] === '0' ? '1' : '0'}${authTag.slice(1)}`
    expect(iv).toMatch(/^[0-9a-f]{24}$/)
    expect(ciphertext).toMatch(/^[0-9a-f]+$/)
    document.values[`model/${created.id}/api-key`] = `${iv}:${tamperedTag}:${ciphertext}`
    fs.writeFileSync(secretsFile, JSON.stringify(document))

    await expect(new FileModelsStore(root).getModels('default')).rejects.toMatchObject({
      code: 'MODEL_CREDENTIAL_UNREADABLE',
      message: expect.stringContaining('配置仍然保留'),
    })
    expect(fs.readFileSync(secretsFile, 'utf8')).toContain(tamperedTag)
  })

  it('does not describe an absent or legacy plaintext credential as a decryption failure', async () => {
    const created = await new FileModelsStore(root).createModel(model())
    const secretsFile = path.join(root, 'secrets', 'models.json')
    const document = JSON.parse(fs.readFileSync(secretsFile, 'utf8'))
    delete document.values[`model/${created.id}/api-key`]
    fs.writeFileSync(secretsFile, JSON.stringify(document))
    await expect(new FileModelsStore(root).getModels('default')).resolves.toMatchObject([{ apiKey: '' }])
  })

  it('supports update, soft delete, and restore without losing the identity', async () => {
    const store = new FileModelsStore(root)
    const created = await store.createModel(model())
    const updated = await store.updateModel(created.id, 'default', {
      apiKey: 'synthetic-file-model-key-5678',
      displayName: 'Updated file model',
      capabilities: { contextWindow: 256_000 },
    })
    expect(updated).toMatchObject({ id: created.id, displayName: 'Updated file model', apiKey: 'synthetic-file-model-key-5678', capabilities: { toolCalling: true, contextWindow: 256_000 } })

    await store.deleteModel(created.id, 'default')
    expect(await store.getModels('default')).toEqual([])
    const restored = await store.createModel({ ...model('synthetic-file-model-key-9999'), displayName: 'Restored' })
    expect(restored.id).toBe(created.id)
    expect(restored.apiKey).toBe('synthetic-file-model-key-9999')
  })

  it('rejects duplicate live model identities', async () => {
    const store = new FileModelsStore(root)
    const created = await store.createModel(model())
    await expect(store.createModel(model('another-synthetic-key-1234'))).rejects.toMatchObject({ code: 'MODEL_ALREADY_EXISTS', existingModelId: created.id })
  })

  it('keeps the facade compatible with file and file-fallback backends', async () => {
    const fileStore = new ModelsStore({ backend: 'file', fileRoot: root })
    const created = await fileStore.createModel(model())
    expect((await fileStore.getModels('default')).map(item => item.id)).toEqual([created.id])

    const fallbackStore = new ModelsStore({ backend: 'file-fallback', fileRoot: root })
    expect((await fallbackStore.getModels('default')).map(item => item.modelId)).toEqual(['file-model'])
    const catalog = new FileModelsStore(root)
    await catalog.importWhitelists([{ id: 1, provider: 'custom', modelId: 'file-model', thinkingMode: true, thinkingConfig: {}, responseThinkingField: 'reasoning_content' }])
    await expect(fallbackStore.getWhitelists()).resolves.toHaveLength(1)
  })

  it('imports SQLite models without replacing unrelated file models', async () => {
    const store = new FileModelsStore(root)
    const unrelated = await store.createModel({ ...model(), modelId: 'unrelated-file-model', apiKey: 'unrelated-file-key-1234' })
    const source = {
      ...model('source-file-key-1234'),
      id: 'sqlite-model-id',
      createdAt: 100,
      updatedAt: 200,
    }

    await expect(store.importModels([source], { dryRun: true })).resolves.toMatchObject({ exported: 1, created: 1, updated: 0, missingApiKeys: 0 })
    expect(fs.existsSync(path.join(root, 'models.json'))).toBe(true)
    expect(await store.getModelById(unrelated.id, 'default')).toMatchObject({ modelId: 'unrelated-file-model' })
    expect(await store.getModelById(source.id, 'default')).toBeNull()

    await expect(store.importModels([source])).resolves.toMatchObject({ exported: 1, created: 1, updated: 0 })
    await expect(store.getModelById(source.id, 'default')).resolves.toMatchObject({
      id: source.id,
      modelId: source.modelId,
      apiKey: source.apiKey,
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
    })
    expect(await store.getModelById(unrelated.id, 'default')).toMatchObject({ id: unrelated.id, apiKey: 'unrelated-file-key-1234' })
  })

  it('preserves an existing file credential when the SQLite key is unavailable', async () => {
    const store = new FileModelsStore(root)
    const existing = await store.createModel(model('existing-file-key-1234'))
    const source = { ...model(''), id: 'migrated-model-id', createdAt: 10, updatedAt: 20 }

    await expect(store.importModels([source])).resolves.toMatchObject({ missingApiKeys: 1, preservedApiKeys: 1, updated: 1 })
    await expect(store.getModelById(source.id, 'default')).resolves.toMatchObject({ id: source.id, apiKey: 'existing-file-key-1234' })
    expect(await store.getModelById(existing.id, 'default')).toBeNull()
  })

  it('writes a valid empty model document for an empty migration', async () => {
    const store = new FileModelsStore(root)
    await expect(store.importModels([])).resolves.toMatchObject({ exported: 0, created: 0, updated: 0, missingApiKeys: 0 })
    expect(JSON.parse(fs.readFileSync(path.join(root, 'models.json'), 'utf8'))).toEqual({ version: 1, models: [] })
  })


  it('persists thinking whitelists in the file model catalog', async () => {
    const store = new FileModelsStore(root)
    const source = {
      id: 7,
      provider: 'custom',
      modelId: 'thinking-model',
      thinkingMode: true,
      thinkingConfig: { enable_thinking: true },
      responseThinkingField: 'reasoning_content',
    }

    await expect(store.importWhitelists([source], { dryRun: true })).resolves.toEqual({ imported: 1, created: 1, updated: 0 })
    expect(fs.existsSync(store.catalogFile)).toBe(false)
    await expect(store.importWhitelists([source])).resolves.toEqual({ imported: 1, created: 1, updated: 0 })
    await expect(store.getWhitelists()).resolves.toEqual([source])
    expect(JSON.parse(fs.readFileSync(store.catalogFile, 'utf8'))).toMatchObject({ version: 1, whitelists: [source] })
  })

})
