import type { EngineConnection } from './engine.js'

export interface CliModel {
  id: string
  tenantId: string
  provider: string
  modelId: string
  displayName?: string
  isEnabled: boolean
  apiFormat?: string
  baseUrl?: string
  apiKey?: string
  capabilities?: Record<string, unknown>
}

interface ApiEnvelope<T> {
  code?: number
  message?: string
  data?: T
}

interface RuntimeSettings {
  LLM_PRIMARY_MODEL?: unknown
  LLM_PROVIDER?: unknown
}

async function readApi<T>(response: Response): Promise<T> {
  const body = await response.text()
  let parsed: ApiEnvelope<T> | undefined
  try { parsed = JSON.parse(body) as ApiEnvelope<T> } catch { /* handled below */ }
  if (!response.ok || !parsed || parsed.code !== undefined && parsed.code !== 200) {
    const message = parsed?.message || body.slice(0, 500) || `HTTP ${response.status}`
    throw new Error(`引擎请求失败：${message}`)
  }
  if (parsed.data === undefined) throw new Error('引擎返回缺少 data')
  return parsed.data
}

export async function listModels(connection: EngineConnection, tenantId: string): Promise<CliModel[]> {
  const response = await fetch(`${connection.apiUrl}/models`, {
    headers: { ...connection.headers, accept: 'application/json', 'x-aether-tenant-id': tenantId },
  })
  const data = await readApi<CliModel[]>(response)
  return data.filter(model => model.tenantId === undefined || model.tenantId === tenantId)
}

/**
 * Read the engine-level default without requiring a row in the models table.
 *
 * The desktop product can start the engine before a model is added.  The CLI
 * must keep that same lifecycle: model configuration is runtime state, not a
 * prerequisite for binding the HTTP server.  Settings are intentionally
 * limited to the non-secret model identity fields returned by the public
 * settings endpoint.
 */
export async function readRuntimeModel(connection: EngineConnection): Promise<CliModel | undefined> {
  try {
    const response = await fetch(`${connection.apiUrl}/settings`, {
      headers: { ...connection.headers, accept: 'application/json' },
    })
    const settings = await readApi<RuntimeSettings>(response)
    const modelId = typeof settings.LLM_PRIMARY_MODEL === 'string' ? settings.LLM_PRIMARY_MODEL.trim() : ''
    if (!modelId) return undefined
    return {
      id: 'runtime-default',
      tenantId: 'runtime',
      provider: typeof settings.LLM_PROVIDER === 'string' && settings.LLM_PROVIDER.trim() ? settings.LLM_PROVIDER.trim() : 'engine-default',
      modelId,
      displayName: '引擎默认模型',
      isEnabled: true,
    }
  } catch {
    // A protected/older engine may not expose settings to the CLI.  The chat
    // request can still omit model and let the engine resolve its own config.
    return undefined
  }
}

/**
 * Select an enabled database model when one exists.  Returning undefined is
 * deliberate: an empty model table is a valid post-startup configuration
 * state, so callers may continue in setup mode and configure the engine later.
 */
export function chooseModel(models: readonly CliModel[], requested?: string): CliModel | undefined {
  const enabled = models.filter(model => model.isEnabled)
  if (requested) {
    const match = enabled.find(model => model.modelId === requested || model.id === requested)
    if (!match) throw new Error(`未找到已启用模型：${requested}`)
    return match
  }
  return enabled[0]
}

export function publicModel(model: CliModel): Record<string, unknown> {
  return {
    id: model.id,
    tenantId: model.tenantId,
    provider: model.provider,
    modelId: model.modelId,
    displayName: model.displayName,
    isEnabled: model.isEnabled,
    apiFormat: model.apiFormat,
    baseUrl: model.baseUrl,
    capabilities: model.capabilities,
    hasApiKey: Boolean(model.apiKey),
  }
}
