import { bindCatalogScope } from './capability-discovery.js'
import fs from 'node:fs'
import { checkedImageHostModel, checkedModelKind, modelKindOf } from '../../core/model-kind.js'
import { checkedMediaConfig, type MediaModelConfig } from '../../core/media-models.js'
import path from 'node:path'
import { v4 as uuidv4 } from 'uuid'
import { getUserAetherDir } from '../../core/aether-config.js'
import {
  assertMatchingGateway,
  ModelGatewayError,
  type ModelGateway,
  type ModelGatewayImportSummary,
  type ModelGatewayInput,
  type ModelGatewaySecrets,
} from '../../core/model-gateways/contract.js'
import { imageHeaderLimit } from '../../core/image-generation/request-headers.js'
import { mergeCapabilityOverrides, sqliteCapabilityPatchExpression, type CapabilityOverridePatch } from '../../core/model-capabilities/overrides.js'
import { decrypt, encrypt, ModelCredentialDecryptionError } from '../../utils/encryption.js'
import { getDb } from '../sqlite/db.js'
import type { ModelConfig } from '../sqlite/models.js'
import { runSerialized, writeJsonAtomic } from './file-store.js'

export interface ModelGatewayImportEntry {
  gateway: ModelGatewayInput
  secrets?: ModelGatewaySecrets
  modelIds?: string[]
  plaintextApiKey?: true
}

export interface ModelGatewayImportResult {
  gateways: ModelGatewayImportSummary[]
  models: ModelConfig[]
}

export interface ModelGatewayModelPatch {
  displayName?: string
  capabilities?: CapabilityOverridePatch
  imageHostModel?: string | null
  mediaConfig?: MediaModelConfig | null
}

export interface ModelGatewaysStore {
  getModels(tenantId: string): Promise<ModelConfig[]>
  getModelById(id: string, tenantId: string): Promise<ModelConfig | null>
  importGateways(tenantId: string, entries: ModelGatewayImportEntry[]): Promise<ModelGatewayImportResult>
  updateCapabilities(id: string, tenantId: string, patch: CapabilityOverridePatch): Promise<ModelConfig | null>
  updateModel(id: string, tenantId: string, patch: ModelGatewayModelPatch): Promise<ModelConfig | null>
}

export interface StoredModelGateway extends ModelGateway {
  secretRef?: string
}

function timestamp(): number { return Math.floor(Date.now() / 1000) }

function mergedGatewayAuth(input: ModelGatewayInput, previousNames: string[] = []): ModelGatewayInput['auth'] {
  const names = [...new Set([...previousNames, ...(input.auth.requiredHeaders ?? [])])].sort()
  if (names.length > imageHeaderLimit) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '最多配置 16 个自定义请求头。', 'auth.requiredHeaders')
  return { type: input.auth.type, ...(names.length ? { requiredHeaders: names } : {}) }
}

type GatewayCredential = { apiKey: string; extraHeaders: Record<string, string> }
const plaintextCredentialKind = 'codex-plaintext-api-key'

function nextGatewayCredential(input: ModelGatewayInput, auth: ModelGatewayInput['auth'], previous: GatewayCredential, update?: ModelGatewaySecrets): GatewayCredential {
  const next = {
    apiKey: update?.apiKey ?? previous.apiKey,
    extraHeaders: { ...previous.extraHeaders, ...update?.extraHeaders },
  }
  if (input.auth.type !== 'none' && !next.apiKey) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '新建网关必须提供凭据。', `credentials.${input.key}.apiKey`)
  }
  const names = auth.requiredHeaders ?? []
  if ((auth.type === 'none' && !names.length) || names.some(name => !Object.hasOwn(next.extraHeaders, name))) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '请填写网关所需的自定义请求头；仅用自定义头时至少需要一个。', `credentials.${input.key}.extraHeaders`)
  }
  return next
}

function readGatewayCredential(stored?: string): GatewayCredential {
  if (!stored) return { apiKey: '', extraHeaders: {} }
  try {
    if (!stored.startsWith('{')) return JSON.parse(decrypt(stored)) as GatewayCredential
    const { kind, apiKey, encryptedHeaders } = JSON.parse(stored) as { kind?: unknown; apiKey?: unknown; encryptedHeaders?: unknown }
    if (kind !== plaintextCredentialKind || typeof apiKey !== 'string' || !apiKey ||
      (encryptedHeaders !== undefined && typeof encryptedHeaders !== 'string')) throw new ModelCredentialDecryptionError()
    return { apiKey, extraHeaders: encryptedHeaders ? JSON.parse(decrypt(encryptedHeaders)) : {} }
  } catch { throw new ModelCredentialDecryptionError() }
}

