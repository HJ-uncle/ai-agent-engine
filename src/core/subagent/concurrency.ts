/**
 * Internal scheduler default for child agents. This is an operational queue
 * default, not a claim about any provider's model capacity and not a launch
 * configuration field.
 */
export const DEFAULT_SUBAGENT_CONCURRENCY = 5
/**
 * There is no provider-imposed Aether cap.  Keep only JavaScript's exact
 * integer boundary so admission/JSON round-trips remain deterministic.
 */
export const MAX_SUBAGENT_CONCURRENCY = Number.MAX_SAFE_INTEGER


export function parseSubagentConcurrency(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return undefined
  const count = Number(value)
  return Number.isSafeInteger(count) && count >= 1 ? count : undefined
}

/** Invalid or unsafe explicit values fall back to the internal default. */
export function configuredSubagentConcurrency(value?: unknown): number {
  const count = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
  return Number.isSafeInteger(count) && count > 0 ? count : DEFAULT_SUBAGENT_CONCURRENCY
}
