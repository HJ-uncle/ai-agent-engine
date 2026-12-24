/** Per-request context policy, separate from provider capabilities and cumulative run budgets. */
export const DEFAULT_CONTEXT_WINDOW_BUDGET = 268_000

export interface EffectiveContextWindowOptions {
  /** Model contextWindow explicitly configured by user/request overrides (not inferred defaults). */
  modelWindowConfigured?: boolean
}

export function parseContextWindowBudget(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return undefined
  const tokens = Number(value)
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

export function explicitContextWindowBudget(value: unknown = process.env.CONTEXT_WINDOW_BUDGET): number | undefined {
  return parseContextWindowBudget(value)
}

export function configuredContextWindowBudget(value: unknown = process.env.CONTEXT_WINDOW_BUDGET): number {
  return explicitContextWindowBudget(value) ?? DEFAULT_CONTEXT_WINDOW_BUDGET
}

export function hasConfiguredContextWindow(capabilities?: unknown): boolean {
  if (typeof capabilities !== 'object' || capabilities === null) return false
  return parseContextWindowBudget((capabilities as { contextWindow?: unknown }).contextWindow) !== undefined
}

/**
 * Small models and explicit child budgets remain authoritative; OSM never expands this window.
 * When global CONTEXT_WINDOW_BUDGET is not explicitly configured, an explicit model contextWindow
 * override is honored without being capped by DEFAULT_CONTEXT_WINDOW_BUDGET.
 */
export function effectiveContextWindow(
  modelWindow?: number,
  explicitBudget?: number,
  options?: EffectiveContextWindowOptions,
): number {
  const globalBudget = explicitContextWindowBudget()
  const modelLimit = parseContextWindowBudget(modelWindow)
  const explicitLimit = parseContextWindowBudget(explicitBudget)
  const policyLimit = globalBudget ?? (options?.modelWindowConfigured && modelLimit !== undefined
    ? Number.POSITIVE_INFINITY
    : DEFAULT_CONTEXT_WINDOW_BUDGET)
  return Math.min(
    policyLimit,
    modelLimit ?? Number.POSITIVE_INFINITY,
    explicitLimit ?? Number.POSITIVE_INFINITY,
  )
}

export const DEFAULT_MIN_OUTPUT_CAP = 1024
export const MAX_OUTPUT_SAFETY_MARGIN = 32_768

export interface FitOutputCapInput {
  contextWindow: number
  estimatedInputTokens: number
  /** Optional caller or model output ceiling; omitted means bounded only by context window. */
  requestedMaxTokens?: number
  /** Floor below which the safety margin will not shrink available room (default 1024). */
  minOutputTokens?: number
}

export interface FitOutputCapResult {
  maxTokens: number
  safetyMargin: number
  room: number
}

/**
 * Fit provider output max_tokens inside remaining context room with a bounded
 * estimation safety margin (`min(32768, floor(room / 4))`), absorbing local
 * heuristic under-estimation before hitting provider 400 context errors.
 */
export function fitOutputCap(input: FitOutputCapInput): FitOutputCapResult {
  const room = Math.max(1, Math.floor(input.contextWindow - input.estimatedInputTokens))
  const minFloor = Math.min(room, Math.max(1, Math.floor(input.minOutputTokens ?? DEFAULT_MIN_OUTPUT_CAP)))
  const rawMargin = Math.min(MAX_OUTPUT_SAFETY_MARGIN, Math.floor(room / 4))
  const fittedRoom = Math.max(minFloor, room - rawMargin)
  const requested = input.requestedMaxTokens !== undefined
    && Number.isFinite(input.requestedMaxTokens)
    && input.requestedMaxTokens > 0
    ? Math.floor(input.requestedMaxTokens)
    : undefined
  const maxTokens = requested !== undefined ? Math.min(requested, fittedRoom) : fittedRoom
  return {
    maxTokens: Math.max(1, maxTokens),
    safetyMargin: room - fittedRoom,
    room,
  }
}