function writeGatewayCredential(credential: GatewayCredential, plaintextApiKey: boolean): string {
  if (!plaintextApiKey) return encrypt(JSON.stringify(credential))
  return JSON.stringify({ kind: plaintextCredentialKind, apiKey: credential.apiKey,
    ...(Object.keys(credential.extraHeaders).length ? { encryptedHeaders: encrypt(JSON.stringify(credential.extraHeaders)) } : {}) })
}

function importGatewayCredential(stored: string | undefined, entry: ModelGatewayImportEntry, previousNames: string[]) {
  const { gateway, secrets } = entry
  let previous: GatewayCredential
  let replacedUnreadable = false
  try { previous = readGatewayCredential(stored) }
  catch (error) {
    if (!(error instanceof ModelCredentialDecryptionError) || (!secrets?.apiKey && !Object.keys(secrets?.extraHeaders ?? {}).length)) throw error
    previous = { apiKey: '', extraHeaders: {} }
    replacedUnreadable = true
  }
  const auth = mergedGatewayAuth(gateway, replacedUnreadable ? [] : previousNames)
  const next = nextGatewayCredential(gateway, auth, previous, secrets)
  const wasPlaintext = !replacedUnreadable && stored?.startsWith('{') === true
  const plaintext = secrets?.apiKey === undefined ? wasPlaintext : entry.plaintextApiKey === true
  const changed = replacedUnreadable || plaintext !== wasPlaintext || next.apiKey !== previous.apiKey ||
    JSON.stringify(next.extraHeaders) !== JSON.stringify(previous.extraHeaders)
  return { auth, next, storedUpdate: changed ? writeGatewayCredential(next, plaintext) : undefined }
}

function gatewayProvider(key: string): string { return `gateway:${key}` }

function emptySummary(gateway: ModelGateway): ModelGatewayImportSummary {
  return { gatewayId: gateway.id, gatewayKey: gateway.key, revision: gateway.revision, created: [], existing: [], tombstoned: [] }
}

function reimportImageHost(model: { modelId: string; modelKind?: unknown }, source: ModelGatewayInput['models'][number]): string | null | undefined {
  try { return checkedImageHostModel(model, source.imageHostModel) }
  catch (error) { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', error instanceof Error ? error.message : '网关图像调用模型无效。') }
}

function gatewayImportedCapabilityPatch(input: ModelGatewayInput['models'][number]): CapabilityOverridePatch | undefined {
  const patch: CapabilityOverridePatch = {}
  if (input.contextWindow !== undefined) patch.contextWindow = input.contextWindow
  if (input.maxOutputTokens !== undefined) patch.maxOutputTokens = input.maxOutputTokens
  if (input.capabilities?.vision !== undefined) patch.vision = input.capabilities.vision
  if (input.capabilities?.thinking !== undefined) patch.thinking = input.capabilities.thinking
  if (input.capabilities?.toolCalling !== undefined) patch.toolCalling = input.capabilities.toolCalling
  if (input.capabilities?.streamUsage !== undefined) patch.streamUsage = input.capabilities.streamUsage
  if (input.defaultTemperature !== undefined) patch.defaultTemperature = input.defaultTemperature
  if (input.defaultReasoningEffort !== undefined) patch.defaultReasoningEffort = input.defaultReasoningEffort
  if (input.supportedReasoningEfforts !== undefined) patch.supportedReasoningEfforts = input.supportedReasoningEfforts
  if (input.ultraReasoningEffort !== undefined) patch.ultraReasoningEffort = input.ultraReasoningEffort
  if (input.extraParams !== undefined) patch.extraParams = input.extraParams
  return Object.keys(patch).length > 0 ? patch : undefined
}

function checkedGatewayDisplayName(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '显示名称须为 0–128 个字符，不能包含控制字符。', 'displayName')
  }
  return trimmed
}

function parseStoredMediaConfig(model: { modelId: string; modelKind?: unknown; provider?: string }, raw: unknown): MediaModelConfig | null {
  if (!raw || typeof raw !== 'string') return null
  try {
    return checkedMediaConfig(model, JSON.parse(raw)) ?? null
  } catch {
    return null
  }
}

