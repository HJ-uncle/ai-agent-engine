import { checkedImageHostModel, modelKindOf, type ModelKind } from '../model-kind.js'
import { checkedMediaConfig, type MediaModelConfig } from '../media-models.js'
import { imageHeaderLimit, requestHeaderName, requestHeaderValue } from '../image-generation/request-headers.js'
import { parseCapabilityOverridePatch } from '../model-capabilities/overrides.js'

export const MODEL_GATEWAY_FILE_LIMIT_BYTES = 512 * 1024
export const MODEL_GATEWAY_LIMIT = 32
export const MODELS_PER_GATEWAY_LIMIT = 200
export const IMPORTED_MODELS_LIMIT = 1000
export const MODEL_GATEWAY_SCHEMA_VERSION = 1

export type ModelGatewayApiFormat = 'openai-responses' | 'openai' | 'anthropic'
export type ModelGatewayAuthType = 'bearer' | 'api-key' | 'none'

export interface ModelGatewayDocument {
  kind: 'aether-model-gateways'
  schemaVersion: 1
  gateways: ModelGatewayInput[]
}

export interface ModelGatewayInput {
  key: string
  name: string
  apiFormat: ModelGatewayApiFormat
  baseUrl: string
  /** Explicit, per-connection consent for a trusted desktop-owned engine. */
  allowInsecureHttp?: boolean
  auth: {
    type: ModelGatewayAuthType
    requiredHeaders?: string[]
  }
  models: Array<{
    modelId: string
    modelKind?: ModelKind
    imageHostModel?: string | null
    mediaConfig?: MediaModelConfig
    displayName?: string
    /** Explicit token capacity; omission preserves an existing model's overrides. */
    contextWindow?: number
    maxOutputTokens?: number
    capabilities?: {
      vision?: boolean
      thinking?: boolean
      toolCalling?: boolean
      streamUsage?: boolean
    }
    defaultTemperature?: number
    defaultReasoningEffort?: string
    supportedReasoningEfforts?: string[]
    ultraReasoningEffort?: string
    extraParams?: Record<string, unknown>
  }>
}

export interface ModelGatewaySecrets {
  apiKey?: string
  extraHeaders?: Record<string, string>
}

export function redactGatewayApiKey(text: string, apiKey?: string): string {
  if (!apiKey) return text
  const values = new Set([apiKey, apiKey.trim()])
  for (const value of values) {
    if (!value) continue
    const escaped = JSON.stringify(value).slice(1, -1)
    if (escaped !== value) text = text.replaceAll(escaped, '[redacted]')
    text = text.replaceAll(value, '[redacted]')
  }
  return text
}

export interface ModelGateway extends Omit<ModelGatewayInput, 'models'> {
  id: string
  tenantId: string
  revision: number
  hasApiKey: boolean
  configuredHeaders: string[]
}

export interface ModelGatewayImportSummary {
  gatewayId: string
  gatewayKey: string
  revision: number
  created: Array<{ id: string; modelId: string }>
  existing: Array<{ id: string; modelId: string }>
  tombstoned: Array<{ id: string; modelId: string }>
}

export class ModelGatewayError extends Error {
  constructor(readonly code: 'INVALID_GATEWAY_CONFIG' | 'DUPLICATE_GATEWAY_KEY' | 'MODEL_GATEWAY_KEY_CONFLICT' | 'MODEL_GATEWAY_UNSUPPORTED' | 'MODEL_GATEWAY_NOT_FOUND', message: string, readonly path?: string) {
    super(path ? `${path}：${message}` : message)
    this.name = 'ModelGatewayError'
  }
}

const formats = new Set<ModelGatewayApiFormat>(['openai-responses', 'openai', 'anthropic'])
const authTypes = new Set<ModelGatewayAuthType>(['bearer', 'api-key', 'none'])
const objectKeys = {
  root: ['kind', 'schemaVersion', 'gateways'],
  gateway: ['key', 'name', 'apiFormat', 'baseUrl', 'allowInsecureHttp', 'auth', 'models'],
  auth: ['type', 'requiredHeaders'],
  model: ['modelId', 'displayName', 'modelKind', 'imageHostModel', 'mediaConfig', 'contextWindow', 'maxOutputTokens', 'capabilities', 'defaultTemperature', 'defaultReasoningEffort', 'supportedReasoningEfforts', 'ultraReasoningEffort', 'extraParams'],
  modelCapabilities: ['vision', 'thinking', 'toolCalling', 'streamUsage'],
}

