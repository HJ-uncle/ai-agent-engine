import type { ModelCapabilities } from './index.js'

/** Omitted = preserve; null = inherit; false = explicitly disable. */
export type CapabilityOverridePatch = {
  [Key in keyof ModelCapabilities]?: ModelCapabilities[Key] | null
}

const booleanKeys = new Set([
  'vision', 'video', 'audio', 'thinking', 'toolCalling', 'jsonMode', 'search',
  'caching', 'parallelTools', 'streamUsage', 'prefix',
])

export const REASONING_EFFORT_MAX_LENGTH = 64
export const REASONING_EFFORT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/
export const SUPPORTED_REASONING_EFFORTS_MAX_ITEMS = 16
const RESERVED_THINKING_MODE_ALIASES = new Set(['auto', 'off', 'on'])

export function normalizeReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > REASONING_EFFORT_MAX_LENGTH) return undefined
  if (!REASONING_EFFORT_PATTERN.test(trimmed)) return undefined
  if (RESERVED_THINKING_MODE_ALIASES.has(trimmed.toLowerCase())) return undefined
  return trimmed
}

export function isValidReasoningEffort(value: unknown): value is string {
  return normalizeReasoningEffort(value) !== undefined
}

export function isDisableReasoningEffort(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === 'none' || normalized === 'disabled'
}

export function validateSupportedReasoningEfforts(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('supportedReasoningEfforts must be an array of reasoning effort strings or null')
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    const normalized = normalizeReasoningEffort(item)
    if (!normalized) {
      throw new Error('Each supportedReasoningEfforts entry must be 1–64 chars of letters, digits, or . _ : -')
    }
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
    if (result.length > SUPPORTED_REASONING_EFFORTS_MAX_ITEMS) {
      throw new Error(`supportedReasoningEfforts cannot exceed ${SUPPORTED_REASONING_EFFORTS_MAX_ITEMS} items`)
    }
  }
  return result
}

export const CHAT_EXTRA_PARAMS_MAX_KEYS = 32
export const CHAT_EXTRA_PARAMS_MAX_BYTES = 16 * 1024

export const CHAT_EXTRA_PARAMS_FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'api_key',
  'apikey',
  'x-api-key',
  'xi-api-key',
  'model',
  'messages',
  'input',
  'stream',
  'tools',
  'system',
  'instructions',
])

/** Core chat capability keys allowed on imported third-party gateway models. */
export const GATEWAY_CHAT_CAPABILITY_OVERRIDE_KEYS = new Set<keyof ModelCapabilities>([
  'contextWindow',
  'maxOutputTokens',
  'vision',
  'thinking',
  'toolCalling',
  'streamUsage',
  'defaultTemperature',
  'defaultReasoningEffort',
  'supportedReasoningEfforts',
  'ultraReasoningEffort',
  'extraParams',
])

export function validateChatExtraParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('extraParams must be a JSON object or null')
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > CHAT_EXTRA_PARAMS_MAX_KEYS) {
    throw new Error(`extraParams cannot exceed ${CHAT_EXTRA_PARAMS_MAX_KEYS} keys`)
  }
  const sanitized: Record<string, unknown> = {}
  for (const [key, item] of entries) {
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/.test(key)) {
      throw new Error(`Invalid extraParams key: ${key}`)
    }
    if (CHAT_EXTRA_PARAMS_FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new Error(`extraParams cannot override reserved key: ${key}`)
    }
    if (item === undefined) continue
    sanitized[key] = item
  }
  const serialized = JSON.stringify(sanitized)
  if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > CHAT_EXTRA_PARAMS_MAX_BYTES) {
    throw new Error(`extraParams cannot exceed ${CHAT_EXTRA_PARAMS_MAX_BYTES} bytes`)
  }
  return sanitized
}

/** Merge validated chat extraParams onto a provider wire request without clobbering structural keys. */
export function applyChatExtraParams(
  target: Record<string, unknown>,
  extraParams: Record<string, unknown> | undefined,
): void {
  if (!extraParams || typeof extraParams !== 'object' || Array.isArray(extraParams)) return
  for (const [key, value] of Object.entries(extraParams)) {
    if (value === undefined) continue
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/.test(key)) continue
    if (CHAT_EXTRA_PARAMS_FORBIDDEN_KEYS.has(key.toLowerCase())) continue
    target[key] = value
  }
}