function prepareGatewayModelUpdate(model: ModelConfig, patch: ModelGatewayModelPatch): {
  displayName?: string
  capabilities?: CapabilityOverridePatch
  imageHostModel?: string | null
  mediaConfig?: MediaModelConfig | null
} {
  const kind = modelKindOf(model)
  const resolved: {
    displayName?: string
    capabilities?: CapabilityOverridePatch
    imageHostModel?: string | null
    mediaConfig?: MediaModelConfig | null
  } = {}
  if (patch.displayName !== undefined) {
    const trimmed = checkedGatewayDisplayName(patch.displayName)
    resolved.displayName = trimmed || model.modelId
  }
  if (patch.capabilities !== undefined) {
    if (kind !== 'chat') throw new ModelGatewayError('MODEL_GATEWAY_UNSUPPORTED', '只有 chat 模型可以设置能力与参数配置。')
    resolved.capabilities = patch.capabilities
  }
  if (patch.imageHostModel !== undefined) {
    if (kind !== 'image') throw new ModelGatewayError('MODEL_GATEWAY_UNSUPPORTED', '只有 image 模型可以设置调用模型。')
    resolved.imageHostModel = checkedImageHostModel(model, patch.imageHostModel) ?? null
  }
  if (patch.mediaConfig !== undefined) {
    if (kind === 'chat') throw new ModelGatewayError('MODEL_GATEWAY_UNSUPPORTED', '只有图像、视频或音频模型可以设置媒体默认参数。')
    resolved.mediaConfig = patch.mediaConfig === null ? null : (checkedMediaConfig(model, patch.mediaConfig) ?? null)
  }
  return resolved
}

function modelFromGateway(gateway: StoredModelGateway, input: ModelGatewayInput['models'][number], tenantId: string, id = uuidv4()): ModelConfig {
  const now = timestamp()
  const importedPatch = gatewayImportedCapabilityPatch(input)
  const mediaConfig = input.mediaConfig && modelKindOf(input) !== 'chat'
    ? checkedMediaConfig({ modelId: input.modelId, modelKind: input.modelKind, provider: gatewayProvider(gateway.key) }, input.mediaConfig)
    : undefined
  return {
    id, tenantId, provider: gatewayProvider(gateway.key), modelId: input.modelId, modelKind: input.modelKind, imageHostModel: checkedImageHostModel(input, input.imageHostModel),
    ...(mediaConfig ? { mediaConfig } : {}),
    apiKey: '', baseUrl: gateway.baseUrl, apiFormat: gateway.apiFormat,
    displayName: input.displayName ?? input.modelId, isEnabled: true,
    capabilities: importedPatch ? mergeCapabilityOverrides(null, importedPatch) : null, gatewayId: gateway.id, gatewayKey: gateway.key,
    createdAt: now, updatedAt: now,
  }
}

/** Resolve credentials only at the trusted adapter boundary; HTTP projections never call this. */
export async function resolveModelGatewayCredential(store: ModelGatewaysStore, model: ModelConfig): Promise<{ apiKey: string; extraHeaders: Record<string, string> }> {
  if (!(store instanceof FileModelGatewaysStore) && !(store instanceof SqliteModelGatewaysStore)) throw new ModelGatewayError('MODEL_GATEWAY_NOT_FOUND', '网关模型不属于可用的网关存储。')
  return store.getCredential(model)
}

interface GatewayDocument { version: 1; gateways: StoredModelGateway[]; models: Array<ModelConfig & { deletedAt?: number | null }>; secrets?: GatewaySecretsDocument }
interface GatewaySecretsDocument { version: 1; values: Record<string, string> }

function emptyDocument(): GatewayDocument { return { version: 1, gateways: [], models: [] } }

function readDocument(file: string): GatewayDocument {
  if (!fs.existsSync(file)) return emptyDocument()
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<GatewayDocument>
  if (!value || !Array.isArray(value.gateways) || !Array.isArray(value.models)) throw new Error('模型网关配置文件格式无效。')
  return { version: 1, gateways: value.gateways, models: value.models, secrets: value.secrets }
}

function readSecrets(file: string): GatewaySecretsDocument {
  if (!fs.existsSync(file)) return { version: 1, values: {} }
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<GatewaySecretsDocument>
  if (!value.values || typeof value.values !== 'object' || Array.isArray(value.values)) throw new Error('模型网关凭据文件格式无效。')
  return { version: 1, values: { ...value.values } }
}

