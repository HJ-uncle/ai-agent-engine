import { bindCatalogScope } from './capability-discovery.js'
import fs from 'node:fs'
import path from 'node:path'
import { v4 as uuidv4 } from 'uuid'
import { getUserAetherDir } from '../../core/aether-config.js'
import { capabilityPatchFromInput, mergeCapabilityOverrides } from '../../core/model-capabilities/overrides.js'
import { normalizeApiFormat, type ApiFormat } from '../../core/llm-adapter/protocol.js'
import { encrypt } from '../../utils/encryption.js'
import { encryptImageHeaders, keyForModelUse, modelCatalogEntry, storedImageHeaders, storedModelKey, updateEncryptedImageHeaders, type ModelCatalogEntry, type ModelLookup, type ModelMetadata } from './credential-view.js'
import { checkedImageHostModel, checkedModelKind, modelKindOf } from '../../core/model-kind.js'
import { checkedMediaConfig } from '../../core/media-models.js'
import { ModelIdentityConflictError, type CreateModel, type ModelConfig, type ModelForUse, type ModelUpdate, type ModelWhitelist } from '../sqlite/models.js'

const FILE_VERSION = 1
const MODELS_FILE = 'models.json'
const SECRETS_FILE = path.join('secrets', 'models.json')
const CATALOG_FILE = 'model-catalog.json'

type StoredModel = Omit<ModelConfig, 'apiKey'> & {
  secretRef?: string
  deletedAt?: number | null
}

interface ModelsDocument {
  version: number
  models: StoredModel[]
}

interface SecretsDocument {
  version: number
  values: Record<string, string>
}

export interface ModelFileImportSummary {
  /** Number of active source models processed. */
  exported: number
  /** Number of source identities that already existed in the file store. */
  updated: number
  /** Number of source identities that were added to the file store. */
  created: number
  /** Number of source models whose SQLite API key could not be recovered. */
  missingApiKeys: number
  /** Number of missing source keys retained from an existing file-store secret. */
  preservedApiKeys: number
}

export interface ModelFileImportOptions {
  /** Preview the merge without writing any file-backed model configuration. */
  dryRun?: boolean
}

export interface ModelWhitelistImportSummary {
  imported: number
  updated: number
  created: number
}

interface ModelCatalogDocument {
  version: number
  whitelists: ModelWhitelist[]
}

let mutationQueue: Promise<void> = Promise.resolve()

function now(): number {
  return Math.floor(Date.now() / 1000)
}

export function runSerialized<T>(operation: () => T | Promise<T>): Promise<T> {
  let release!: () => void
  const predecessor = mutationQueue
  mutationQueue = new Promise<void>(resolve => { release = resolve })
  return predecessor.catch(() => undefined).then(operation).finally(release)
}

export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temporary, file)
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* best effort cleanup */ }
  }
}

function defaultModelsDocument(): ModelsDocument {
  return { version: FILE_VERSION, models: [] }
}

function defaultSecretsDocument(): SecretsDocument {
  return { version: FILE_VERSION, values: {} }
}

function defaultCatalogDocument(): ModelCatalogDocument {
  return { version: FILE_VERSION, whitelists: [] }
}

function readModelsDocument(file: string): { exists: boolean; document: ModelsDocument } {
  if (!fs.existsSync(file)) return { exists: false, document: defaultModelsDocument() }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new Error('模型配置文件无法解析，请检查 ~/.aether/models.json。')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { models?: unknown }).models)) {
    throw new Error('模型配置文件格式无效，请检查 ~/.aether/models.json。')
  }
  const source = parsed as Partial<ModelsDocument>
  return {
    exists: true,
    document: {
      version: typeof source.version === 'number' ? source.version : FILE_VERSION,
      models: source.models as StoredModel[],
    },
  }
}

