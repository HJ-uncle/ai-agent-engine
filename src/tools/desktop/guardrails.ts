import type { AgentContext, PendingAction, ToolResult } from '../../core/agent-context/types.js'
import { getSecurityMode, type SecurityMode } from '../../security/policy-engine.js'
import type { DesktopWindowInfo } from './helper-client.js'

export const DESKTOP_READONLY_TOOLS: ReadonlySet<string> = new Set([
  'desktop_list_windows',
  'desktop_screenshot',
  'desktop_ui_tree',
])

export const DESKTOP_ACTION_TOOLS: ReadonlySet<string> = new Set([
  'desktop_focus_window',
  'desktop_click',
  'desktop_type',
  'desktop_hotkey',
  'desktop_scroll',
])

export const DESKTOP_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...DESKTOP_READONLY_TOOLS,
  ...DESKTOP_ACTION_TOOLS,
])

export const DEFAULT_MIN_INTERVAL_MS = 250
export const DEFAULT_MAX_ACTIONS_PER_MINUTE = 30

const SENSITIVE_PROCESS_EXACT: ReadonlySet<string> = new Set([
  'consent.exe',
  'logonui.exe',
  'lockapp.exe',
  'credentialuibroker.exe',
  'taskmgr.exe',
  'secinit.exe',
  'winlogon.exe',
  'lsass.exe',
  '1password.exe',
  'bitwarden.exe',
  'lastpass.exe',
  'dashlane.exe',
  'enpass.exe',
  'roboform.exe',
  'nordpass.exe',
  'protonpass.exe',
])

const SENSITIVE_PROCESS_PREFIXES: readonly string[] = [
  'keepass',
]

export interface DesktopCuaRuntimeConfig {
  enabled: boolean
  allowedProcesses: string[]
  minIntervalMs: number
  maxActionsPerMinute: number
}

export interface DesktopWindowSnapshot {
  hwnd: number
  processName: string
  title?: string
}

export interface DesktopGuardrailInput {
  toolName: string
  args: Record<string, unknown>
  ctx: Pick<
    AgentContext,
    'tenantId' | 'sessionId' | 'signal' | 'currentToolCallId' | 'approvedToolCallId' | 'resumeToolCall'
  >
  foregroundWindow?: DesktopWindowInfo | null
  targetWindow?: DesktopWindowInfo | null
  config?: Partial<DesktopCuaRuntimeConfig>
  now?: () => number
  /** True only when executing the action (consumes approvedToolCallId once). */
  consumeApproval?: boolean
  /** True only when executing the action (records timestamp for cooldown/rate limit). */
  recordAction?: boolean
}

export type DesktopGuardrailDecision =
  | {
      decision: 'allow'
      mode: SecurityMode
    }
  | {
      decision: 'ask'
      mode: SecurityMode
      message: string
      pendingAction: PendingAction
    }
  | {
      decision: 'deny'
      code: string
      message: string
      details?: Record<string, unknown>
    }

const sessionActionTimestamps = new Map<string, number[]>()
const consumedApprovalIds = new Set<string>()

function sessionScopeKey(tenantId: string, sessionId: string): string {
  return JSON.stringify([tenantId, sessionId])
}

function approvalScopeKey(tenantId: string, sessionId: string, toolCallId: string): string {
  return JSON.stringify([tenantId, sessionId, toolCallId])
}

/** Reset in-memory rate limiter and one-time approval consumption state (for tests). */
export function resetDesktopGuardrailState(): void {
  sessionActionTimestamps.clear()
  consumedApprovalIds.clear()
}

export function normalizeProcessName(name?: string | null): string {
  if (!name || typeof name !== 'string') return ''
  const trimmed = name.trim().toLowerCase()
  if (!trimmed) return ''
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  return base.endsWith('.exe') ? base : `${base}.exe`
}

export function isSensitiveProcessName(processName?: string | null): boolean {
  const norm = normalizeProcessName(processName)
  if (!norm) return false
  if (SENSITIVE_PROCESS_EXACT.has(norm)) return true
  const stem = norm.slice(0, -4)
  return SENSITIVE_PROCESS_PREFIXES.some(prefix => stem.startsWith(prefix))
}