export class FileModelGatewaysStore implements ModelGatewaysStore {
  readonly gatewaysFile: string
  readonly secretsFile: string

  constructor(root = getUserAetherDir()) {
    // One protected document commits credentials and model identities together.
    this.gatewaysFile = path.join(root, 'model-gateways.json')
    this.secretsFile = this.gatewaysFile
  }

  async getModels(tenantId: string): Promise<ModelConfig[]> {
    const document = readDocument(this.gatewaysFile)
    const revisions = new Map(document.gateways.filter(g => g.tenantId === tenantId).map(g => [g.id, g.revision]))
    return document.models.filter(model => model.tenantId === tenantId && !model.deletedAt)
      .map(model => bindCatalogScope(model, revisions.get(model.gatewayId!)))
  }

  async getModelById(id: string, tenantId: string): Promise<ModelConfig | null> {
    const document = readDocument(this.gatewaysFile)
    const model = document.models.find(model => model.id === id && model.tenantId === tenantId && !model.deletedAt)
    return model ? bindCatalogScope(model, document.gateways.find(g => g.tenantId === tenantId && g.id === model.gatewayId)?.revision) : null
  }

  async getCredential(model: ModelConfig): Promise<{ apiKey: string; extraHeaders: Record<string, string> }> {
    const document = readDocument(this.gatewaysFile)
    const gateway = document.gateways.find(item => item.id === model.gatewayId && item.tenantId === model.tenantId)
    if (!gateway) throw new ModelGatewayError('MODEL_GATEWAY_NOT_FOUND', '找不到模型关联的网关。')
    const stored = gateway.secretRef ? (document.secrets ?? readSecrets(path.join(path.dirname(this.gatewaysFile), 'secrets', 'gateways.json'))).values[gateway.secretRef] : undefined
    return readGatewayCredential(stored)
  }

  async updateCapabilities(id: string, tenantId: string, patch: CapabilityOverridePatch): Promise<ModelConfig | null> {
    return this.updateModel(id, tenantId, { capabilities: patch })
  }

  async updateModel(id: string, tenantId: string, patch: ModelGatewayModelPatch): Promise<ModelConfig | null> {
    return runSerialized(async () => {
      const document = readDocument(this.gatewaysFile)
      const models = document.models.map(item => ({ ...item }))
      const model = models.find(item => item.id === id && item.tenantId === tenantId && !item.deletedAt)
      if (!model) return null
      const resolved = prepareGatewayModelUpdate(model, patch)
      let changed = false
      if (resolved.displayName !== undefined && resolved.displayName !== model.displayName) {
        model.displayName = resolved.displayName
        changed = true
      }
      if (resolved.capabilities !== undefined) {
        const capabilities = mergeCapabilityOverrides(model.capabilities, resolved.capabilities)
        if (JSON.stringify(capabilities ?? null) !== JSON.stringify(model.capabilities ?? null)) {
          model.capabilities = capabilities
          changed = true
        }
      }
      if (resolved.imageHostModel !== undefined && resolved.imageHostModel !== (model.imageHostModel ?? null)) {
        model.imageHostModel = resolved.imageHostModel
        changed = true
      }
      if (resolved.mediaConfig !== undefined && JSON.stringify(resolved.mediaConfig ?? null) !== JSON.stringify(model.mediaConfig ?? null)) {
        if (resolved.mediaConfig) model.mediaConfig = resolved.mediaConfig
        else delete model.mediaConfig
        changed = true
      }
      if (changed) {
        model.updatedAt = timestamp()
        writeJsonAtomic(this.gatewaysFile, { ...document, models })
      }
      return bindCatalogScope(model, document.gateways.find(g => g.tenantId === tenantId && g.id === model.gatewayId)?.revision)
    })
  }

