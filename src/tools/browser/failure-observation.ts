import type { AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { browserBridge } from './browser-bridge.js'

const INTERACTION_ACTIONS: ReadonlySet<string> = new Set(['click', 'fill', 'press_key', 'scroll'])

const UNOBSERVABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'BROWSER_TAB_CLOSED',
  'BROWSER_TAB_NOT_SHARED',
  'BROWSER_TAB_NOT_VISIBLE',
  'BROWSER_SURFACE_NOT_READY',
  'BROWSER_CLIENT_UNAVAILABLE',
  'BROWSER_CLIENT_DISCONNECTED',
  'BROWSER_QUEUE_FULL',
  'BROWSER_INVALID_ARGUMENTS',
  'BROWSER_UNKNOWN_ACTION',
])

const MAX_FAILURE_OUTPUT_CHARS = 3800
const REOBSERVE_HINT = '页面状态可能已变化，请先调用 browser_snapshot 获取最新页面结构、navigationId 与元素 ref 后再决定下一步操作。'

export interface LightweightPageObservation {
  url?: string
  title?: string
  navigationId?: number
  loading?: boolean
  readyState?: string
  hasDialog?: boolean
  dialogMessage?: string
  hint: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function clipText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLength) : undefined
}

function safeNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function extractLightweightObservation(snapshotOutput: string): LightweightPageObservation | undefined {
  try {
    const root = asRecord(JSON.parse(snapshotOutput))
    if (!root) return undefined
    const tab = asRecord(root.tab)
    const page = asRecord(root.page)
    const state = asRecord(root.state)

    const url = clipText(tab?.url ?? page?.url ?? root.url, 512)
    const title = clipText(tab?.title ?? page?.title ?? root.title, 200)
    const navigationId = safeNonNegativeInt(tab?.navigationId ?? root.navigationId)

    const rawLoading = tab?.loading ?? tab?.isLoading ?? page?.loading ?? state?.loading ?? root.loading ?? root.isLoading
    const loading = typeof rawLoading === 'boolean' ? rawLoading : undefined

    const readyState = clipText(tab?.readyState ?? page?.readyState ?? state?.readyState ?? root.readyState, 32)

    const dialogObj = asRecord(root.dialog ?? root.activeDialog ?? state?.dialog ?? tab?.dialog)
    const rawHasDialog = root.hasDialog ?? state?.hasDialog ?? tab?.hasDialog
    const hasDialog = typeof rawHasDialog === 'boolean' ? rawHasDialog : dialogObj ? true : undefined
    const dialogMessage = clipText(dialogObj?.message ?? root.dialogMessage, 160)

    if (
      url === undefined
      && title === undefined
      && navigationId === undefined
      && loading === undefined
      && readyState === undefined
      && hasDialog === undefined
    ) {
      return undefined
    }

    return {
      ...(url !== undefined ? { url } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(navigationId !== undefined ? { navigationId } : {}),
      ...(loading !== undefined ? { loading } : {}),
      ...(readyState !== undefined ? { readyState } : {}),
      ...(hasDialog !== undefined ? { hasDialog } : {}),
      ...(dialogMessage !== undefined ? { dialogMessage } : {}),
      hint: REOBSERVE_HINT,
    }
  } catch {
    return undefined
  }
}

export async function attachFailureObservation(
  action: string,
  args: Record<string, unknown>,
  result: ToolResult,
  ctx: AgentContext,
): Promise<ToolResult> {
  if (result.success || !INTERACTION_ACTIONS.has(action)) return result
  const code = typeof result.metadata?.code === 'string' ? result.metadata.code : undefined
  if (code && UNOBSERVABLE_FAILURE_CODES.has(code)) return result
  const tabId = typeof args.tabId === 'string' && args.tabId.trim() ? args.tabId.trim() : undefined
  if (!tabId) return result

  try {
    const snapshot = await browserBridge.execute('snapshot', { tabId }, ctx)
    if (!snapshot.success || typeof snapshot.output !== 'string') return result
    const observation = extractLightweightObservation(snapshot.output)
    if (!observation) return result

    const payload = asRecord(JSON.parse(result.output))
    if (!payload) return result

    const enriched: Record<string, unknown> = { ...payload, observation }
    const serialized = JSON.stringify(enriched)
    if (serialized.length > MAX_FAILURE_OUTPUT_CHARS) {
      const compact: LightweightPageObservation = {
        ...(observation.url !== undefined ? { url: observation.url.slice(0, 160) } : {}),
        ...(observation.title !== undefined ? { title: observation.title.slice(0, 80) } : {}),
        ...(observation.navigationId !== undefined ? { navigationId: observation.navigationId } : {}),
        ...(observation.loading !== undefined ? { loading: observation.loading } : {}),
        ...(observation.hasDialog !== undefined ? { hasDialog: observation.hasDialog } : {}),
        hint: REOBSERVE_HINT,
      }
      const compactSerialized = JSON.stringify({ ...payload, observation: compact })
      if (compactSerialized.length > MAX_FAILURE_OUTPUT_CHARS) return result
      return { ...result, output: compactSerialized }
    }
    return { ...result, output: serialized }
  } catch {
    // Observation is best-effort; never mask the original interaction failure.
    return result
  }
}
