import { checkedImageHostModel, checkedModelKind, type ModelKind } from '../../core/model-kind.js'
import { getDb } from './db.js'
import { v4 as uuidv4 } from 'uuid'
import { encrypt } from '../../utils/encryption.js'
import { keyForModelUse, modelCatalogEntry, storedModelKey, type ModelCatalogEntry, type ModelLookup, type ModelMetadata } from '../models/credential-view.js'
import type { Row } from '@libsql/client'
import type { ModelCapabilities } from '../../core/model-capabilities/index.js'
import { capabilityPatchFromInput, type CapabilityOverridePatch } from '../../core/model-capabilities/overrides.js'
import { normalizeApiFormat, type ApiFormat } from '../../core/llm-adapter/protocol.js'

export type ModelUpdate = Omit<Partial<ModelConfig>, 'capabilities' | 'apiFormat'> & {
  apiFormat?: ApiFormat | null | ''
  capabilities?: CapabilityOverridePatch | null
  capabilityOverrides?: CapabilityOverridePatch | null
}

export class ModelIdentityConflictError extends Error {
  readonly code = 'MODEL_ALREADY_EXISTS'
  constructor(readonly existingModelId?: string) {
    super('该提供方下已存在相同模型 ID，请编辑已有模型或使用其他模型 ID。')
    this.name = 'ModelIdentityConflictError'
  }
}

export interface ModelConfig {
  id: string
  tenantId: string
  provider: string
  modelId: string
  modelKind?: ModelKind
  imageHostModel?: string | null
  apiKey: string
  baseUrl: string
  apiFormat?: ApiFormat
  displayName?: string
  isEnabled: boolean
  version?: string
  /** 模型能力 override（JSON 持久化） */
  capabilities?: ModelCapabilities | null
  /** Imported gateway models retain this identity across both storage backends. */
  gatewayId?: string
  gatewayKey?: string
  createdAt: number
  updatedAt: number
}

export interface ModelWhitelist {
  id: number
  provider: string
  modelId: string
  thinkingMode: boolean
  thinkingConfig: any
  responseThinkingField: string | null
}

function modelMetadata(row: Row): ModelMetadata {
  let capabilities: ModelCapabilities | null = null
  const capsRaw = row['capabilities']
  if (capsRaw && typeof capsRaw === 'string') {
    try {
      capabilities = JSON.parse(capsRaw) as ModelCapabilities
    } catch {
      capabilities = null
    }
  }

  return {
    id: row['id'] as string,
    tenantId: row['tenant_id'] as string,
    provider: row['provider'] as string,
    modelId: row['model_id'] as string,
    baseUrl: row['base_url'] as string,
    apiFormat: normalizeApiFormat(row['api_format']),
    modelKind: checkedModelKind(row['model_kind']),
    imageHostModel: checkedImageHostModel({ modelId: row['model_id'] as string, modelKind: row['model_kind'] }, row['image_host_model']),
    displayName: row['display_name'] as string | undefined,
    isEnabled: Boolean(row['is_enabled']),
    version: row['version'] as string | undefined,
    capabilities,
    createdAt: row['created_at'] as number,
    updatedAt: row['updated_at'] as number
  }
}

function mapModelRow(row: Row, forUse = false): ModelConfig {
  const model = modelMetadata(row)
  return { ...model, apiKey: forUse ? keyForModelUse(model, row['api_key']) : storedModelKey(row['api_key']) }
}

export class SqliteModelsStore {
  async getWhitelists(): Promise<ModelWhitelist[]> {
    const db = getDb()
    const result = await db.execute('SELECT * FROM model_whitelists')
    return result.rows.map(row => ({
      id: row['id'] as number,
      provider: row['provider'] as string,
      modelId: row['model_id'] as string,
      thinkingMode: Boolean(row['thinking_mode']),
      thinkingConfig: row['thinking_config'] ? JSON.parse(row['thinking_config'] as string) : null,
      responseThinkingField: row['response_thinking_field'] as string | null
    }))
  }

  private async rows(tenantId: string, lookup?: ModelLookup): Promise<Row[]> {
    const result = await getDb().execute(lookup ? {
      sql: 'SELECT * FROM models WHERE tenant_id = ? AND deleted_at IS NULL AND (id = ? OR model_id = ?) AND (? = 0 OR is_enabled = 1) ORDER BY (id = ?) DESC, created_at DESC, id LIMIT 1',
      args: [tenantId, lookup.reference, lookup.reference, lookup.enabledOnly ? 1 : 0, lookup.reference],
    } : {
      sql: 'SELECT * FROM models WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id',
      args: [tenantId],
    })
    return result.rows
  }