export function isSensitiveWindow(win?: Partial<DesktopWindowInfo> | null): boolean {
  if (!win) return false
  if (win.isSensitive === true) return true
  return isSensitiveProcessName(win.processName)
}

export function sanitizeWindowForReadonly(win: DesktopWindowInfo): DesktopWindowInfo {
  if (!isSensitiveWindow(win)) return win
  return {
    ...win,
    isSensitive: true,
    title: '[REDACTED]',
  }
}

function canonicalKeyName(raw: string): string {
  const k = raw.trim().toLowerCase()
  switch (k) {
    case 'ctrl':
    case 'control':
    case 'lctrl':
    case 'lcontrol':
    case 'rctrl':
    case 'rcontrol':
      return 'ctrl'
    case 'alt':
    case 'menu':
    case 'lalt':
    case 'ralt':
      return 'alt'
    case 'shift':
    case 'lshift':
    case 'rshift':
      return 'shift'
    case 'win':
    case 'windows':
    case 'meta':
    case 'super':
    case 'cmd':
    case 'lwin':
    case 'rwin':
      return 'win'
    case 'del':
    case 'delete':
      return 'delete'
    case 'esc':
    case 'escape':
      return 'escape'
    default:
      return k
  }
}

export function checkBlockedDesktopHotkey(keys: readonly string[]): {
  blocked: boolean
  normalized: string[]
  reason?: string
} {
  const normalized = keys
    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    .map(canonicalKeyName)
  const set = new Set(normalized)
  const ctrl = set.has('ctrl')
  const alt = set.has('alt')
  const shift = set.has('shift')
  const win = set.has('win')

  if (ctrl && alt && set.has('delete')) {
    return { blocked: true, normalized, reason: 'Ctrl+Alt+Del (Secure Attention Sequence) is strictly blocked.' }
  }
  if (win && set.has('l')) {
    return { blocked: true, normalized, reason: 'Win+L (Lock Workstation) is strictly blocked.' }
  }
  if (ctrl && shift && set.has('escape')) {
    return { blocked: true, normalized, reason: 'Ctrl+Shift+Esc (Task Manager) is strictly blocked.' }
  }
  if (win && set.has('r')) {
    return { blocked: true, normalized, reason: 'Win+R (Run Dialog) is strictly blocked.' }
  }
  if (win && set.has('x')) {
    return { blocked: true, normalized, reason: 'Win+X (Quick Link System Menu) is strictly blocked.' }
  }
  if (win && set.has('u')) {
    return { blocked: true, normalized, reason: 'Win+U (Accessibility Settings) is strictly blocked.' }
  }
  return { blocked: false, normalized }
}

function parseAllowedProcessesEnv(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  const trimmed = raw.trim()
  let items: unknown[]
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      items = Array.isArray(parsed) ? parsed : []
    } catch {
      items = []
    }
  } else {
    items = trimmed.split(',')
  }
  return [...new Set(
    items
      .filter((v): v is string => typeof v === 'string')
      .map(normalizeProcessName)
      .filter(Boolean),
  )]
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

export function resolveDesktopCuaConfig(overrides?: Partial<DesktopCuaRuntimeConfig>): DesktopCuaRuntimeConfig {
  const envEnabledRaw = process.env.AETHER_DESKTOP_CUA_ENABLED?.trim().toLowerCase()
  const envEnabled = envEnabledRaw === '1' || envEnabledRaw === 'true'
  const allowedProcesses = overrides?.allowedProcesses !== undefined
    ? [...new Set(overrides.allowedProcesses.map(normalizeProcessName).filter(Boolean))]
    : parseAllowedProcessesEnv(process.env.AETHER_DESKTOP_CUA_ALLOWED_PROCESSES)

  return {
    enabled: overrides?.enabled ?? envEnabled,
    allowedProcesses,
    minIntervalMs: overrides?.minIntervalMs !== undefined
      ? Math.min(60_000, Math.max(0, Math.floor(overrides.minIntervalMs)))
      : parseBoundedInt(process.env.AETHER_DESKTOP_CUA_MIN_INTERVAL_MS, DEFAULT_MIN_INTERVAL_MS, 0, 60_000),
    maxActionsPerMinute: overrides?.maxActionsPerMinute !== undefined
      ? Math.min(600, Math.max(1, Math.floor(overrides.maxActionsPerMinute)))
      : parseBoundedInt(process.env.AETHER_DESKTOP_CUA_MAX_ACTIONS_PER_MINUTE, DEFAULT_MAX_ACTIONS_PER_MINUTE, 1, 600),
  }
}