  async importGateways(tenantId: string, entries: ModelGatewayImportEntry[]): Promise<ModelGatewayImportResult> {
    return runSerialized(async () => {
      const document = readDocument(this.gatewaysFile)
      const gateways = document.gateways.map(item => ({ ...item }))
      const models = document.models.map(item => ({ ...item }))
      const secrets = document.secrets ?? readSecrets(path.join(path.dirname(this.gatewaysFile), 'secrets', 'gateways.json'))
      const values = { ...secrets.values }
      const summaries: ModelGatewayImportSummary[] = []

      for (const entry of entries) {
        const input = entry.gateway
        const selected = new Set(entry.modelIds ?? input.models.map(model => model.modelId))
        let gateway = gateways.find(item => item.tenantId === tenantId && item.key === input.key)
        if (gateway) assertMatchingGateway({ key: gateway.key, name: gateway.name, apiFormat: gateway.apiFormat,
          baseUrl: gateway.baseUrl, allowInsecureHttp: gateway.allowInsecureHttp, auth: gateway.auth, models: [] }, input)
        else {
          gateway = { ...input, id: uuidv4(), tenantId, revision: 1, hasApiKey: false, configuredHeaders: [], secretRef: `gateway/${uuidv4()}` }
          gateways.push(gateway)
        }
        const { auth, next, storedUpdate } = importGatewayCredential(
          gateway.secretRef ? values[gateway.secretRef] : undefined,
          entry,
          gateway.auth.requiredHeaders ?? [],
        )
        const authChanged = JSON.stringify(auth.requiredHeaders ?? []) !== JSON.stringify(gateway.auth.requiredHeaders ?? [])
        const summary = emptySummary(gateway)
        for (const source of input.models) {
          if (!selected.has(source.modelId)) continue
          let model = models.find(item => item.tenantId === tenantId && item.gatewayId === gateway!.id && item.modelId === source.modelId)
          if (model?.deletedAt) {
            summary.tombstoned.push({ id: model.id, modelId: model.modelId })
            continue
          }
          if (model) {
            // A later catalog may declare what an existing alias produces. Fill only missing metadata.
            if (model.modelKind == null && source.modelKind) { model.modelKind = source.modelKind; model.updatedAt = timestamp() }
            const host = reimportImageHost(model, source)
            if (host !== undefined && host !== model.imageHostModel) { model.imageHostModel = host; model.updatedAt = timestamp() }
            if (model.mediaConfig == null && source.mediaConfig && modelKindOf(model) !== 'chat') {
              const importedMedia = checkedMediaConfig(model, source.mediaConfig)
              if (importedMedia) { model.mediaConfig = importedMedia; model.updatedAt = timestamp() }
            }
            const importedPatch = gatewayImportedCapabilityPatch(source)
            if (importedPatch) {
              const nextCaps = mergeCapabilityOverrides(model.capabilities, importedPatch)
              if (JSON.stringify(nextCaps ?? null) !== JSON.stringify(model.capabilities ?? null)) {
                model.capabilities = nextCaps
                model.updatedAt = timestamp()
              }
            }
            summary.existing.push({ id: model.id, modelId: model.modelId })
          } else {
            model = modelFromGateway(gateway, source, tenantId)
            models.push(model)
            summary.created.push({ id: model.id, modelId: model.modelId })
          }
        }
        if (storedUpdate !== undefined) {
          gateway.secretRef ??= `gateway/${uuidv4()}`
          values[gateway.secretRef] = storedUpdate
          gateway.hasApiKey = Boolean(next.apiKey)
          gateway.configuredHeaders = Object.keys(next.extraHeaders).sort()
        }
        gateway.auth = auth
        if (storedUpdate !== undefined || authChanged) gateway.revision += 1
        summary.revision = gateway.revision
        summaries.push(summary)
      }
      writeJsonAtomic(this.gatewaysFile, { version: 1, gateways, models, secrets: { version: 1, values } })
      return { gateways: summaries, models: models.filter(model => model.tenantId === tenantId && !model.deletedAt) }
    })
  }
}

export class SqliteModelGatewaysStore implements ModelGatewaysStore {
  private ready?: Promise<void>

  private async ensure(): Promise<void> {
    this.ready ??= import('../sqlite/migrations/039_model_gateways.js')
      .then(({ up }) => up(getDb()))
      .then(async () => (await import('../sqlite/migrations/040_model_kind.js')).up(getDb()))
      .then(async () => (await import('../sqlite/migrations/041_image_host_model.js')).up(getDb()))
      .then(async () => (await import('../sqlite/migrations/043_multimodal_models.js')).up(getDb()))
      .then(async () => (await import('../sqlite/migrations/047_model_gateway_media_config.js')).up(getDb()))
      .catch(error => { this.ready = undefined; throw error })
    return this.ready
  }

  async getModels(tenantId: string): Promise<ModelConfig[]> {
    await this.ensure()
    const result = await getDb().execute({ sql: `SELECT m.*, g.gateway_key, g.base_url, g.api_format, g.revision AS gateway_revision FROM model_gateway_models m JOIN model_gateways g ON g.id = m.gateway_id WHERE m.tenant_id = ? AND m.deleted_at IS NULL ORDER BY m.created_at DESC`, args: [tenantId] })
    return result.rows.map(mapGatewayModel)
  }