function object(value: unknown, allowed: string[], path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '必须是对象。', path)
  const source = value as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `不支持字段「${key}」，请检查配置版本或拼写。`, path)
  }
  return source
}

function text(value: unknown, path: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `必须是 1–${limit} 个字符，不能包含控制字符。`, path)
  }
  return value.trim()
}

export function normalizeGatewayBaseUrl(value: unknown, path = 'baseUrl', allowInsecureHttp = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '必须是 HTTPS API 前缀，最长 2048 字符。', path)
  let url: URL
  try { url = new URL(value) } catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '必须是有效的 HTTPS 地址。', path) }
  if (url.protocol !== 'https:' && !(allowInsecureHttp && url.protocol === 'http:')) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '必须使用 HTTPS；可信本机引擎接入内网网关时，请显式设置 allowInsecureHttp 并确认内网地址。', path)
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '不能包含用户名、密码、查询或片段。', path)
  if (!/^[a-z0-9.-]+$/i.test(url.hostname) || url.pathname.includes('//') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(url.pathname) || url.pathname.includes('\\')) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '地址或路径格式无效。', path)
  }
  if (/(?:^|\/)responses\/?$/i.test(url.pathname)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '请填写 API 前缀，不要填写完整的 /responses 调用端点。', path)
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

export function normalizeGateway(value: unknown, index = 0): ModelGatewayInput {
  const path = `gateways[${index}]`
  const source = object(value, objectKeys.gateway, path)
  if (typeof source.key !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.key) || source.key.length > 64) {
    throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '网关标识须为 1–64 个小写字母、数字或单连字符，不能以连字符开头或结尾。', `${path}.key`)
  }
  const name = text(source.name, `${path}.name`, 64)
  if (source.allowInsecureHttp !== undefined && source.allowInsecureHttp !== true) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '明文内网连接须显式设置 allowInsecureHttp: true。', `${path}.allowInsecureHttp`)
  if (typeof source.apiFormat !== 'string' || !formats.has(source.apiFormat as ModelGatewayApiFormat)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '协议须明确选择 openai-responses、openai 或 anthropic，不能自动切换。', `${path}.apiFormat`)
  const auth = object(source.auth, objectKeys.auth, `${path}.auth`)
  if (typeof auth.type !== 'string' || !authTypes.has(auth.type as ModelGatewayAuthType)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '鉴权方式须为 bearer、api-key 或 none。', `${path}.auth.type`)
  if (auth.type === 'api-key' && source.apiFormat !== 'anthropic') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'api-key 鉴权只适用于 anthropic 协议。', `${path}.auth.type`)
  if (auth.type !== 'api-key' && source.apiFormat === 'anthropic') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'anthropic 协议请使用 api-key 鉴权。', `${path}.auth.type`)
  if (source.apiFormat === 'openai-responses' && auth.type !== 'bearer') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'openai-responses 首版使用 bearer 鉴权。', `${path}.auth.type`)
  const headers = auth.requiredHeaders ?? []
  if (!Array.isArray(headers) || headers.length > imageHeaderLimit) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '最多声明 16 个请求头名称。', `${path}.auth.requiredHeaders`)
  const headerSet = new Set<string>()
  for (const header of headers) {
    let normalized: string
    // 保留头黑名单已移除：所有协议统一只做键名格式校验，鉴权头由用户显式配置时优先生效。
    try { normalized = requestHeaderName(header) }
    catch (error) { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', (error as Error).message, `${path}.auth.requiredHeaders`) }
    if (headerSet.has(normalized)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '请求头名称不能重复（不区分大小写）。', `${path}.auth.requiredHeaders`)
    headerSet.add(normalized)
  }
  if (!Array.isArray(source.models) || source.models.length > MODELS_PER_GATEWAY_LIMIT) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `必须是包含最多 ${MODELS_PER_GATEWAY_LIMIT} 个模型的数组。`, `${path}.models`)
  const modelSet = new Set<string>()
  const models = source.models.map((entry, modelIndex): ModelGatewayInput['models'][number] => {
    const model = object(entry, objectKeys.model, `${path}.models[${modelIndex}]`)
    const modelId = text(model.modelId, `${path}.models[${modelIndex}].modelId`, 256)
    if (/\s/.test(modelId)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '模型 ID 不能包含空白字符。', `${path}.models[${modelIndex}].modelId`)
    if (modelSet.has(modelId)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '与同一网关下其他模型重复。', `${path}.models[${modelIndex}].modelId`)
    modelSet.add(modelId)
    if (model.displayName !== undefined && (typeof model.displayName !== 'string' || !model.displayName.trim() || model.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(model.displayName))) {
      throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '填写时须为 1–128 个字符，不能包含控制字符。', `${path}.models[${modelIndex}].displayName`)
    }
    if (model.modelKind !== undefined && model.modelKind !== 'image' && model.modelKind !== 'chat' && model.modelKind !== 'video' && model.modelKind !== 'audio') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '模型用途必须是 chat、image、video 或 audio。', `${path}.models[${modelIndex}].modelKind`)
    if (Object.hasOwn(model, 'contextWindow')) {
      try {
        if (model.contextWindow === null) throw new Error('Import requires a numeric token capacity')
        parseCapabilityOverridePatch({ contextWindow: model.contextWindow })
      }
      catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '上下文窗口必须是 token 安全整数且大于 0。', `${path}.models[${modelIndex}].contextWindow`) }
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置上下文窗口。', `${path}.models[${modelIndex}].contextWindow`)
    }
    if (Object.hasOwn(model, 'maxOutputTokens')) {
      try {
        if (model.maxOutputTokens === null) throw new Error('Import requires a numeric output token limit')
        parseCapabilityOverridePatch({ maxOutputTokens: model.maxOutputTokens })
      }
      catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '单次最大输出必须是 token 安全整数且大于 0。', `${path}.models[${modelIndex}].maxOutputTokens`) }
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置单次最大输出。', `${path}.models[${modelIndex}].maxOutputTokens`)
    }
    let modelCapabilities: { vision?: boolean; thinking?: boolean; toolCalling?: boolean; streamUsage?: boolean } | undefined
    if (Object.hasOwn(model, 'capabilities')) {
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置能力开关。', `${path}.models[${modelIndex}].capabilities`)
      const rawCaps = object(model.capabilities, objectKeys.modelCapabilities, `${path}.models[${modelIndex}].capabilities`)
      const parsedCaps: { vision?: boolean; thinking?: boolean; toolCalling?: boolean; streamUsage?: boolean } = {}
      for (const capKey of objectKeys.modelCapabilities as Array<'vision' | 'thinking' | 'toolCalling' | 'streamUsage'>) {
        if (!Object.hasOwn(rawCaps, capKey)) continue
        if (typeof rawCaps[capKey] !== 'boolean') {
          throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `${capKey} 必须是布尔值。`, `${path}.models[${modelIndex}].capabilities.${capKey}`)
        }
        parsedCaps[capKey] = rawCaps[capKey] as boolean
      }
      if (Object.keys(parsedCaps).length) modelCapabilities = parsedCaps
    }
    if (Object.hasOwn(model, 'defaultTemperature')) {
      try {
        if (model.defaultTemperature === null) throw new Error('Import requires a numeric temperature')
        parseCapabilityOverridePatch({ defaultTemperature: model.defaultTemperature })
      }
      catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '默认温度必须是 0 到 2 之间的数字。', `${path}.models[${modelIndex}].defaultTemperature`) }
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置默认温度。', `${path}.models[${modelIndex}].defaultTemperature`)
    }
    let defaultReasoningEffort: string | undefined
    if (Object.hasOwn(model, 'defaultReasoningEffort')) {
      try {
        if (model.defaultReasoningEffort === null) throw new Error('Import requires a reasoning effort value')
        const parsed = parseCapabilityOverridePatch({ defaultReasoningEffort: model.defaultReasoningEffort })
        if (parsed?.defaultReasoningEffort) defaultReasoningEffort = parsed.defaultReasoningEffort
      }
      catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '默认推理强度须为 1–64 个字母、数字或 . _ : - 字符。', `${path}.models[${modelIndex}].defaultReasoningEffort`) }
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置默认推理强度。', `${path}.models[${modelIndex}].defaultReasoningEffort`)
    }
    let supportedReasoningEfforts: string[] | undefined
    if (Object.hasOwn(model, 'supportedReasoningEfforts')) {
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置可选推理档位。', `${path}.models[${modelIndex}].supportedReasoningEfforts`)
      try {
        if (model.supportedReasoningEfforts === null) throw new Error('Import requires a supportedReasoningEfforts array')
        const parsed = parseCapabilityOverridePatch({ supportedReasoningEfforts: model.supportedReasoningEfforts })
        if (parsed?.supportedReasoningEfforts) supportedReasoningEfforts = parsed.supportedReasoningEfforts
      }
      catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '可选推理档位须为最多 16 项的合法档位数组（每项 1–64 个字母、数字或 . _ : - 字符）。', `${path}.models[${modelIndex}].supportedReasoningEfforts`) }
    }
    let ultraReasoningEffort: string | undefined
    if (Object.hasOwn(model, 'ultraReasoningEffort')) {
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置 ultra 对应的推理档位。', `${path}.models[${modelIndex}].ultraReasoningEffort`)
      try {
        if (model.ultraReasoningEffort === null) throw new Error('Import requires an ultraReasoningEffort value')
        const parsed = parseCapabilityOverridePatch({ ultraReasoningEffort: model.ultraReasoningEffort })
        if (parsed?.ultraReasoningEffort) ultraReasoningEffort = parsed.ultraReasoningEffort
      }
      catch { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'ultra 对应的推理档位须为 1–64 个字母、数字或 . _ : - 字符，且不能是 ultra、none 或 disabled。', `${path}.models[${modelIndex}].ultraReasoningEffort`) }
    }
    let extraParams: Record<string, unknown> | undefined
    if (Object.hasOwn(model, 'extraParams')) {
      if (modelKindOf({ modelId, modelKind: model.modelKind }) !== 'chat') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有 chat 模型可以设置额外请求参数。', `${path}.models[${modelIndex}].extraParams`)
      try {
        if (model.extraParams === null) throw new Error('Import requires an extraParams object')
        const parsed = parseCapabilityOverridePatch({ extraParams: model.extraParams })
        if (parsed?.extraParams) extraParams = parsed.extraParams
      }
      catch (error) { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', error instanceof Error ? error.message : '额外请求参数无效。', `${path}.models[${modelIndex}].extraParams`) }
    }
    let imageHostModel: string | null | undefined
    try { imageHostModel = checkedImageHostModel({ modelId, modelKind: model.modelKind }, model.imageHostModel) }
    catch (error) { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', error instanceof Error ? error.message : '调用模型无效。', `${path}.models[${modelIndex}].imageHostModel`) }
    let mediaConfig: MediaModelConfig | undefined
    if (Object.hasOwn(model, 'mediaConfig')) {
      if (modelKindOf({ modelId, modelKind: model.modelKind }) === 'chat') {
        throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '只有图像、视频或音频模型可以设置媒体默认参数。', `${path}.models[${modelIndex}].mediaConfig`)
      }
      try {
        if (model.mediaConfig === null) throw new Error('Import requires a mediaConfig object')
        mediaConfig = checkedMediaConfig({ modelId, modelKind: model.modelKind }, model.mediaConfig) ?? undefined
      } catch (error) {
        throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', error instanceof Error ? error.message : '媒体默认参数无效。', `${path}.models[${modelIndex}].mediaConfig`)
      }
    }
    return {
      modelId,
      ...(imageHostModel !== undefined ? { imageHostModel } : {}),
      ...(mediaConfig ? { mediaConfig } : {}),
      ...(model.modelKind ? { modelKind: model.modelKind } : {}),
      ...(model.displayName !== undefined ? { displayName: model.displayName.trim() } : {}),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow as number } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens as number } : {}),
      ...(modelCapabilities ? { capabilities: modelCapabilities } : {}),
      ...(model.defaultTemperature !== undefined ? { defaultTemperature: model.defaultTemperature as number } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts } : {}),
      ...(ultraReasoningEffort !== undefined ? { ultraReasoningEffort } : {}),
      ...(extraParams ? { extraParams } : {}),
    }
  })
  return { key: source.key, name, apiFormat: source.apiFormat as ModelGatewayApiFormat, baseUrl: normalizeGatewayBaseUrl(source.baseUrl, `${path}.baseUrl`, source.allowInsecureHttp === true),
    ...(source.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    auth: { type: auth.type as ModelGatewayAuthType, ...(headers.length ? { requiredHeaders: [...headerSet].sort() } : {}) }, models }
}

