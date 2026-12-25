import { Ajv } from 'ajv'
import { compilePluginSchema } from './schema.js'
import { PluginError } from './types.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const SETTING_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
const ALLOWED_SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean'])
const ALLOWED_PROPERTY_KEYS = new Set([
  'type',
  'title',
  'description',
  'default',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'x-secret',
  'x-hotReload',
  'x-placeholder',
  'x-multiline',
])
const MAX_SETTINGS_FIELDS = 32
const SECRET_PLACEHOLDER_RE = /\$\{secret:([a-zA-Z][a-zA-Z0-9_]{0,63})\}/g

export interface PluginSettingPropertyMeta {
  type: 'string' | 'number' | 'integer' | 'boolean'
  title?: string
  description?: string
  default?: string | number | boolean
  enum?: Array<string | number>
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  'x-secret'?: boolean
  'x-hotReload'?: boolean
  'x-placeholder'?: string
  'x-multiline'?: boolean
}

export interface PluginSettingsSchema {
  type: 'object'
  properties: Record<string, PluginSettingPropertyMeta>
  required?: string[]
  additionalProperties?: false
}

export interface PluginSettingsSnapshot {
  pluginId: string
  revision: number
  settingsVersion: number
  schema: PluginSettingsSchema | null
  values: Record<string, unknown>
  secretKeysConfigured: string[]
}

export interface UpdatePluginSettingsInput {
  expectedSettingsVersion?: number
  mode?: 'patch' | 'replace'
  values?: Record<string, unknown>
  secrets?: Record<string, string>
  clearSecrets?: string[]
}

export interface UpdatePluginSettingsResult extends PluginSettingsSnapshot {
  changedKeys: string[]
  hotReloaded: boolean
  restartedKeys: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function stripExtensionKeywords(schema: PluginSettingsSchema): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {}
  for (const [key, meta] of Object.entries(schema.properties)) {
    if (meta['x-secret']) continue
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(meta)) {
      if (!k.startsWith('x-')) clean[k] = v
    }
    properties[key] = clean
  }
  const required = (schema.required ?? []).filter(key => !schema.properties[key]?.['x-secret'])
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  }
}

export function validatePluginSettingsSchema(raw: unknown): PluginSettingsSchema {
  if (!isPlainObject(raw)) {
    throw new PluginError('PLUGIN_MANIFEST', 'manifest.settingsSchema 必须是 JSON Schema 对象')
  }
  const allowedTopKeys = new Set(['type', 'properties', 'required', 'additionalProperties'])
  for (const key of Object.keys(raw)) {
    if (!allowedTopKeys.has(key)) {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema 不支持顶层字段：${key}`)
    }
  }
  if (raw.type !== 'object') {
    throw new PluginError('PLUGIN_MANIFEST', 'manifest.settingsSchema.type 必须为 "object"')
  }
  if (raw.additionalProperties !== undefined && raw.additionalProperties !== false) {
    throw new PluginError('PLUGIN_MANIFEST', 'manifest.settingsSchema.additionalProperties 只能省略或为 false')
  }
  if (!isPlainObject(raw.properties)) {
    throw new PluginError('PLUGIN_MANIFEST', 'manifest.settingsSchema.properties 必须是对象')
  }
  const entries = Object.entries(raw.properties)
  if (entries.length > MAX_SETTINGS_FIELDS) {
    throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema 字段数量不能超过 ${MAX_SETTINGS_FIELDS}`)
  }

  const normalizedProperties: Record<string, PluginSettingPropertyMeta> = {}
  for (const [key, prop] of entries) {
    if (!SETTING_KEY_RE.test(key) || FORBIDDEN_KEYS.has(key)) {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema 字段名无效：${key}`)
    }
    if (!isPlainObject(prop)) {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key} 必须是对象`)
    }
    for (const propKey of Object.keys(prop)) {
      if (!ALLOWED_PROPERTY_KEYS.has(propKey)) {
        throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key} 包含不支持的属性：${propKey}`)
      }
    }
    if (typeof prop.type !== 'string' || !ALLOWED_SCALAR_TYPES.has(prop.type)) {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key}.type 仅支持 string / number / integer / boolean`)
    }
    if (prop['x-secret'] !== undefined && typeof prop['x-secret'] !== 'boolean') {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key}.x-secret 必须是布尔值`)
    }
    if (prop['x-hotReload'] !== undefined && typeof prop['x-hotReload'] !== 'boolean') {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key}.x-hotReload 必须是布尔值`)
    }
    if (prop['x-multiline'] !== undefined && typeof prop['x-multiline'] !== 'boolean') {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key}.x-multiline 必须是布尔值`)
    }
    if (prop['x-placeholder'] !== undefined && (typeof prop['x-placeholder'] !== 'string' || prop['x-placeholder'].length > 200)) {
      throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key}.x-placeholder 必须是 ≤200 字符的字符串`)
    }
    if (prop['x-secret'] === true) {
      if (prop.type !== 'string') {
        throw new PluginError('PLUGIN_MANIFEST', `敏感配置字段 ${key} 的 type 必须为 "string"`)
      }
      if (prop.default !== undefined) {
        throw new PluginError('PLUGIN_MANIFEST', `敏感配置字段 ${key} 禁止在清单中声明 default 值`)
      }
      if (prop['x-multiline'] === true) {
        throw new PluginError('PLUGIN_MANIFEST', `敏感配置字段 ${key} 禁止启用 x-multiline`)
      }
    }
    if (prop.default !== undefined) {
      const matchesType =
        (prop.type === 'string' && typeof prop.default === 'string')
        || (prop.type === 'boolean' && typeof prop.default === 'boolean')
        || (prop.type === 'number' && typeof prop.default === 'number' && Number.isFinite(prop.default))
        || (prop.type === 'integer' && typeof prop.default === 'number' && Number.isInteger(prop.default))
      if (!matchesType) {
        throw new PluginError('PLUGIN_MANIFEST', `manifest.settingsSchema.properties.${key}.default 类型不匹配`)
      }
    }
    normalizedProperties[key] = prop as unknown as PluginSettingPropertyMeta
  }

  let required: string[] | undefined
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || raw.required.some(item => typeof item !== 'string' || !(item in normalizedProperties))) {
      throw new PluginError('PLUGIN_MANIFEST', 'manifest.settingsSchema.required 只能引用已声明的配置字段')
    }
    required = [...new Set(raw.required)]
  }

  const normalized: PluginSettingsSchema = {
    type: 'object',
    properties: normalizedProperties,
    ...(required?.length ? { required } : {}),
    additionalProperties: false,
  }
  // Enforce bounded JSON Schema subset (no ReDoS / $ref / deep nesting) on standard keywords.
  compilePluginSchema(stripExtensionKeywords(normalized))
  return normalized
}