  async getModelById(id: string, tenantId: string): Promise<ModelConfig | null> {
    await this.ensure()
    const result = await getDb().execute({ sql: 'SELECT m.*, g.gateway_key, g.base_url, g.api_format, g.revision AS gateway_revision FROM model_gateway_models m JOIN model_gateways g ON g.id = m.gateway_id AND g.tenant_id = m.tenant_id WHERE m.id = ? AND m.tenant_id = ? AND m.deleted_at IS NULL', args: [id, tenantId] })
    return result.rows.length ? mapGatewayModel(result.rows[0]) : null
  }

  async getCredential(model: ModelConfig): Promise<{ apiKey: string; extraHeaders: Record<string, string> }> {
    await this.ensure()
    const result = await getDb().execute({ sql: 'SELECT credentials FROM model_gateways WHERE id = ? AND tenant_id = ?', args: [model.gatewayId ?? '', model.tenantId] })
    return readGatewayCredential(result.rows[0]?.credentials as string | undefined)
  }

  async updateCapabilities(id: string, tenantId: string, patch: CapabilityOverridePatch): Promise<ModelConfig | null> {
    return this.updateModel(id, tenantId, { capabilities: patch })
  }

  async updateModel(id: string, tenantId: string, patch: ModelGatewayModelPatch): Promise<ModelConfig | null> {
    await this.ensure()
    const model = await this.getModelById(id, tenantId)
    if (!model) return null
    const resolved = prepareGatewayModelUpdate(model, patch)
    const updates: string[] = []
    const args: Array<string | number | null> = []
    if (resolved.displayName !== undefined) {
      updates.push('display_name = ?')
      args.push(resolved.displayName)
    }
    if (resolved.capabilities !== undefined) {
      const expr = sqliteCapabilityPatchExpression(resolved.capabilities)
      updates.push(`capabilities = ${expr.sql}`)
      args.push(...expr.args)
    }
    if (resolved.imageHostModel !== undefined) {
      updates.push('image_host_model = ?')
      args.push(resolved.imageHostModel)
    }
    if (resolved.mediaConfig !== undefined) {
      updates.push('media_config = ?')
      args.push(resolved.mediaConfig ? JSON.stringify(resolved.mediaConfig) : null)
    }
    if (!updates.length) return model
    const result = await getDb().execute({
      sql: `UPDATE model_gateway_models SET ${updates.join(', ')}, updated_at = unixepoch() WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL RETURNING display_name, capabilities, image_host_model, media_config, updated_at`,
      args: [...args, id, tenantId],
    })
    const row = result.rows[0]
    if (!row) return null
    const mediaConfig = parseStoredMediaConfig(model, row.media_config)
    const next: ModelConfig = {
      ...model,
      displayName: row.display_name as string,
      capabilities: row.capabilities ? JSON.parse(row.capabilities as string) : null,
      imageHostModel: checkedImageHostModel(model, row.image_host_model),
      updatedAt: row.updated_at as number,
    }
    if (mediaConfig) next.mediaConfig = mediaConfig
    else delete next.mediaConfig
    return next
  }