export function isImagesOnlyGateway(gateway: ModelGatewayInput): boolean {
  return gateway.apiFormat !== 'openai-responses' && gateway.models.length > 0
    && gateway.models.every(model => modelKindOf(model) === 'image' && !model.imageHostModel)
}

export function parseModelGatewayDocument(value: unknown): ModelGatewayDocument {
  const root = object(value, objectKeys.root, '配置文件')
  if (root.kind !== 'aether-model-gateways') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'kind 必须是 aether-model-gateways。CC Switch 目录请使用模型目录导入入口。', 'kind')
  if (root.schemaVersion !== 1 || !Number.isInteger(root.schemaVersion)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `仅支持版本 ${MODEL_GATEWAY_SCHEMA_VERSION}，请升级客户端或使用对应版本的配置。`, 'schemaVersion')
  if (!Array.isArray(root.gateways) || !root.gateways.length || root.gateways.length > MODEL_GATEWAY_LIMIT) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `须包含 1–${MODEL_GATEWAY_LIMIT} 个网关。`, 'gateways')
  const gateways = root.gateways.map((entry, index) => normalizeGateway(entry, index))
  if (gateways.reduce((count, gateway) => count + gateway.models.length, 0) > IMPORTED_MODELS_LIMIT) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', `最多包含 ${IMPORTED_MODELS_LIMIT} 个模型。`, 'gateways')
  const seen = new Map<string, number>()
  gateways.forEach((gateway, index) => {
    const previous = seen.get(gateway.key)
    if (previous !== undefined) throw new ModelGatewayError('DUPLICATE_GATEWAY_KEY', `网关标识 ${gateway.key} 在第 ${previous + 1} 和第 ${index + 1} 项重复。请合并这两条配置，或为其中一条使用不同标识。`, 'gateways')
    seen.set(gateway.key, index)
  })
  return { kind: 'aether-model-gateways', schemaVersion: 1, gateways }
}

