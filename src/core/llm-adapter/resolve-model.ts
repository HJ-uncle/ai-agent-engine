import { ModelsStore } from '../../storage/sqlite/models.js'
import { readCatalogSnapshot, type CatalogSnapshot } from '../../storage/models/capability-discovery.js'
import type { CatalogCapabilities } from '../model-capabilities/discovery.js'
import { findModelForUse } from '../../storage/models/credential-view.js'
import { loadDbCapabilityOverrides, resolveCapabilities, type ModelCapabilities } from '../model-capabilities/index.js'
import { createLLMAdapter, resolveAdapterOptionsWithDbConfig, type CreateAdapterOptions } from './factory.js'
import type { LLMAdapter } from './types.js'
import { resolveThinkingFamily } from './thinking-family.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../storage/models/model-gateways.js'
import { modelKindOf } from '../model-kind.js'
import { hasConfiguredContextWindow } from '../context-budget.js'

/** This object holds credentials by memory reference. Never put it in history, events or logs. */
export interface ResolvedModelConfig extends CreateAdapterOptions {
  readonly model: string
  /** 内存中的连接身份，用于区分「跟随父连接」与真正切换连接；不进入模型请求。 */
  readonly connectionId?: string
  readonly provider: string
  readonly capabilities: ModelCapabilities
  readonly discoveredCapabilities?: CatalogCapabilities
  readonly contextWindowConfigured?: boolean
  readonly reasoningEffort?: string
  readonly thinkingEnabled?: boolean
  readonly thinkingConfig?: Record<string, unknown> | null
  readonly responseThinkingField?: string | null
}

export interface ResolveModelOptions {
  tenantId: string
  model?: string
  parent?: ResolvedModelConfig
  catalogSnapshot?: CatalogSnapshot
  overrides?: CreateAdapterOptions & {
    reasoningEffort?: string
    thinkingEnabled?: boolean
    thinkingConfig?: Record<string, unknown> | null
    responseThinkingField?: string | null
  }
}

