import { systemConfigStore } from '../storage/sqlite/system-config.js'
import { recordAudit } from './audit-log.js'

export interface GuardianConfig {
  enabled: boolean
  maxAutoApproveRisk: 'low'
  modelKey: string | null
  timeoutMs: number
}

export type GuardianFallbackCode =
  | 'timeout'
  | 'no_model'
  | 'invalid_output'
  | 'provider_error'
  | 'risk_threshold_exceeded'

export interface GuardianDecisionMeta {
  decision: 'approve' | 'escalate'
  riskLevel: 'low' | 'medium' | 'high' | 'unknown'
  reason: string
  modelKey?: string
  durationMs: number
  fallback?: boolean
  fallbackCode?: GuardianFallbackCode
  reviewedAt: number
}

export const GUARDIAN_CONFIG_KEY = 'SECURITY_GUARDIAN_CONFIG'
export const GUARDIAN_TIMEOUT_MIN_MS = 2000
export const GUARDIAN_TIMEOUT_MAX_MS = 15000

export const DEFAULT_GUARDIAN_CONFIG: Readonly<GuardianConfig> = Object.freeze({
  enabled: false,
  maxAutoApproveRisk: 'low',
  modelKey: null,
  timeoutMs: 8000,
})

export class GuardianConfigValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GuardianConfigValidationError'
  }
}

let cachedConfig: GuardianConfig | null = null

export function resetGuardianConfigCache(): void {
  cachedConfig = null
}

function cloneConfig(config: GuardianConfig): GuardianConfig {
  return {
    enabled: config.enabled,
    maxAutoApproveRisk: 'low',
    modelKey: config.modelKey,
    timeoutMs: config.timeoutMs,
  }
}

/** Strict validation for API / programmatic updates. Rejects invalid fields instead of silently coercing. */
export function validateGuardianConfigUpdate(
  input: unknown,
  base: GuardianConfig = DEFAULT_GUARDIAN_CONFIG,
): GuardianConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new GuardianConfigValidationError('Guardian config payload must be a JSON object')
  }
  const raw = input as Record<string, unknown>
  const next: GuardianConfig = cloneConfig(base)

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new GuardianConfigValidationError('enabled must be a boolean')
    }
    next.enabled = raw.enabled
  }

  if (raw.maxAutoApproveRisk !== undefined) {
    if (raw.maxAutoApproveRisk !== 'low') {
      throw new GuardianConfigValidationError("maxAutoApproveRisk must be 'low'")
    }
    next.maxAutoApproveRisk = 'low'
  }

  if (raw.modelKey !== undefined) {
    if (raw.modelKey === null) {
      next.modelKey = null
    } else if (typeof raw.modelKey === 'string') {
      const trimmed = raw.modelKey.trim()
      next.modelKey = trimmed.length > 0 ? trimmed : null
    } else {
      throw new GuardianConfigValidationError('modelKey must be a string or null')
    }
  }

  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== 'number'
      || !Number.isFinite(raw.timeoutMs)
      || !Number.isInteger(raw.timeoutMs)
      || raw.timeoutMs < GUARDIAN_TIMEOUT_MIN_MS
      || raw.timeoutMs > GUARDIAN_TIMEOUT_MAX_MS
    ) {
      throw new GuardianConfigValidationError(
        `timeoutMs must be an integer between ${GUARDIAN_TIMEOUT_MIN_MS} and ${GUARDIAN_TIMEOUT_MAX_MS}`,
      )
    }
    next.timeoutMs = raw.timeoutMs
  }

  return next
}

function normalizeStoredConfig(raw: unknown): GuardianConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneConfig(DEFAULT_GUARDIAN_CONFIG)
  }
  const obj = raw as Record<string, unknown>
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_GUARDIAN_CONFIG.enabled
  const modelKey = typeof obj.modelKey === 'string' && obj.modelKey.trim().length > 0
    ? obj.modelKey.trim()
    : null
  const timeoutMs = typeof obj.timeoutMs === 'number'
    && Number.isFinite(obj.timeoutMs)
    && Number.isInteger(obj.timeoutMs)
    && obj.timeoutMs >= GUARDIAN_TIMEOUT_MIN_MS
    && obj.timeoutMs <= GUARDIAN_TIMEOUT_MAX_MS
    ? obj.timeoutMs
    : DEFAULT_GUARDIAN_CONFIG.timeoutMs

  return {
    enabled,
    maxAutoApproveRisk: 'low',
    modelKey,
    timeoutMs,
  }
}

export async function loadGuardianConfig(): Promise<GuardianConfig> {
  if (cachedConfig) return cloneConfig(cachedConfig)
  try {
    const raw = await systemConfigStore.get(GUARDIAN_CONFIG_KEY)
    if (!raw) {
      cachedConfig = cloneConfig(DEFAULT_GUARDIAN_CONFIG)
      return cloneConfig(cachedConfig)
    }
    cachedConfig = normalizeStoredConfig(JSON.parse(raw))
    return cloneConfig(cachedConfig)
  } catch {
    return cloneConfig(DEFAULT_GUARDIAN_CONFIG)
  }
}

export interface SaveGuardianConfigOptions {
  tenantId?: string
  sessionId?: string | null
  actor?: string
}

export async function saveGuardianConfig(
  patch: unknown,
  options?: SaveGuardianConfigOptions,
): Promise<GuardianConfig> {
  const previous = await loadGuardianConfig()
  const next = validateGuardianConfigUpdate(patch, previous)

  await systemConfigStore.set(GUARDIAN_CONFIG_KEY, JSON.stringify(next), false)
  cachedConfig = cloneConfig(next)

  try {
    await recordAudit('guardian_config_updated', {
      tenantId: options?.tenantId,
      sessionId: options?.sessionId ?? null,
      category: 'cmd',
      reason: `Guardian config updated: enabled=${next.enabled}, modelKey=${next.modelKey ?? 'session-default'}, timeoutMs=${next.timeoutMs}`,
      actor: options?.actor ?? 'system',
      previous,
      next,
    })
  } catch {
    // Audit persistence failure must not block config updates in environments without audit DB initialized.
  }

  return cloneConfig(next)
}