function readCatalogDocument(file: string): ModelCatalogDocument {
  if (!fs.existsSync(file)) return defaultCatalogDocument()
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new Error('模型目录文件无法解析，请检查 ~/.aether/model-catalog.json。')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { whitelists?: unknown }).whitelists)) {
    throw new Error('模型目录文件格式无效，请检查 ~/.aether/model-catalog.json。')
  }
  const source = parsed as Partial<ModelCatalogDocument>
  return {
    version: typeof source.version === 'number' ? source.version : FILE_VERSION,
    whitelists: source.whitelists as ModelWhitelist[],
  }
}

function readSecretsDocument(file: string): SecretsDocument {
  if (!fs.existsSync(file)) return defaultSecretsDocument()
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new Error('模型凭据文件无法解析，请检查 ~/.aether/secrets/models.json。')
  }
  if (!parsed || typeof parsed !== 'object' || !parsed || typeof (parsed as { values?: unknown }).values !== 'object') {
    throw new Error('模型凭据文件格式无效，请检查 ~/.aether/secrets/models.json。')
  }
  const source = parsed as Partial<SecretsDocument>
  return {
    version: typeof source.version === 'number' ? source.version : FILE_VERSION,
    values: { ...((source.values ?? {}) as Record<string, string>) },
  }
}

function modelMetadata(stored: StoredModel): ModelMetadata {
  let mediaConfig = stored.mediaConfig ?? null
  if (mediaConfig) {
    try { mediaConfig = checkedMediaConfig(stored, mediaConfig) ?? null }
    catch { mediaConfig = null }
  }
  return {
    id: stored.id,
    tenantId: stored.tenantId,
    provider: stored.provider,
    modelId: stored.modelId,
    modelKind: checkedModelKind(stored.modelKind),
    imageHostModel: checkedImageHostModel(stored, stored.imageHostModel),
    ...(mediaConfig ? { mediaConfig } : {}),
    baseUrl: stored.baseUrl,
    apiFormat: stored.apiFormat ? normalizeApiFormat(stored.apiFormat) : undefined,
    displayName: stored.displayName,
    isEnabled: stored.isEnabled,
    version: stored.version,
    capabilities: stored.capabilities ?? null,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  }
}

function referencedKey(stored: StoredModel, secrets: SecretsDocument): string | undefined {
  return stored.secretRef ? secrets.values[stored.secretRef] : undefined
}

function imageHeaderRef(id: string): string { return `model/${id}/image-headers` }

function materializeModel(stored: StoredModel, secrets: SecretsDocument, forUse = false, includeHeaders = forUse, replacementKey?: string): ModelForUse {
  const model = modelMetadata(stored)
  const encrypted = referencedKey(stored, secrets)
  const extraHeaders = includeHeaders ? storedImageHeaders(model, secrets.values[imageHeaderRef(stored.id)]) : undefined
  const apiKey = replacementKey ?? (forUse ? keyForModelUse(model, encrypted, extraHeaders) : storedModelKey(encrypted))
  return bindCatalogScope({ ...model, apiKey, ...(extraHeaders ? { extraHeaders } : {}) }, encrypted, secrets.values[imageHeaderRef(stored.id)])
}

function storedModel(data: Omit<ModelConfig, 'id' | 'createdAt' | 'updatedAt'>, id: string, timestamp: number, secretRef: string): StoredModel {
  const mediaConfig = checkedMediaConfig(data, data.mediaConfig)
  return {
    id,
    tenantId: data.tenantId,
    provider: data.provider,
    modelId: data.modelId,
    modelKind: checkedModelKind(data.modelKind),
    imageHostModel: checkedImageHostModel(data, data.imageHostModel),
    ...(mediaConfig ? { mediaConfig } : {}),
    baseUrl: data.baseUrl,
    apiFormat: normalizeApiFormat(data.apiFormat),
    displayName: data.displayName,
    isEnabled: data.isEnabled,
    version: data.version,
    capabilities: data.capabilities ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
    secretRef,
  }
}