export function isDesktopCuaEnabled(): boolean {
  return process.platform === 'win32' && resolveDesktopCuaConfig().enabled
}

function snapshotWindow(win?: DesktopWindowInfo | null): DesktopWindowSnapshot | null {
  if (!win) return null
  return {
    hwnd: win.hwnd,
    processName: normalizeProcessName(win.processName),
    title: isSensitiveWindow(win) ? '[REDACTED]' : (win.title ?? '').slice(0, 160),
  }
}

function sanitizeArgsPreview(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName === 'desktop_type') {
    const text = typeof args.text === 'string' ? args.text : ''
    return {
      charLength: text.length,
      preview: text.length > 40 ? `${text.slice(0, 40)}…` : text,
      submit: Boolean(args.submit),
      ...(args.dryRun === true ? { dryRun: true } : {}),
    }
  }
  return { ...args }
}

function summarizeAction(toolName: string, args: Record<string, unknown>, target?: DesktopWindowInfo | null): string {
  const targetLabel = target
    ? `${normalizeProcessName(target.processName)} (${target.title ? target.title.slice(0, 48) : target.hwndHex})`
    : '当前前台窗口'
  switch (toolName) {
    case 'desktop_focus_window':
      return `切换焦点至窗口 ${targetLabel}`
    case 'desktop_click':
      return `在坐标 (${String(args.x)}, ${String(args.y)}) 执行 ${String(args.button ?? 'left')} 点击（${String(args.clickCount ?? 1)} 次），目标：${targetLabel}`
    case 'desktop_type': {
      const len = typeof args.text === 'string' ? args.text.length : 0
      return `向 ${targetLabel} 输入 ${len} 个字符${args.submit ? '并回车提交' : ''}`
    }
    case 'desktop_hotkey':
      return `向 ${targetLabel} 发送热键 ${Array.isArray(args.keys) ? args.keys.join('+') : ''}`
    case 'desktop_scroll':
      return `在 ${targetLabel} 滚动 (deltaX=${String(args.deltaX ?? 0)}, deltaY=${String(args.deltaY ?? 0)})`
    default:
      return `执行桌面操作 ${toolName}`
  }
}

function checkToctouForegroundWindow(
  pendingAction: PendingAction | undefined,
  currentForeground: DesktopWindowInfo | null | undefined,
): { ok: true } | { ok: false; message: string; details: Record<string, unknown> } {
  if (!pendingAction) return { ok: true }
  const expected = pendingAction.foregroundWindow as DesktopWindowSnapshot | null | undefined
  if (!expected || typeof expected !== 'object') return { ok: true }

  if (!currentForeground) {
    return {
      ok: false,
      message: '审批后无法确认当前前台窗口（TOCTOU 校验失败），已中止桌面操控，请重新观察后确认。',
      details: { expectedForeground: expected, currentForeground: null },
    }
  }

  const currentProc = normalizeProcessName(currentForeground.processName)
  const expectedProc = normalizeProcessName(expected.processName)
  if (expected.hwnd !== currentForeground.hwnd || (expectedProc && currentProc && expectedProc !== currentProc)) {
    return {
      ok: false,
      message: `审批后前台窗口已发生变更（原 ${expectedProc || expected.hwnd} -> 现 ${currentProc || currentForeground.hwnd}），已触发 TOCTOU 保护中止操作，请重新确认。`,
      details: {
        expectedForeground: expected,
        currentForeground: snapshotWindow(currentForeground),
      },
    }
  }

  return { ok: true }
}

/**
 * Evaluate the 5-layer Windows Desktop CUA safety guardrails:
 * 1. Read/Write split × 3 security modes (`safe` deny all; `standard` readonly allow / action per-call approval + TOCTOU; `full-access` allow with hard rails)
 * 2. Sensitive process/window blacklist & redaction
 * 3. Dangerous hotkey hard block & optional process allowlist (`allowedProcesses`)
 * 4. Action cooldown (`minIntervalMs`) & sliding-window rate limit (`maxActionsPerMinute`)
 * 5. `AbortSignal` emergency stop
 */