/** A matching key may add models, but can never redirect an existing credential. */
export function assertMatchingGateway(previous: ModelGatewayInput, next: ModelGatewayInput): void {
  const normalizedPrevious = normalizeGateway(previous)
  if (normalizedPrevious.baseUrl !== next.baseUrl || normalizedPrevious.apiFormat !== next.apiFormat || normalizedPrevious.auth.type !== next.auth.type
    || Boolean(normalizedPrevious.allowInsecureHttp) !== Boolean(next.allowInsecureHttp)
    || (next.apiFormat === 'openai-responses' && JSON.stringify(normalizedPrevious.auth.requiredHeaders ?? []) !== JSON.stringify(next.auth.requiredHeaders ?? []))) {
    throw new ModelGatewayError('MODEL_GATEWAY_KEY_CONFLICT', `网关标识 ${next.key} 已存在，但 API 地址、协议或鉴权方式与已保存配置不同。原配置未更改，已有凭据不会发往新地址。若要接入新网关，请使用不同的 key；若要补充原网关的模型，请保持连接配置一致。`, 'gateways.key')
  }
}

export function validateGatewaySecrets(input: ModelGatewayInput, secrets?: ModelGatewaySecrets, preserveApiKey = false): ModelGatewaySecrets {
  const result: ModelGatewaySecrets = {}
  if (secrets?.apiKey !== undefined) {
    if (typeof secrets.apiKey !== 'string' || !secrets.apiKey.trim() ||
      (preserveApiKey ? secrets.apiKey : secrets.apiKey.trim()).length > 4096 || /[\r\n\u0000]/.test(secrets.apiKey)) {
      throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', 'API Key 须为 1–4096 个字符，不能含换行。', 'credentials.apiKey')
    }
    if (input.auth.type === 'none') throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '无鉴权网关不需要 API Key。', 'credentials.apiKey')
    result.apiKey = preserveApiKey ? secrets.apiKey : secrets.apiKey.trim()
  }
  if (secrets?.extraHeaders !== undefined) {
    if (!secrets.extraHeaders || typeof secrets.extraHeaders !== 'object' || Array.isArray(secrets.extraHeaders)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '附加请求头格式无效。', 'credentials.extraHeaders')
    const expected = new Set(input.auth.requiredHeaders ?? [])
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(secrets.extraHeaders)) {
      const key = name.toLowerCase()
      if (!expected.has(key)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '附加头未在配置中声明。', 'credentials.extraHeaders')
      if (Object.hasOwn(headers, key)) throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '请求头名称不能重复（不区分大小写）。', 'credentials.extraHeaders')
      if (input.apiFormat === 'openai-responses') {
        if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
          throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', '附加头的值无效。', 'credentials.extraHeaders')
        }
        headers[key] = value
      } else {
        try { headers[key] = requestHeaderValue(value) }
        catch (error) { throw new ModelGatewayError('INVALID_GATEWAY_CONFIG', (error as Error).message, 'credentials.extraHeaders') }
      }
    }
    if (Object.keys(headers).length) result.extraHeaders = headers
  }
  return result
}