export async function resolveModelConfig({ tenantId, model, parent, overrides, catalogSnapshot }: ResolveModelOptions): Promise<ResolvedModelConfig> {
  const requested = model?.trim() || overrides?.model || parent?.model
  // A child may address the same connection by its ID or upstream model name.
  // Thinking overrides derive a new in-memory config; neither needs the credential store.
  if (parent && (!requested || requested === parent.connectionId || requested === parent.model)
    && (!overrides?.model || overrides.model === requested)
    && (['apiKey', 'baseUrl', 'provider', 'apiFormat', 'extraHeaders', 'deepseek', 'qwen'] as const)
      .every(key => overrides?.[key] === undefined)) {
    if (!overrides) return parent
    const capabilities = overrides.capabilities ? resolveCapabilities({
      model: parent.model, provider: parent.provider, baseUrl: parent.baseUrl, apiFormat: parent.apiFormat,
      dbOverrides: parent.capabilities, overrides: overrides.capabilities, discovered: parent.discoveredCapabilities,
    }) : parent.capabilities
    const contextWindowConfigured = parent.contextWindowConfigured || hasConfiguredContextWindow(overrides.capabilities)
    const thinkingEnabled = overrides.thinkingEnabled ?? parent.thinkingEnabled
    const reasoningEffort = thinkingEnabled === false || !capabilities.thinking
      ? undefined
      : overrides.reasoningEffort ?? parent.reasoningEffort ?? capabilities.defaultReasoningEffort
    const deepseek = resolveThinkingFamily(parent.model, parent.provider, parent.baseUrl) === 'deepseek'
    return Object.freeze({
      ...parent, capabilities, contextWindowConfigured, thinkingEnabled, reasoningEffort,
      thinkingConfig: thinkingEnabled === false ? null : overrides.thinkingConfig !== undefined ? overrides.thinkingConfig
        : overrides.reasoningEffort !== undefined && deepseek ? { reasoning_effort: reasoningEffort } : parent.thinkingConfig,
      responseThinkingField: thinkingEnabled === false ? null : overrides.responseThinkingField !== undefined
        ? overrides.responseThinkingField : parent.responseThinkingField,
    })
  }
  // A changed model gets its own connection/capability resolution, never the parent's credentials.
  const store = new ModelsStore()
  // Gateway models require an exact config ID. A bare upstream name never
  // resolves to a gateway, so legacy conversations cannot switch targets.
  const gatewayStore = new ModelGatewayStore()
  const gatewayRecord = requested ? await gatewayStore.getModelById(requested, tenantId) : null
  if (gatewayRecord && !gatewayRecord.isEnabled) throw new Error('该网关模型未启用，请先启用后重试。')
  const record = gatewayRecord ? undefined : await findModelForUse(store, tenantId, requested, true)
  const selected = gatewayRecord ?? record
  if (selected) {
    const selectedKind = modelKindOf(selected)
    if (selectedKind === 'video' || selectedKind === 'audio') {
      throw new Error(`此${selectedKind === 'video' ? '视频' : '音频'}模型不能用于对话请求，请选择对话模型。`)
    }
  }
  if ((gatewayRecord && gatewayRecord.apiFormat !== 'openai-responses' && modelKindOf(gatewayRecord) === 'image')
    || (record && modelKindOf(record) === 'image' && record.extraHeaders)) {
    throw new Error('此 Images API 连接不能用于聊天请求，请选择对话模型。')
  }
  const credential = gatewayRecord ? await resolveModelGatewayCredential(gatewayStore.store, gatewayRecord) : undefined
  const resolved = gatewayRecord ? {
    model: gatewayRecord.modelId, provider: gatewayRecord.provider, apiKey: credential?.apiKey, baseUrl: gatewayRecord.baseUrl,
    apiFormat: gatewayRecord.apiFormat, capabilities: overrides?.capabilities, extraHeaders: credential?.extraHeaders,
  } : await resolveAdapterOptionsWithDbConfig({
    model: record?.modelId ?? requested,
    ...overrides,
    // Optional request fields must not erase a saved connection and fall through to another provider.
    provider: overrides?.provider ?? record?.provider,
    apiKey: overrides?.apiKey ?? record?.apiKey,
    baseUrl: overrides?.baseUrl ?? record?.baseUrl,
    apiFormat: overrides?.apiFormat ?? record?.apiFormat,
    extraHeaders: overrides?.extraHeaders ?? record?.extraHeaders,
  })
  const resolvedModel = resolved.model ?? requested ?? 'gpt-4o-mini'
  const provider = resolved.provider ?? 'openai'
  const dbOverrides = gatewayRecord?.capabilities ?? record?.capabilities ?? await loadDbCapabilityOverrides(resolvedModel)
  const discovered = (await readCatalogSnapshot(selected, resolved, catalogSnapshot))?.facts
  const contextWindowConfigured = hasConfiguredContextWindow(overrides?.capabilities) || hasConfiguredContextWindow(dbOverrides)
  const capabilities = resolveCapabilities({
    model: resolvedModel, provider, baseUrl: resolved.baseUrl, apiFormat: resolved.apiFormat,
    dbOverrides, discovered,
    overrides: overrides?.capabilities,
  })
  // Preserve intent across model changes without copying another provider's wire parameters.
  const thinkingEnabled = overrides?.thinkingEnabled ?? parent?.thinkingEnabled
  const reasoningEffort = thinkingEnabled === false || !capabilities.thinking
    ? undefined
    : overrides?.reasoningEffort ?? parent?.reasoningEffort ?? capabilities.defaultReasoningEffort
  const whitelist = capabilities.thinking ? (await store.getWhitelists()).find(value => value.modelId === resolvedModel && value.thinkingMode) : undefined
  return Object.freeze({
    ...(discovered ? { discoveredCapabilities: discovered } : {}),
    ...resolved, model: resolvedModel, connectionId: selected?.id, provider, capabilities, contextWindowConfigured, thinkingEnabled, reasoningEffort,
    thinkingConfig: thinkingEnabled === false ? null : overrides?.thinkingConfig !== undefined ? overrides.thinkingConfig : (reasoningEffort && resolveThinkingFamily(resolvedModel, provider, resolved.baseUrl) === 'deepseek' ? { reasoning_effort: reasoningEffort } : whitelist?.thinkingConfig),
    responseThinkingField: thinkingEnabled === false ? null : overrides?.responseThinkingField !== undefined ? overrides.responseThinkingField : whitelist?.responseThinkingField,
  })
}

export function createAdapterFromResolved(config: ResolvedModelConfig): LLMAdapter {
  return createLLMAdapter(config)
}