export function parseCapabilityOverridePatch(value: unknown): CapabilityOverridePatch | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('capabilityOverrides must be an object or null')
  const normalized: CapabilityOverridePatch = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    if (key === 'contextWindow' || key === 'maxOutputTokens') {
      if (item === null) {
        normalized[key] = null
        continue
      }
      if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
        throw new Error(`${key} must be a positive integer or null`)
      }
      normalized[key] = item
    } else if (key === 'defaultTemperature') {
      if (item === null) {
        normalized.defaultTemperature = null
        continue
      }
      if (typeof item !== 'number' || !Number.isFinite(item) || item < 0 || item > 2) {
        throw new Error('defaultTemperature must be a number between 0 and 2, or null')
      }
      normalized.defaultTemperature = item
    } else if (key === 'defaultReasoningEffort') {
      if (item === null) {
        normalized.defaultReasoningEffort = null
        continue
      }
      const effort = normalizeReasoningEffort(item)
      if (!effort) {
        throw new Error('defaultReasoningEffort must be 1–64 chars of letters, digits, or . _ : -, or null')
      }
      normalized.defaultReasoningEffort = effort
    } else if (key === 'supportedReasoningEfforts') {
      if (item === null) {
        normalized.supportedReasoningEfforts = null
        continue
      }
      const efforts = validateSupportedReasoningEfforts(item)
      normalized.supportedReasoningEfforts = efforts.length > 0 ? efforts : null
    } else if (key === 'ultraReasoningEffort') {
      if (item === null) {
        normalized.ultraReasoningEffort = null
        continue
      }
      // The wire mapping would ignore "ultra" or an off switch here; reject them at the boundary.
      const effort = normalizeReasoningEffort(item)
      if (!effort || effort.toLowerCase() === 'ultra' || isDisableReasoningEffort(effort)) {
        throw new Error('ultraReasoningEffort must be a reasoning effort other than ultra/none/disabled, or null')
      }
      normalized.ultraReasoningEffort = effort
    } else if (key === 'extraParams') {
      if (item === null) {
        normalized.extraParams = null
        continue
      }
      const validated = validateChatExtraParams(item)
      normalized.extraParams = Object.keys(validated).length > 0 ? validated : null
    } else if (booleanKeys.has(key)) {
      if (item !== null && typeof item !== 'boolean') {
        throw new Error(`${key} must be boolean or null`)
      }
      Object.assign(normalized, { [key]: item })
    } else {
      throw new Error(`Unknown capability override: ${key}`)
    }
  }
  return normalized
}

/**
 * Build a SQLite expression that applies a CapabilityOverridePatch atomically.
 *
 * SQLite's RFC 7396 `json_patch` recursively merges nested objects, which would
 * leave deleted keys behind inside `extraParams`. When `extraParams` is set to
 * a new object, clear it inside `json_patch` first and then replace it whole
 * via `json_set`, while still preserving concurrent updates to sibling keys.
 */
export function sqliteCapabilityPatchExpression(patch: CapabilityOverridePatch): { sql: string; args: string[] } {
  const hasReplacementObject = Object.prototype.hasOwnProperty.call(patch, 'extraParams')
    && patch.extraParams !== undefined
    && patch.extraParams !== null
  if (!hasReplacementObject) {
    return {
      sql: "json_patch(COALESCE(capabilities, '{}'), ?)",
      args: [JSON.stringify(patch)],
    }
  }
  const { extraParams, ...rest } = patch
  return {
    sql: "json_set(json_patch(COALESCE(capabilities, '{}'), ?), '$.extraParams', json(?))",
    args: [JSON.stringify({ ...rest, extraParams: null }), JSON.stringify(extraParams)],
  }
}

/** The old write field has the same patch semantics; it cannot be mixed with the explicit field. */
export function capabilityPatchFromInput(input: {
  capabilities?: unknown
  capabilityOverrides?: unknown
}): CapabilityOverridePatch | null | undefined {
  if (input.capabilities !== undefined && input.capabilityOverrides !== undefined) {
    throw new Error('Use capabilityOverrides or capabilities, not both')
  }
  return parseCapabilityOverridePatch(
    input.capabilityOverrides !== undefined ? input.capabilityOverrides : input.capabilities,
  )
}

export function mergeCapabilityOverrides(
  existing: ModelCapabilities | null | undefined,
  patch: CapabilityOverridePatch | null | undefined,
): ModelCapabilities | null {
  if (patch === undefined) return existing ?? null
  if (patch === null) return null
  const next = { ...existing }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (value === null) delete next[key as keyof ModelCapabilities]
    else Object.assign(next, { [key]: value })
  }
  return next
}