  async getModels(tenantId: string, lookup?: ModelLookup): Promise<ModelConfig[]> {
    return (await this.rows(tenantId, lookup)).map(row => mapModelRow(row, Boolean(lookup)))
  }

  async getModelCatalog(tenantId: string, lookup?: ModelLookup): Promise<ModelCatalogEntry[]> {
    return (await this.rows(tenantId, lookup)).map(row => modelCatalogEntry(modelMetadata(row), row['api_key']))
  }

  async getModelById(id: string, tenantId: string): Promise<ModelConfig | null> {
    const db = getDb()
    const result = await db.execute({
      sql: 'SELECT * FROM models WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL',
      args: [id, tenantId]
    })
    if (result.rows.length === 0) return null
    return mapModelRow(result.rows[0])
  }

  async createModel(data: Omit<ModelConfig, 'id' | 'createdAt' | 'updatedAt'>): Promise<ModelConfig> {
    const db = getDb()
    const id = uuidv4()
    const encryptedKey = encrypt(data.apiKey)

    // The identity constraint includes tombstones. Restore only a deleted row
    // atomically; a live identity must never become an implicit overwrite,
    // including when two callers create or restore it at the same time.
    const result = await db.execute({
      sql: `INSERT INTO models (id, tenant_id, provider, model_id, api_key, base_url, display_name, is_enabled, version, capabilities, api_format, model_kind, image_host_model)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, provider, model_id) DO UPDATE SET
              api_key = excluded.api_key, base_url = excluded.base_url,
              display_name = excluded.display_name, is_enabled = excluded.is_enabled,
              version = excluded.version, capabilities = excluded.capabilities, api_format = excluded.api_format, model_kind = excluded.model_kind, image_host_model = excluded.image_host_model,
              deleted_at = NULL, updated_at = unixepoch()
            WHERE models.deleted_at IS NOT NULL
            RETURNING *`,
      args: [
        id, data.tenantId, data.provider, data.modelId, encryptedKey, data.baseUrl,
        data.displayName || null, data.isEnabled ? 1 : 0, data.version || null,
        data.capabilities ? JSON.stringify(data.capabilities) : null,
        normalizeApiFormat(data.apiFormat), checkedModelKind(data.modelKind) ?? null, checkedImageHostModel(data, data.imageHostModel) ?? null,
      ]
    })

    if (result.rows.length) return mapModelRow(result.rows[0])
    // Only a no-op on this exact conflict target is a business duplicate.
    // I/O failures and unrelated constraints remain genuine storage errors.
    const existing = await db.execute({
      sql: 'SELECT id FROM models WHERE tenant_id = ? AND provider = ? AND model_id = ? AND deleted_at IS NULL',
      args: [data.tenantId, data.provider, data.modelId],
    })
    throw new ModelIdentityConflictError(existing.rows[0]?.id as string | undefined)
  }

  async updateModel(id: string, tenantId: string, data: ModelUpdate): Promise<ModelConfig | null> {
    const db = getDb()
    const capabilityPatch = capabilityPatchFromInput(data)

    const updates: string[] = []
    const args: any[] = []

    if (data.apiKey) {
      updates.push('api_key = ?')
      args.push(encrypt(data.apiKey))
    }
    if (data.baseUrl) {
      updates.push('base_url = ?')
      args.push(data.baseUrl)
    }
    if (data.modelKind !== undefined) {
      updates.push('model_kind = ?')
      args.push(checkedModelKind(data.modelKind) ?? null)
    }
    if (data.imageHostModel !== undefined || data.modelKind === 'chat') {
      // Validate without reading a key (the user may be repairing an unreadable credential).
      const current = (await this.rows(tenantId, { reference: id }))[0]
      if (!current || current.id !== id) return null
      const kind = data.modelKind ?? current.model_kind
      const host = checkedImageHostModel({ modelId: String(current.model_id), modelKind: kind }, data.imageHostModel ?? null)
      updates.push('image_host_model = ?'); args.push(host ?? null)
    }
    if (data.apiFormat !== undefined) {
      updates.push('api_format = ?')
      args.push(normalizeApiFormat(data.apiFormat))
    }
    if (data.displayName !== undefined) {
      updates.push('display_name = ?')
      args.push(data.displayName)
    }
    if (data.isEnabled !== undefined) {
      updates.push('is_enabled = ?')
      args.push(data.isEnabled ? 1 : 0)
    }
    if (data.version !== undefined) {
      updates.push('version = ?')
      args.push(data.version)
    }
    if (capabilityPatch !== undefined) {
      if (capabilityPatch === null) {
        updates.push('capabilities = NULL')
      } else {
        // SQLite merge-patch changes only supplied keys atomically, preserving concurrent edits.
        // JSON null removes one override; JSON false remains an explicit disabled capability.
        updates.push("capabilities = json_patch(COALESCE(capabilities, '{}'), ?)")
        args.push(JSON.stringify(capabilityPatch))
      }
    }

    if (updates.length === 0) return this.getModelById(id, tenantId)

    updates.push('updated_at = (unixepoch())')
    args.push(id, tenantId)

    await db.execute({
      sql: `UPDATE models SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`,
      args
    })

    return this.getModelById(id, tenantId)
  }

