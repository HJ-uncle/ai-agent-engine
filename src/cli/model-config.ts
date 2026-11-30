import type { EngineConnection } from './engine.js'
import type { CliModel } from './models.js'

export type ModelApiFormat = 'auto' | 'openai' | 'anthropic'

export interface ModelConfigInput {
  provider: string
  modelId: string
  apiKey: string
  baseUrl: string
  apiFormat: ModelApiFormat
  displayName?: string
}

export interface ModelPrompt {
  ask(question: string): Promise<string>
  secret(question: string): Promise<string>
  confirm(question: string, defaultValue: boolean): Promise<boolean>
  write(message: string): void
}

interface ApiEnvelope<T> {
  code?: number
  message?: string
  data?: T
}

interface ModelPatch {
  isEnabled?: boolean
}

function modelHeaders(connection: EngineConnection, tenantId: string): Record<string, string> {
  return {
    ...connection.headers,
    accept: 'application/json',
    'content-type': 'application/json',
    'x-aether-tenant-id': tenantId,
  }
}

function redact(value: string, secret?: string): string {
  if (!secret || !value) return value
  return value.split(secret).join('[已隐藏]')
}

async function readApi<T>(response: Response, secret?: string): Promise<T> {
  const body = await response.text()
  let parsed: ApiEnvelope<T> | undefined
  try { parsed = JSON.parse(body) as ApiEnvelope<T> } catch { /* handled below */ }
  if (!response.ok || !parsed || parsed.code !== undefined && parsed.code !== 200) {
    const rawMessage = parsed?.message || body.slice(0, 500) || `HTTP ${response.status}`
    throw new Error(`引擎请求失败：${redact(rawMessage, secret)}`)
  }
  if (parsed.data === undefined) throw new Error('引擎返回缺少 data')
  return parsed.data
}

function normalizeApiFormat(value: string): ModelApiFormat {
  const normalized = value.trim().toLowerCase()
  if (!normalized) return 'auto'
  if (normalized === 'auto' || normalized === 'openai' || normalized === 'anthropic') return normalized
  throw new Error('API 格式只能是 auto、openai 或 anthropic')
}

/** Create a model through the running Engine; credentials never touch SQLite from the CLI. */
export async function createModel(connection: EngineConnection, tenantId: string, input: ModelConfigInput): Promise<CliModel> {
  const response = await fetch(`${connection.apiUrl}/models`, {
    method: 'POST',
    headers: modelHeaders(connection, tenantId),
    body: JSON.stringify({
      provider: input.provider,
      modelId: input.modelId,
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      apiFormat: input.apiFormat,
      ...(input.displayName ? { displayName: input.displayName } : {}),
    }),
  })
  return readApi<CliModel>(response, input.apiKey)
}

/** Enable only the model just created; the Engine remains the sole owner of persisted secrets. */
export async function updateModel(connection: EngineConnection, tenantId: string, id: string, patch: ModelPatch): Promise<CliModel> {
  const response = await fetch(`${connection.apiUrl}/models/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: modelHeaders(connection, tenantId),
    body: JSON.stringify(patch),
  })
  return readApi<CliModel>(response)
}

export async function createAndEnableModel(connection: EngineConnection, tenantId: string, input: ModelConfigInput): Promise<CliModel> {
  const created = await createModel(connection, tenantId, input)
  if (!created.id) throw new Error('引擎创建模型后没有返回模型 ID')
  return updateModel(connection, tenantId, created.id, { isEnabled: true })
}

async function askRequired(prompt: ModelPrompt, question: string): Promise<string> {
  while (true) {
    const value = (await prompt.ask(question)).trim()
    if (value) return value
    prompt.write('不能为空，请重新输入。\n')
  }
}

async function askApiFormat(prompt: ModelPrompt): Promise<ModelApiFormat> {
  while (true) {
    const value = await prompt.ask('API 格式 [auto/openai/anthropic，默认 auto]：')
    try { return normalizeApiFormat(value) } catch (error) {
      prompt.write(`${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
}

/** Collect model settings interactively, without performing any network request. */
export async function collectModelConfig(prompt: ModelPrompt): Promise<ModelConfigInput | undefined> {
  const provider = await askRequired(prompt, '模型提供商（如 deepseek/openai/anthropic/custom）：')
  const modelId = await askRequired(prompt, '模型 ID：')
  const baseUrl = await askRequired(prompt, 'API Base URL（例如 https://api.deepseek.com/v1）：')

  let apiKey = ''
  while (apiKey.length < 16) {
    apiKey = (await prompt.secret('API Key（输入时不回显）：')).trim()
    if (apiKey.length < 16) prompt.write('API Key 至少需要 16 个字符，请重新输入。\n')
  }

  const apiFormat = await askApiFormat(prompt)
  const displayName = (await prompt.ask('显示名称（可选，直接回车跳过）：')).trim()
  const enabled = await prompt.confirm('创建后立即启用这个模型？[Y/n]：', true)
  if (!enabled) return undefined

  return {
    provider,
    modelId,
    apiKey,
    baseUrl,
    apiFormat,
    ...(displayName ? { displayName } : {}),
  }
}

/** Collect, persist, and enable one model through the Engine's public HTTP API. */
export async function configureModel(
  connection: EngineConnection,
  tenantId: string,
  prompt: ModelPrompt,
): Promise<CliModel | undefined> {
  const input = await collectModelConfig(prompt)
  if (!input) return undefined
  return createAndEnableModel(connection, tenantId, input)
}