  async importGateways(tenantId: string, entries: ModelGatewayImportEntry[]): Promise<ModelGatewayImportResult> {
    return runSerialized(async () => {
      await this.ensure()
      const db = await getDb().transaction('write')
      try {
      const summaries: ModelGatewayImportSummary[] = []
      for (const entry of entries) {
        const input = entry.gateway
        const selected = new Set(entry.modelIds ?? input.models.map(model => model.modelId))
        const existingResult = await db.execute({ sql: 'SELECT * FROM model_gateways WHERE tenant_id = ? AND gateway_key = ?', args: [tenantId, input.key] })
        const existing = existingResult.rows[0]
        const previousNames = existing ? JSON.parse(existing.required_headers as string) as string[] : []
        if (existing) {
          const baseUrl = existing.base_url as string
          // Older databases did not record the checkbox. Validate the original connection identity
          // before recording the policy from this explicitly approved import; never infer new consent on read.
          const needsPolicy = existing.allow_insecure_http == null
          const allowed = needsPolicy ? baseUrl.startsWith('http://') || input.allowInsecureHttp === true : Number(existing.allow_insecure_http) === 1
          assertMatchingGateway({ key: existing.gateway_key as string, name: existing.name as string,
            apiFormat: existing.api_format as ModelGatewayInput['apiFormat'], baseUrl, allowInsecureHttp: allowed || undefined,
            auth: { type: existing.auth_type as ModelGatewayInput['auth']['type'], requiredHeaders: previousNames }, models: [] }, input)
          if (needsPolicy) await db.execute({ sql: 'UPDATE model_gateways SET allow_insecure_http = ? WHERE id = ?', args: [input.allowInsecureHttp === true ? 1 : 0, existing.id] })
        }
        const { auth, storedUpdate } = importGatewayCredential(existing?.credentials as string | undefined, entry, previousNames)
        const requiredHeaders = JSON.stringify(auth.requiredHeaders ?? [])
        const gatewayId = (existing?.id as string | undefined) ?? uuidv4()
        if (!existing) await db.execute({ sql: `INSERT INTO model_gateways (id, tenant_id, gateway_key, name, api_format, base_url, allow_insecure_http, auth_type, required_headers, revision, credentials) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)`, args: [gatewayId, tenantId, input.key, input.name, input.apiFormat, input.baseUrl, input.allowInsecureHttp === true ? 1 : 0, auth.type, requiredHeaders] })
        const summary = emptySummary({ ...input, id: gatewayId, tenantId, revision: Number(existing?.revision ?? 1), hasApiKey: false, configuredHeaders: [] })
        for (const source of input.models) {
          if (!selected.has(source.modelId)) continue
          const result = await db.execute({ sql: 'SELECT * FROM model_gateway_models WHERE tenant_id = ? AND gateway_id = ? AND model_id = ?', args: [tenantId, gatewayId, source.modelId] })
          const previous = result.rows[0]
          if (previous?.deleted_at) summary.tombstoned.push({ id: previous.id as string, modelId: source.modelId })
          else if (previous) {
            if (previous.model_kind == null && source.modelKind) await db.execute({
              sql: 'UPDATE model_gateway_models SET model_kind = ?, updated_at = unixepoch() WHERE id = ? AND model_kind IS NULL',
              args: [source.modelKind, previous.id],
            })
            const host = reimportImageHost({ modelId: source.modelId, modelKind: previous.model_kind ?? source.modelKind }, source)
            if (host !== undefined && previous.image_host_model !== host) await db.execute({
              sql: 'UPDATE model_gateway_models SET image_host_model = ?, updated_at = unixepoch() WHERE id = ?', args: [host, previous.id],
            })
            if (previous.media_config == null && source.mediaConfig && modelKindOf({ modelId: source.modelId, modelKind: previous.model_kind ?? source.modelKind }) !== 'chat') {
              const importedMedia = checkedMediaConfig({ modelId: source.modelId, modelKind: previous.model_kind ?? source.modelKind, provider: gatewayProvider(input.key) }, source.mediaConfig)
              if (importedMedia) await db.execute({
                sql: 'UPDATE model_gateway_models SET media_config = ?, updated_at = unixepoch() WHERE id = ? AND media_config IS NULL',
                args: [JSON.stringify(importedMedia), previous.id],
              })
            }
            const importedPatch = gatewayImportedCapabilityPatch(source)
            if (importedPatch) {
              const previousCaps = previous.capabilities ? JSON.parse(previous.capabilities as string) : null
              const nextCaps = mergeCapabilityOverrides(previousCaps, importedPatch)
              if (JSON.stringify(nextCaps ?? null) !== JSON.stringify(previousCaps ?? null)) {
                const expr = sqliteCapabilityPatchExpression(importedPatch)
                await db.execute({
                  sql: `UPDATE model_gateway_models SET capabilities = ${expr.sql}, updated_at = unixepoch() WHERE id = ?`,
                  args: [...expr.args, previous.id],
                })
              }
            }
            summary.existing.push({ id: previous.id as string, modelId: source.modelId })
          } else {
            const model = modelFromGateway({ ...input, id: gatewayId, tenantId, revision: 1, hasApiKey: false, configuredHeaders: [] }, source, tenantId)
            await db.execute({ sql: `INSERT INTO model_gateway_models (id, tenant_id, gateway_id, model_id, display_name, is_enabled, capabilities, created_at, updated_at, model_kind, image_host_model, media_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, args: [model.id, tenantId, gatewayId, model.modelId, model.displayName ?? model.modelId, 1, model.capabilities ? JSON.stringify(model.capabilities) : null, model.createdAt, model.updatedAt, model.modelKind ?? null, model.imageHostModel ?? null, model.mediaConfig ? JSON.stringify(model.mediaConfig) : null] })
            summary.created.push({ id: model.id, modelId: model.modelId })
          }
        }
        if (storedUpdate !== undefined || JSON.stringify(previousNames) !== requiredHeaders) {
          await db.execute({ sql: 'UPDATE model_gateways SET required_headers = ?, credentials = ?, revision = revision + 1, updated_at = unixepoch() WHERE id = ?', args: [requiredHeaders, storedUpdate ?? existing?.credentials ?? null, gatewayId] })
          summary.revision += 1
        }
        summaries.push(summary)
      }
      const models = await db.execute({ sql: `SELECT m.*, g.gateway_key, g.base_url, g.api_format, g.revision AS gateway_revision FROM model_gateway_models m JOIN model_gateways g ON g.id = m.gateway_id WHERE m.tenant_id = ? AND m.deleted_at IS NULL ORDER BY m.created_at DESC`, args: [tenantId] })
      await db.commit()
      return { gateways: summaries, models: models.rows.map(mapGatewayModel) }
      } catch (error) {
        try { await db.rollback() } catch { /* Preserve the original import failure. */ }
        throw error
      } finally { db.close() }
    })
  }
}

function mapGatewayModel(row: Record<string, unknown>): ModelConfig {
  const modelKind = checkedModelKind(row.model_kind)
  const provider = gatewayProvider(row.gateway_key as string)
  const modelId = row.model_id as string
  const mediaConfig = parseStoredMediaConfig({ modelId, modelKind, provider }, row.media_config)
  return bindCatalogScope({
    id: row.id as string, tenantId: row.tenant_id as string, provider,
    modelId, modelKind, imageHostModel: checkedImageHostModel({ modelId, modelKind: row.model_kind }, row.image_host_model),
    ...(mediaConfig ? { mediaConfig } : {}),
    apiKey: '', baseUrl: row.base_url as string,
    apiFormat: row.api_format as ModelConfig['apiFormat'], displayName: row.display_name as string,
    isEnabled: Boolean(row.is_enabled), capabilities: row.capabilities ? JSON.parse(row.capabilities as string) : null,
    gatewayId: row.gateway_id as string, gatewayKey: row.gateway_key as string,
    createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  }, row.gateway_revision)
}

export function presentGatewayModel(model: ModelConfig) {
  return {
    id: model.id, modelId: model.modelId, modelKind: modelKindOf(model), imageHostModel: model.imageHostModel,
    ...(model.mediaConfig ? { mediaConfig: model.mediaConfig } : {}),
    displayName: model.displayName,
    provider: model.provider, baseUrl: model.baseUrl, apiFormat: model.apiFormat,
    isEnabled: model.isEnabled, createdAt: model.createdAt, updatedAt: model.updatedAt,
    ...(model.gatewayId ? { gatewayId: model.gatewayId, gatewayKey: model.gatewayKey } : {}),
  }
}

export class ModelGatewayStore {
  readonly backend: 'file' | 'sqlite'
  readonly store: ModelGatewaysStore
  constructor(options: { backend?: 'file' | 'file-fallback' | 'sqlite'; fileRoot?: string } = {}) {
    const configured = options.backend ?? (process.env.AETHER_MODEL_STORE ?? process.env.AETHER_MODELS_STORE ?? 'sqlite').trim().toLowerCase()
    this.backend = configured === 'file' || configured === 'file-fallback' ? 'file' : 'sqlite'
    this.store = this.backend === 'file' ? new FileModelGatewaysStore(options.fileRoot) : new SqliteModelGatewaysStore()
  }
  getModels(tenantId: string) { return this.store.getModels(tenantId) }
  getModelById(id: string, tenantId: string) { return this.store.getModelById(id, tenantId) }
  importGateways(tenantId: string, entries: ModelGatewayImportEntry[]) { return this.store.importGateways(tenantId, entries) }
  updateCapabilities(id: string, tenantId: string, patch: CapabilityOverridePatch) { return this.store.updateCapabilities(id, tenantId, patch) }
  updateModel(id: string, tenantId: string, patch: ModelGatewayModelPatch) { return this.store.updateModel(id, tenantId, patch) }
}