  async deleteModel(id: string, tenantId: string): Promise<void> {
    const db = getDb()
    await db.execute({
      sql: 'UPDATE models SET deleted_at = (unixepoch()) WHERE id = ? AND tenant_id = ?',
      args: [id, tenantId]
    })
  }
}

export type ModelsStoreBackend = 'sqlite' | 'file' | 'file-fallback'

export interface ModelsStoreOptions {
  /** Explicit backend for tests/embedders; otherwise AETHER_MODEL_STORE is read. */
  backend?: ModelsStoreBackend
  /** Optional root override for the file backend. */
  fileRoot?: string
}

function configuredBackend(explicit?: ModelsStoreBackend): ModelsStoreBackend {
  if (explicit) return explicit
  const value = (process.env.AETHER_MODEL_STORE ?? process.env.AETHER_MODELS_STORE ?? 'sqlite').trim().toLowerCase()
  if (value === 'file' || value === 'file-fallback' || value === 'sqlite') return value
  return 'sqlite'
}

/**
 * Stable model-store facade. Existing callers can keep using `ModelsStore`
 * while local/CLI deployments opt into file-backed model configuration with
 * `AETHER_MODEL_STORE=file` or `file-fallback`.
 */
export class ModelsStore {
  readonly backend: ModelsStoreBackend
  private readonly sqlite = new SqliteModelsStore()
  private fileStorePromise?: Promise<import('../models/file-store.js').FileModelsStore>

  constructor(private readonly options: ModelsStoreOptions = {}) {
    this.backend = configuredBackend(options.backend)
  }

  private async fileStore(): Promise<import('../models/file-store.js').FileModelsStore> {
    this.fileStorePromise ??= import('../models/file-store.js').then(({ FileModelsStore }) => new FileModelsStore(this.options.fileRoot))
    return this.fileStorePromise
  }

  private async useFileForReads(): Promise<boolean> {
    if (this.backend === 'file') return true
    if (this.backend === 'sqlite') return false
    return (await this.fileStore()).hasDocument()
  }

  async getWhitelists(): Promise<ModelWhitelist[]> {
    if (await this.useFileForReads()) return (await this.fileStore()).getWhitelists()
    return this.sqlite.getWhitelists()
  }

  async getModels(tenantId: string, lookup?: ModelLookup): Promise<ModelConfig[]> {
    return (await this.useFileForReads() ? (await this.fileStore()).getModels(tenantId, lookup) : this.sqlite.getModels(tenantId, lookup))
  }

  async getModelCatalog(tenantId: string, lookup?: ModelLookup): Promise<ModelCatalogEntry[]> {
    return (await this.useFileForReads() ? (await this.fileStore()).getModelCatalog(tenantId, lookup) : this.sqlite.getModelCatalog(tenantId, lookup))
  }

  async getModelById(id: string, tenantId: string): Promise<ModelConfig | null> {
    return (await this.useFileForReads() ? (await this.fileStore()).getModelById(id, tenantId) : this.sqlite.getModelById(id, tenantId))
  }

  async createModel(data: Omit<ModelConfig, 'id' | 'createdAt' | 'updatedAt'>): Promise<ModelConfig> {
    return this.backend === 'sqlite' ? this.sqlite.createModel(data) : (await this.fileStore()).createModel(data)
  }

  async updateModel(id: string, tenantId: string, data: ModelUpdate): Promise<ModelConfig | null> {
    return this.backend === 'sqlite' ? this.sqlite.updateModel(id, tenantId, data) : (await this.fileStore()).updateModel(id, tenantId, data)
  }

  async deleteModel(id: string, tenantId: string): Promise<void> {
    if (this.backend === 'sqlite') await this.sqlite.deleteModel(id, tenantId)
    else await (await this.fileStore()).deleteModel(id, tenantId)
  }
}