function importedStoredModel(data: ModelConfig, secretRef: string): StoredModel {
  const mediaConfig = checkedMediaConfig(data, data.mediaConfig)
  return {
    id: data.id,
    tenantId: data.tenantId,
    provider: data.provider,
    modelId: data.modelId,
    modelKind: checkedModelKind(data.modelKind),
    imageHostModel: checkedImageHostModel(data, data.imageHostModel),
    ...(mediaConfig ? { mediaConfig } : {}),
    baseUrl: data.baseUrl,
    apiFormat: normalizeApiFormat(data.apiFormat),
    displayName: data.displayName,
    isEnabled: data.isEnabled,
    version: data.version,
    capabilities: data.capabilities ?? null,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    secretRef,
  }
}

function modelMatches(stored: StoredModel, id: string, tenantId: string): boolean {
  return stored.id === id && stored.tenantId === tenantId && !stored.deletedAt
}

/**
 * File-backed model configuration for single-user/local deployments.
 *
 * `models.json` contains only model metadata and `secretRef`; `model-catalog.json`
 * contains optional thinking whitelists; encrypted API
 * keys live in `secrets/models.json`. Writes use temp-file + rename and are
 * serialized within the process so two HTTP requests cannot lose updates.
 */
export class FileModelsStore {
  readonly modelsFile: string
  readonly secretsFile: string
  readonly catalogFile: string

  constructor(root = getUserAetherDir()) {
    this.modelsFile = path.join(root, MODELS_FILE)
    this.secretsFile = path.join(root, SECRETS_FILE)
    this.catalogFile = path.join(root, CATALOG_FILE)
  }

  hasDocument(): boolean {
    return fs.existsSync(this.modelsFile)
  }

  async getWhitelists(): Promise<ModelWhitelist[]> {
    return readCatalogDocument(this.catalogFile).whitelists
  }