export function evaluateDesktopGuardrail(input: DesktopGuardrailInput): DesktopGuardrailDecision {
  const {
    toolName,
    args,
    ctx,
    foregroundWindow,
    targetWindow,
    now = Date.now,
    consumeApproval = false,
    recordAction = false,
  } = input

  // Layer 5: AbortSignal emergency stop
  if (ctx.signal?.aborted) {
    return {
      decision: 'deny',
      code: 'DESKTOP_CUA_ABORTED',
      message: '桌面操作已被取消（AbortSignal 急停触发）。',
    }
  }

  const mode = getSecurityMode(ctx.tenantId, ctx.sessionId)
  const isAction = DESKTOP_ACTION_TOOLS.has(toolName)
  const isReadonly = DESKTOP_READONLY_TOOLS.has(toolName)

  if (!isAction && !isReadonly) {
    return {
      decision: 'deny',
      code: 'DESKTOP_CUA_UNKNOWN_TOOL',
      message: `未知桌面工具：${toolName}`,
    }
  }

  // Layer 1a: Safe mode denies all desktop observation and control
  if (mode === 'safe') {
    return {
      decision: 'deny',
      code: 'DESKTOP_CUA_SAFE_MODE_DENIED',
      message: '当前处于安全模式（safe），禁止越出工作区访问或操控 Windows 桌面。请切换至标准模式（standard）或完全访问模式（full-access）。',
    }
  }

  // Layer 3a: Dangerous hotkey hard block (applies in all modes before approval)
  if (toolName === 'desktop_hotkey') {
    const keys = Array.isArray(args.keys) ? args.keys.map(String) : []
    const hotkeyCheck = checkBlockedDesktopHotkey(keys)
    if (hotkeyCheck.blocked) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_BLOCKED_HOTKEY',
        message: `高危系统热键已被硬拦截：${hotkeyCheck.reason}`,
        details: { normalizedKeys: hotkeyCheck.normalized },
      }
    }
  }

  // Layer 2: Sensitive process/window blacklist
  if (isAction) {
    if (isSensitiveWindow(targetWindow)) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_SENSITIVE_TARGET_BLOCKED',
        message: `目标窗口属于受保护的敏感进程（${normalizeProcessName(targetWindow?.processName)}），禁止执行桌面操控。`,
      }
    }
    if (isSensitiveWindow(foregroundWindow)) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_SENSITIVE_TARGET_BLOCKED',
        message: `当前前台窗口属于受保护的敏感进程（${normalizeProcessName(foregroundWindow?.processName)}），禁止执行桌面操控。`,
      }
    }
  } else if (toolName === 'desktop_ui_tree' || toolName === 'desktop_screenshot') {
    if (isSensitiveWindow(targetWindow)) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_SENSITIVE_TARGET_BLOCKED',
        message: `目标窗口属于受保护的敏感进程（${normalizeProcessName(targetWindow?.processName)}），禁止读取界面或截图。`,
      }
    }
    if (isSensitiveWindow(foregroundWindow)) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_SENSITIVE_TARGET_BLOCKED',
        message: `当前前台窗口属于受保护的敏感进程（${normalizeProcessName(foregroundWindow?.processName)}），禁止读取界面或截图。`,
      }
    }
  }

  const config = resolveDesktopCuaConfig(input.config)

  // Layer 3b: Optional process allowlist for action tools
  if (isAction && config.allowedProcesses.length > 0) {
    const effectiveWindow = targetWindow ?? foregroundWindow
    const effectiveProcess = normalizeProcessName(effectiveWindow?.processName)
    if (!effectiveProcess || !config.allowedProcesses.includes(effectiveProcess)) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_PROCESS_NOT_ALLOWED',
        message: `进程 "${effectiveProcess || 'unknown'}" 不在 desktopCua.allowedProcesses 白名单内，已拒绝操作。`,
        details: {
          processName: effectiveProcess || null,
          allowedProcesses: config.allowedProcesses,
        },
      }
    }
  }

  // Layer 1b: Standard mode requires explicit per-call human approval + one-time consumption + TOCTOU check
  if (isAction && mode === 'standard') {
    const callId = ctx.currentToolCallId
    const isApproved = Boolean(callId && ctx.approvedToolCallId && ctx.approvedToolCallId === callId)

    if (!isApproved) {
      const effectiveTarget = targetWindow ?? foregroundWindow
      const summary = summarizeAction(toolName, args, effectiveTarget)
      const pendingAction: PendingAction = {
        type: 'desktop_cua_action',
        toolName,
        action: toolName.replace(/^desktop_/, ''),
        summary,
        foregroundWindow: snapshotWindow(foregroundWindow),
        targetWindow: snapshotWindow(targetWindow),
        argsPreview: sanitizeArgsPreview(toolName, args),
      }
      return {
        decision: 'ask',
        mode,
        message: `标准模式下执行桌面操控需要人工确认：${summary}`,
        pendingAction,
      }
    }

    const key = approvalScopeKey(ctx.tenantId, ctx.sessionId, callId!)
    if (consumedApprovalIds.has(key)) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_APPROVAL_ALREADY_CONSUMED',
        message: `工具调用 ${callId} 的桌面审批凭证已一次性消费，禁止重放。`,
      }
    }

    const toctou = checkToctouForegroundWindow(ctx.resumeToolCall?.pendingAction, foregroundWindow)
    if (!toctou.ok) {
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_TOCTOU_MISMATCH',
        message: toctou.message,
        details: toctou.details,
      }
    }

    if (consumeApproval) {
      consumedApprovalIds.add(key)
    }
  }

  // Layer 4: Cooldown and per-minute sliding-window rate limiting (action tools only)
  if (isAction) {
    const ts = now()
    const scope = sessionScopeKey(ctx.tenantId, ctx.sessionId)
    const history = (sessionActionTimestamps.get(scope) ?? []).filter(t => ts - t < 60_000)

    const last = history.length > 0 ? history[history.length - 1] : undefined
    if (last !== undefined && config.minIntervalMs > 0 && ts - last < config.minIntervalMs) {
      const retryAfterMs = config.minIntervalMs - (ts - last)
      sessionActionTimestamps.set(scope, history)
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_COOLDOWN',
        message: `桌面操控触发最小间隔保护（${config.minIntervalMs}ms），请等待 ${retryAfterMs}ms 后重试。`,
        details: { retryAfterMs, minIntervalMs: config.minIntervalMs },
      }
    }

    if (history.length >= config.maxActionsPerMinute) {
      const oldest = history[0]
      const retryAfterMs = Math.max(1, 60_000 - (ts - oldest))
      sessionActionTimestamps.set(scope, history)
      return {
        decision: 'deny',
        code: 'DESKTOP_CUA_RATE_LIMITED',
        message: `桌面操控触发每分钟速率上限（${config.maxActionsPerMinute} 次/分钟），请等待 ${Math.ceil(retryAfterMs / 1000)} 秒后重试。`,
        details: { retryAfterMs, maxActionsPerMinute: config.maxActionsPerMinute, currentCount: history.length },
      }
    }

    if (recordAction) {
      history.push(ts)
    }
    sessionActionTimestamps.set(scope, history)
  }

  return { decision: 'allow', mode }
}

export function guardrailDecisionToToolResult(decision: Exclude<DesktopGuardrailDecision, { decision: 'allow' }>): ToolResult {
  if (decision.decision === 'ask') {
    return {
      success: false,
      status: 'waiting',
      needsConfirmation: true,
      output: decision.message,
      pendingAction: decision.pendingAction,
      metadata: {
        code: 'DESKTOP_CUA_CONFIRMATION_REQUIRED',
        operationPerformed: false,
      },
    }
  }
  return {
    success: false,
    status: decision.code === 'DESKTOP_CUA_ABORTED' ? 'cancelled' : 'failed',
    output: decision.message,
    error: decision.message,
    metadata: {
      blocked: true,
      code: decision.code,
      operationPerformed: false,
      ...(decision.details ? { details: decision.details } : {}),
    },
  }
}
