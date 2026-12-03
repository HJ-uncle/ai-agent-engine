import { usesNativeOllama } from '../../core/llm-adapter/protocol.js'
import { decrypt, ModelCredentialDecryptionError, ModelCredentialError, ModelCredentialMissingError } from '../../utils/encryption.js'
import type { ModelConfig, ModelsStore } from '../sqlite/models.js'

export type ModelMetadata = Omit<ModelConfig, 'apiKey'>
export type ModelCatalogEntry = ModelMetadata & { apiKeyHint: string; credentialStatus?: 'unavailable' }
export type ModelLookup = { reference: string; enabledOnly?: boolean }

/** Bulk exports preserve the historical empty-key representation for absent or unencrypted values. */
export function storedModelKey(encrypted: unknown): string {
  if (typeof encrypted !== 'string' || !/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]*$/i.test(encrypted)) return ''
  try { return decrypt(encrypted) }
  catch { throw new ModelCredentialDecryptionError() }
}

export function keyForModelUse(model: ModelMetadata, encrypted: unknown): string {
  const key = storedModelKey(encrypted)
  if (!key && !usesNativeOllama(model.provider, model.baseUrl, model.apiFormat)) throw new ModelCredentialMissingError()
  return key
}

export function modelCatalogEntry(metadata: ModelMetadata, encrypted: unknown): ModelCatalogEntry {
  try {
    const key = keyForModelUse(metadata, encrypted)
    return { ...metadata, apiKeyHint: key ? '...' + key.slice(-4) : '' }
  } catch (error) {
    // Only isolate a known credential problem. A broken catalog/database must remain a visible error.
    if (!(error instanceof ModelCredentialError)) throw error
    return { ...metadata, apiKeyHint: '', credentialStatus: 'unavailable' }
  }
}

/** The store filters by identity before decrypting; an unavailable selected record must not switch providers. */
export async function findModelForUse(store: Pick<ModelsStore, 'getModels'>, tenantId: string, reference: string | undefined, enabledOnly = false): Promise<ModelConfig | undefined> {
  if (!reference) return undefined
  const matches = await store.getModels(tenantId, { reference, enabledOnly })
  return matches.find(m => m.id === reference && (!enabledOnly || m.isEnabled))
    ?? matches.find(m => m.modelId === reference && (!enabledOnly || m.isEnabled))
}