  private activeModels(tenantId: string, lookup?: ModelLookup): StoredModel[] {
    const { document } = readModelsDocument(this.modelsFile)
    const rows = document.models.filter(m => m.tenantId === tenantId && !m.deletedAt && (!lookup ||
      ((m.id === lookup.reference || m.modelId === lookup.reference) && (!lookup.enabledOnly || m.isEnabled))))
    rows.sort((a, b) => Number(b.id === lookup?.reference) - Number(a.id === lookup?.reference)
      || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    return lookup ? rows.slice(0, 1) : rows
  }

  async getModels(tenantId: string, lookup?: ModelLookup): Promise<ModelForUse[]> {
    const rows = this.activeModels(tenantId, lookup)
    if (!rows.length) return []
    const secrets = readSecretsDocument(this.secretsFile)
    return rows.map(model => materializeModel(model, secrets, Boolean(lookup)))
  }

  async getModelCatalog(tenantId: string, lookup?: ModelLookup): Promise<ModelCatalogEntry[]> {
    const rows = this.activeModels(tenantId, lookup)
    if (!rows.length) return []
    const secrets = readSecretsDocument(this.secretsFile)
    return rows.map(model => modelCatalogEntry(modelMetadata(model), referencedKey(model, secrets), secrets.values[imageHeaderRef(model.id)]))
  }

  async getModelById(id: string, tenantId: string, replacementKey?: string): Promise<ModelForUse | null> {
    const { document } = readModelsDocument(this.modelsFile)
    const stored = document.models.find(model => modelMatches(model, id, tenantId))
    if (!stored) return null
    return materializeModel(stored, readSecretsDocument(this.secretsFile), false, true, replacementKey)
  }

  async createModel(data: CreateModel): Promise<ModelForUse> {
    return runSerialized(async () => {
      const { document } = readModelsDocument(this.modelsFile)
      const secrets = readSecretsDocument(this.secretsFile)
      const existingIndex = document.models.findIndex(model => model.tenantId === data.tenantId && model.provider === data.provider && model.modelId === data.modelId)
      const existing = existingIndex >= 0 ? document.models[existingIndex] : undefined
      if (existing && !existing.deletedAt) throw new ModelIdentityConflictError(existing.id)

      const id = existing?.id ?? uuidv4()
      const secretRef = existing?.secretRef ?? `model/${id}/api-key`
      const timestamp = now()
      const next = storedModel(data, id, existing?.createdAt ?? timestamp, secretRef)
      const headerRef = imageHeaderRef(id)
      const encryptedHeaders = encryptImageHeaders(next.baseUrl, data.extraHeaders ?? {})
      if (data.apiKey) secrets.values[secretRef] = encrypt(data.apiKey)
      else delete secrets.values[secretRef]
      if (encryptedHeaders) secrets.values[headerRef] = encryptedHeaders
      else delete secrets.values[headerRef]
      if (data.apiKey || encryptedHeaders || existing) writeJsonAtomic(this.secretsFile, secrets)
      if (existingIndex >= 0) document.models[existingIndex] = next
      else document.models.push(next)
      writeJsonAtomic(this.modelsFile, document)
      return materializeModel(next, secrets, false, true)
    })
  }

  async updateModel(id: string, tenantId: string, data: ModelUpdate): Promise<ModelForUse | null> {
    return runSerialized(async () => {
      const { document } = readModelsDocument(this.modelsFile)
      const index = document.models.findIndex(model => modelMatches(model, id, tenantId))
      if (index < 0) return null
      const current = document.models[index]
      const secrets = readSecretsDocument(this.secretsFile)
      const capabilityPatch = capabilityPatchFromInput(data)
      const next: StoredModel = { ...current }
      let secretsChanged = false

      if (data.baseUrl) next.baseUrl = data.baseUrl
      if (data.modelKind !== undefined) next.modelKind = checkedModelKind(data.modelKind)
      if (data.imageHostModel !== undefined || (data.modelKind !== undefined && modelKindOf(next) !== 'image')) {
        next.imageHostModel = checkedImageHostModel(next, data.imageHostModel ?? null)
      }
      if (data.mediaConfig !== undefined || (data.modelKind !== undefined && modelKindOf(next) !== modelKindOf(current))) {
        const nextMedia = data.mediaConfig !== undefined ? checkedMediaConfig(next, data.mediaConfig) : null
        if (nextMedia) next.mediaConfig = nextMedia
        else delete next.mediaConfig
      }
      if (data.apiFormat !== undefined) next.apiFormat = normalizeApiFormat(data.apiFormat)
      if (data.displayName !== undefined) next.displayName = data.displayName
      if (data.isEnabled !== undefined) next.isEnabled = data.isEnabled
      if (data.version !== undefined) next.version = data.version
      if (capabilityPatch !== undefined) next.capabilities = mergeCapabilityOverrides(current.capabilities, capabilityPatch)
      next.updatedAt = now()

      const ref = imageHeaderRef(id)
      const encryptedHeaders = updateEncryptedImageHeaders(modelMetadata(current), modelMetadata(next), referencedKey(current, secrets), secrets.values[ref], data)
      if (encryptedHeaders !== undefined) {
        if (encryptedHeaders) secrets.values[ref] = encryptedHeaders
        else delete secrets.values[ref]
        secretsChanged = true
      }
      if (data.apiKey || data.apiKey === null) {
        const secretRef = current.secretRef ?? `model/${id}/api-key`
        next.secretRef = secretRef
        if (data.apiKey) secrets.values[secretRef] = encrypt(data.apiKey)
        else delete secrets.values[secretRef]
        secretsChanged = true
      }
      if (secretsChanged) writeJsonAtomic(this.secretsFile, secrets)
      document.models[index] = next
      writeJsonAtomic(this.modelsFile, document)
      return materializeModel(next, secrets, false, true)
    })
  }

  async deleteModel(id: string, tenantId: string): Promise<void> {
    await runSerialized(async () => {
      const { document } = readModelsDocument(this.modelsFile)
      const index = document.models.findIndex(model => modelMatches(model, id, tenantId))
      if (index < 0) return
      document.models[index] = { ...document.models[index], deletedAt: now(), isEnabled: false, updatedAt: now() }
      writeJsonAtomic(this.modelsFile, document)
    })
  }

  /**
   * Merge active models read from the legacy SQLite store into this file store.
   *
   * The source model ID and timestamps are retained. Existing unrelated
   * models are left untouched; an existing model with the same tenant/provider
   * identity is updated in place. A missing source API key never erases a
   * usable key already present in the file store.
   */
  async importModels(models: readonly ModelConfig[], options: ModelFileImportOptions = {}): Promise<ModelFileImportSummary> {
    return runSerialized(async () => {
      const { document } = readModelsDocument(this.modelsFile)
      const secrets = readSecretsDocument(this.secretsFile)
      const nextModels = document.models.map(model => ({ ...model }))
      const nextSecrets = { ...secrets.values }
      const summary: ModelFileImportSummary = {
        exported: models.length,
        updated: 0,
        created: 0,
        missingApiKeys: 0,
        preservedApiKeys: 0,
      }

      for (const source of models) {
        const sameIdentityIndex = nextModels.findIndex(model =>
          model.tenantId === source.tenantId &&
          model.provider === source.provider &&
          model.modelId === source.modelId,
        )
        const idConflict = nextModels.find(model => model.id === source.id && model !== nextModels[sameIdentityIndex])
        if (idConflict) {
          throw new ModelIdentityConflictError(idConflict.id)
        }

        const existing = sameIdentityIndex >= 0 ? nextModels[sameIdentityIndex] : undefined
        const secretRef = `model/${source.id}/api-key`
        if (source.apiKey) {
          nextSecrets[secretRef] = encrypt(source.apiKey)
        } else {
          summary.missingApiKeys += 1
          const existingSecret = existing?.secretRef ? nextSecrets[existing.secretRef] : undefined
          if (existingSecret) {
            nextSecrets[secretRef] = existingSecret
            summary.preservedApiKeys += 1
          }
        }

        const next = importedStoredModel(source, secretRef)
        if (sameIdentityIndex >= 0) {
          summary.updated += 1
          nextModels[sameIdentityIndex] = next
        } else {
          summary.created += 1
          nextModels.push(next)
        }
      }

      if (!options.dryRun) {
        // Write secrets first. A crash between the two atomic renames can
        // leave an unused secret, but cannot leave a model pointing at a key
        // that was not written yet.
        if (Object.keys(nextSecrets).length > 0 || fs.existsSync(this.secretsFile)) {
          writeJsonAtomic(this.secretsFile, { version: FILE_VERSION, values: nextSecrets })
        }
        writeJsonAtomic(this.modelsFile, { version: FILE_VERSION, models: nextModels })
      }

      return summary
    })
  }
  /** Merge legacy thinking whitelists without removing unrelated catalog entries. */
  async importWhitelists(whitelists: readonly ModelWhitelist[], options: ModelFileImportOptions = {}): Promise<ModelWhitelistImportSummary> {
    return runSerialized(async () => {
      const document = readCatalogDocument(this.catalogFile)
      const nextWhitelists = document.whitelists.map(item => ({ ...item }))
      const summary: ModelWhitelistImportSummary = { imported: whitelists.length, updated: 0, created: 0 }

      for (const source of whitelists) {
        const index = nextWhitelists.findIndex(item =>
          item.provider === source.provider &&
          item.modelId === source.modelId &&
          item.thinkingMode === source.thinkingMode,
        )
        if (index >= 0) {
          nextWhitelists[index] = { ...source }
          summary.updated += 1
        } else {
          nextWhitelists.push({ ...source })
          summary.created += 1
        }
      }

      if (!options.dryRun) writeJsonAtomic(this.catalogFile, { version: FILE_VERSION, whitelists: nextWhitelists })
      return summary
    })
  }

}
