import type { LLMAdapterOptions } from './types.js'

type ThinkingPreference = Pick<LLMAdapterOptions, 'thinkingEnabled' | 'thinkingConfig'>

/** Per-model effort catalog used to resolve client-only tiers before they reach the wire. */
export interface ReasoningEffortCatalog {
  supportedReasoningEfforts?: readonly string[]
  ultraReasoningEffort?: string
}

const ULTRA_EFFORT = 'ultra'

function sameEffort(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * Resolve a selected effort to the value sent on the wire, mirroring Codex's
 * `ModelInfo::resolve_reasoning_effort`. Only `ultra` is a client-only tier
 * (Codex: "Maximum reasoning with automatic task delegation"); every other
 * value, including custom vendor tiers, is forwarded verbatim.
 *
 * Fallback order: the model's declared ultra target (when it is a listed,
 * non-ultra effort) → `max` → the last listed non-ultra effort → `medium`.
 */
export function resolveWireReasoningEffort(
  effort: string | undefined,
  catalog: ReasoningEffortCatalog | undefined,
): string | undefined {
  if (!effort || !sameEffort(effort, ULTRA_EFFORT)) return effort
  const supported = catalog?.supportedReasoningEfforts ?? []
  const isListed = (candidate: string | undefined): candidate is string =>
    candidate !== undefined && !sameEffort(candidate, ULTRA_EFFORT) && supported.some(item => sameEffort(item, candidate))
  const declared = catalog?.ultraReasoningEffort
  if (isListed(declared)) return declared
  const max = supported.find(item => sameEffort(item, 'max'))
  if (max) return max
  const lastNonUltra = [...supported].reverse().find(item => !sameEffort(item, ULTRA_EFFORT))
  return lastNonUltra ?? 'medium'
}

/** A non-empty configuration can explicitly disable thinking; object truthiness is insufficient. */
export function isThinkingDisabled(options?: ThinkingPreference): boolean {
  if (options?.thinkingEnabled !== undefined) return options.thinkingEnabled === false
  const config = options?.thinkingConfig
  const thinking = config?.thinking
  return config?.enable_thinking === false || config?.think === false || config?.reasoning_effort === 'none'
    || (typeof thinking === 'object' && thinking !== null && 'type' in thinking && thinking.type === 'disabled')
}

/** Resolve the user's intent at the actual wire adapter, including a fallback/child model. */
export function applyThinkingPreference(
  options: LLMAdapterOptions | undefined,
  provider: string,
  model: string,
  baseUrl?: string,
): LLMAdapterOptions | undefined {
  // Legacy callers already supplied their wire configuration; preserve it intact.
  if (options?.thinkingEnabled !== false) return options
  let thinkingConfig: Record<string, unknown> | null = null
  if (provider === 'anthropic') {
    // Several Anthropic-compatible gateway models reject Anthropic's native
    // `thinking: {type: "disabled"}` switch and require the field to be
    // omitted when thinking is off. Keep the native switch for Claude and
    // other Anthropic models, while leaving these families to their gateway
    // default wire contract.
    if (/^(?:minimax|glm)(?:[-_]|$)/i.test(model)) {
      // This gateway family requires the switch to be explicitly enabled;
      // sending false is rejected at the provider boundary. Treat Off as a
      // compatibility request and let the provider's fixed thinking mode
      // run without leaking native Anthropic fields.
      thinkingConfig = { enable_thinking: true }
    } else if (/^kimi(?:[-_]|$)/i.test(model)) {
      // Kimi accepts the Anthropic-compatible payload without a thinking
      // switch; omit unsupported native fields.
      thinkingConfig = null
    } else {
      thinkingConfig = { thinking: { type: 'disabled' } }
    }
  } else if (provider === 'ollama') {
    thinkingConfig = { think: false }
  } else if (provider === 'deepseek' || /deepseek/i.test(model)) {
    let official = false
    try { official = new URL(baseUrl ?? '').hostname.toLowerCase() === 'api.deepseek.com' } catch { /* Unconfigured/custom gateways use the existing gateway contract. */ }
    thinkingConfig = official
      ? { thinking: { type: 'disabled' } }
      : { enable_thinking: false, reasoning_effort: 'low' }
  } else if (provider === 'qwen' || /qwen|qwq/i.test(model)) {
    thinkingConfig = { enable_thinking: false }
  }
  // Unknown compatible models have no universal off switch. Do not invent one,
  // or accidentally send the route's default medium effort after the user chose Off.
  return { ...options, model, thinkingEnabled: false, thinkingConfig, reasoningEffort: undefined, responseThinkingField: null }
}

/** Compatibility retries must not silently discard the user's explicit off switch. */
export function isProtectedThinkingParameter(name: string, options?: ThinkingPreference): boolean {
  return isThinkingDisabled(options) && ['thinking', 'enable_thinking', 'think', 'reasoning_effort'].includes(name.split('.')[0])
}