export function secretSettingKeys(schema: PluginSettingsSchema | null | undefined): Set<string> {
  const keys = new Set<string>()
  if (!schema) return keys
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (prop['x-secret'] === true) keys.add(key)
  }
  return keys
}

export function isPluginSettingHotReloadable(schema: PluginSettingsSchema | null | undefined, key: string): boolean {
  if (!schema) return true
  const prop = schema.properties[key]
  return prop?.['x-hotReload'] !== false
}

/** Strips x-secret keys and fills schema default values for public (non-secret) reads. */
export function applyPluginSettingsDefaults(
  schema: PluginSettingsSchema | null | undefined,
  rawValues: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const source = isPlainObject(rawValues) ? rawValues : {}
  if (!schema) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(source)) {
      if (!FORBIDDEN_KEYS.has(key)) out[key] = value
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (prop['x-secret'] === true) continue
    if (Object.hasOwn(source, key) && source[key] !== undefined) {
      out[key] = source[key]
    } else if (prop.default !== undefined) {
      out[key] = prop.default
    }
  }
  return out
}

export function validatePluginSettingsValues(
  schema: PluginSettingsSchema | null | undefined,
  candidate: Record<string, unknown>,
  options: { partial?: boolean } = {},
): Record<string, unknown> {
  if (!isPlainObject(candidate)) {
    throw new PluginError('PLUGIN_SETTINGS', '插件设置必须为 JSON 对象')
  }
  for (const key of Object.keys(candidate)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new PluginError('PLUGIN_SETTINGS', `插件设置包含保留字段：${key}`)
    }
  }
  if (!schema) return { ...candidate }

  const secrets = secretSettingKeys(schema)
  for (const key of Object.keys(candidate)) {
    if (secrets.has(key)) {
      throw new PluginError('PLUGIN_SECRET_FORBIDDEN', `敏感配置字段 ${key} 不能通过普通设置接口写入`, 403)
    }
  }

  const ajv = new Ajv({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false })
  const baseSchema = stripExtensionKeywords(schema)
  if (options.partial) {
    delete baseSchema.required
  }
  const validate = ajv.compile(baseSchema)
  if (!validate(candidate)) {
    const issue = validate.errors?.[0]
    const where = issue?.instancePath ? `字段 ${issue.instancePath.replace(/^\//, '')}` : '设置值'
    throw new PluginError('PLUGIN_SETTINGS_INVALID', `插件设置校验失败：${where} ${issue?.message ?? '格式无效'}`)
  }
  return { ...candidate }
}

export function computeSettingsDiff(
  schema: PluginSettingsSchema | null | undefined,
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
  touchedSecretKeys: readonly string[] = [],
): { changedKeys: string[]; hotReloaded: boolean; restartedKeys: string[] } {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)])
  const changedKeys: string[] = []
  for (const key of keys) {
    if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
      changedKeys.push(key)
    }
  }
  const restartedKeys = [
    ...changedKeys.filter(key => !isPluginSettingHotReloadable(schema, key)),
    ...touchedSecretKeys.filter(key => !isPluginSettingHotReloadable(schema, key)),
  ]
  const uniqueRestarted = [...new Set(restartedKeys)]
  return {
    changedKeys,
    hotReloaded: uniqueRestarted.length === 0,
    restartedKeys: uniqueRestarted,
  }
}

export function resolveSettingSecretPlaceholders(
  text: string,
  lookup: (key: string) => string | undefined,
): string {
  SECRET_PLACEHOLDER_RE.lastIndex = 0
  return text.replace(SECRET_PLACEHOLDER_RE, (_match, key: string) => {
    const secret = lookup(key)
    if (secret === undefined) {
      throw new PluginError('PLUGIN_SECRET_MISSING', `缺少所需的敏感配置项：${key}，请先在插件设置中填写`, 409)
    }
    return secret
  })
}
