import { bindCatalogScope } from './capability-discovery.js'
import { usesNativeOllama } from '../../core/llm-adapter/protocol.js'
import { modelKindOf } from '../../core/model-kind.js'
import { normalizeImageHeaderEndpoint, readImageHeaderPatch, resolveImageHeaders } from '../../core/image-generation/request-headers.js'
import { decrypt, encrypt, ModelCredentialDecryptionError, ModelCredentialError, ModelCredentialMissingError } from '../../utils/encryption.js'
import type { ModelForUse, ModelConfig, ModelUpdate, ModelsStore } from '../sqlite/models.js'

export type ModelMetadata = Omit<ModelConfig, 'apiKey'>
export type ModelCatalogEntry = ModelMetadata & { apiKeyHint: string; extraHeaderNames?: string[]; credentialStatus?: 'unavailable' }
export type ModelLookup = { reference: string; enabledOnly?: boolean }

/** Bulk exports preserve the historical empty-key representation for absent or unencrypted values. */
export function storedModelKey(encrypted: unknown): string {
  if (typeof encrypted !== 'string' || !/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]*$/i.test(encrypted)) return ''
  try { return decrypt(encrypted) }
  catch { throw new ModelCredentialDecryptionError() }
}

export function encryptImageHeaders(baseUrl: string, headers: Record<string, string>): string | null {
  return Object.keys(headers).length ? encrypt(JSON.stringify({ endpoint: normalizeImageHeaderEndpoint(baseUrl), headers })) : null
}

const allowsStoredHeaders = (model: ModelMetadata): boolean => {
  const kind = modelKindOf(model)
  return kind === 'chat' || (kind === 'image' && !model.imageHostModel)
}

export function storedImageHeaders(model: ModelMetadata, encrypted: unknown): Record<string, string> | undefined {
  if (!encrypted) return undefined
  try {
    const body = JSON.parse(decrypt(String(encrypted))) as { endpoint?: unknown; headers?: unknown }
    if (body.endpoint !== normalizeImageHeaderEndpoint(model.baseUrl) || !allowsStoredHeaders(model)) {
      throw new ModelCredentialDecryptionError()
    }
    return readImageHeaderPatch(body.headers, false)
  } catch {
    throw new ModelCredentialDecryptionError()
  }
}

export function updateEncryptedImageHeaders(current: ModelMetadata, target: ModelMetadata, encryptedKey: unknown, encryptedHeaders: unknown,
  patch: Pick<ModelUpdate, 'apiKey' | 'extraHeaders'>): string | null | undefined {
  if (patch.extraHeaders === undefined && patch.apiKey !== null && (!encryptedHeaders || (
    normalizeImageHeaderEndpoint(current.baseUrl) === normalizeImageHeaderEndpoint(target.baseUrl) &&
    allowsStoredHeaders(target)))) return undefined
  const apiKey = patch.apiKey === null ? '' : patch.apiKey || storedModelKey(encryptedKey)
  const next = resolveImageHeaders(target, apiKey, patch.extraHeaders, {
    target: current, headers: storedImageHeaders(current, encryptedHeaders), reusesKey: !patch.apiKey && Boolean(apiKey),
  })
  return encryptImageHeaders(target.baseUrl, next)
}

export function keyForModelUse(model: ModelMetadata, encrypted: unknown, extraHeaders?: Record<string, string>): string {
  const key = storedModelKey(encrypted)
  if (!key && !Object.keys(extraHeaders ?? {}).length && !usesNativeOllama(model.provider, model.baseUrl, model.apiFormat)) throw new ModelCredentialMissingError()
  return key
}

export function modelCatalogEntry(metadata: ModelMetadata, encrypted: unknown, encryptedHeaders?: unknown): ModelCatalogEntry {
  let names: string[] | undefined
  try {
    const extraHeaders = storedImageHeaders(metadata, encryptedHeaders)
    names = extraHeaders ? Object.keys(extraHeaders).sort() : undefined
    const key = keyForModelUse(metadata, encrypted, extraHeaders)
    return bindCatalogScope({ ...metadata, apiKeyHint: key ? '...' + key.slice(-4) : '', extraHeaderNames: names }, encrypted, encryptedHeaders)
  } catch (error) {
    // Only isolate a known credential problem. A broken catalog/database must remain a visible error.
    if (!(error instanceof ModelCredentialError)) throw error
    return { ...metadata, apiKeyHint: '', extraHeaderNames: names, credentialStatus: 'unavailable' }
  }
}

/** The store filters by identity before decrypting; an unavailable selected record must not switch providers. */
export async function findModelForUse(store: Pick<ModelsStore, 'getModels'>, tenantId: string, reference: string | undefined, enabledOnly = false): Promise<ModelForUse | undefined> {
  if (!reference) return undefined
  const matches = await store.getModels(tenantId, { reference, enabledOnly })
  return matches.find(m => m.id === reference && (!enabledOnly || m.isEnabled))
    ?? matches.find(m => m.modelId === reference && (!enabledOnly || m.isEnabled))
}
