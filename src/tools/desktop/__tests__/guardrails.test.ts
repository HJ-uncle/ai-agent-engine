import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { applyAetherConfigToEnv } from '../../../core/aether-config.js'
import type { DesktopWindowInfo } from '../helper-client.js'
import {
  checkBlockedDesktopHotkey,
  evaluateDesktopGuardrail,
  isSensitiveProcessName,
  resetDesktopGuardrailState,
  resolveDesktopCuaConfig,
  sanitizeWindowForReadonly,
} from '../guardrails.js'

const TENANT_ID = 'desktop-guardrail-tenant'
const SESSION_ID = 'desktop-guardrail-session'

function makeWindow(overrides: Partial<DesktopWindowInfo> = {}): DesktopWindowInfo {
  return {
    hwnd: 12345,
    hwndHex: '0x3039',
    pid: 4321,
    processName: 'notepad.exe',
    title: 'Untitled - Notepad',
    className: 'Notepad',
    bounds: { x: 100, y: 100, width: 800, height: 600 },
    isForeground: true,
    isMinimized: false,
    isSensitive: false,
    ...overrides,
  }
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    sessionId: SESSION_ID,
    currentToolCallId: 'call-1',
    ...overrides,
  }
}

beforeEach(() => {
  resetDesktopGuardrailState()
  clearSecurityMode(TENANT_ID, SESSION_ID)
})

afterEach(() => {
  resetDesktopGuardrailState()
  clearSecurityMode(TENANT_ID, SESSION_ID)
  vi.unstubAllEnvs()
})

describe('desktop CUA 5-layer guardrails', () => {
  describe('Layer 1: read/write split x 3 security modes', () => {
    it('denies both readonly and action tools in safe mode', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'safe')
      const fg = makeWindow()

      const readonlyRes = evaluateDesktopGuardrail({
        toolName: 'desktop_list_windows',
        args: {},
        ctx: makeCtx(),
        foregroundWindow: fg,
      })
      expect(readonlyRes).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_SAFE_MODE_DENIED' })

      const actionRes = evaluateDesktopGuardrail({
        toolName: 'desktop_click',
        args: { x: 200, y: 200, dryRun: true },
        ctx: makeCtx(),
        foregroundWindow: fg,
      })
      expect(actionRes).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_SAFE_MODE_DENIED' })
    })

    it('allows readonly tools in standard mode and requires per-call approval for actions', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'standard')
      const fg = makeWindow()

      const readonlyRes = evaluateDesktopGuardrail({
        toolName: 'desktop_screenshot',
        args: { target: 'primary' },
        ctx: makeCtx(),
        foregroundWindow: fg,
      })
      expect(readonlyRes).toEqual({ decision: 'allow', mode: 'standard' })

      const askRes = evaluateDesktopGuardrail({
        toolName: 'desktop_click',
        args: { x: 200, y: 200, dryRun: true },
        ctx: makeCtx({ currentToolCallId: 'call-click-1' }),
        foregroundWindow: fg,
      })
      expect(askRes.decision).toBe('ask')
      if (askRes.decision === 'ask') {
        expect(askRes.pendingAction).toMatchObject({
          type: 'desktop_cua_action',
          toolName: 'desktop_click',
          action: 'click',
          foregroundWindow: { hwnd: fg.hwnd, processName: 'notepad.exe' },
        })
      }
    })

    it('consumes approvedToolCallId strictly once and rejects replay', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'standard')
      const fg = makeWindow()
      const approvedCtx = makeCtx({
        currentToolCallId: 'call-once-1',
        approvedToolCallId: 'call-once-1',
        resumeToolCall: {
          toolCall: { id: 'call-once-1', name: 'desktop_type', args: { text: 'hello' } },
          decision: 'approved',
          pendingAction: {
            type: 'desktop_cua_action',
            foregroundWindow: { hwnd: fg.hwnd, processName: 'notepad.exe' },
          },
        },
      })

      // Preflight does not consume approval
      const pre = evaluateDesktopGuardrail({
        toolName: 'desktop_type',
        args: { text: 'hello', dryRun: true },
        ctx: approvedCtx,
        foregroundWindow: fg,
        consumeApproval: false,
        recordAction: false,
      })
      expect(pre).toEqual({ decision: 'allow', mode: 'standard' })

      // Execute consumes approval once
      const exec1 = evaluateDesktopGuardrail({
        toolName: 'desktop_type',
        args: { text: 'hello', dryRun: true },
        ctx: approvedCtx,
        foregroundWindow: fg,
        consumeApproval: true,
        recordAction: true,
        now: () => 1_000,
      })
      expect(exec1).toEqual({ decision: 'allow', mode: 'standard' })

      // Replay with same toolCallId is rejected
      const replay = evaluateDesktopGuardrail({
        toolName: 'desktop_type',
        args: { text: 'hello', dryRun: true },
        ctx: approvedCtx,
        foregroundWindow: fg,
        consumeApproval: true,
        recordAction: true,
        now: () => 5_000,
      })
      expect(replay).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_APPROVAL_ALREADY_CONSUMED' })
    })

    it('rejects approved standard-mode action when foreground window changed (TOCTOU protection)', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'standard')
      const originalFg = makeWindow({ hwnd: 1001, processName: 'notepad.exe' })
      const changedFg = makeWindow({ hwnd: 2002, processName: 'cmd.exe', title: 'Command Prompt' })

      const res = evaluateDesktopGuardrail({
        toolName: 'desktop_type',
        args: { text: 'whoami', dryRun: true },
        ctx: makeCtx({
          currentToolCallId: 'call-toctou',
          approvedToolCallId: 'call-toctou',
          resumeToolCall: {
            toolCall: { id: 'call-toctou', name: 'desktop_type', args: { text: 'whoami' } },
            decision: 'approved',
            pendingAction: {
              type: 'desktop_cua_action',
              foregroundWindow: { hwnd: originalFg.hwnd, processName: 'notepad.exe' },
            },
          },
        }),
        foregroundWindow: changedFg,
        consumeApproval: true,
        recordAction: true,
      })
      expect(res).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_TOCTOU_MISMATCH' })
    })

    it('allows actions without approval in full-access mode when hard rails pass', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
      const fg = makeWindow()
      const res = evaluateDesktopGuardrail({
        toolName: 'desktop_click',
        args: { x: 200, y: 200, dryRun: true },
        ctx: makeCtx(),
        foregroundWindow: fg,
        recordAction: true,
      })
      expect(res).toEqual({ decision: 'allow', mode: 'full-access' })
    })
  })

  describe('Layer 2: sensitive process blacklist & redaction', () => {
    it.each([
      'consent.exe',
      'LogonUI.exe',
      'LockApp.exe',
      'CredentialUIBroker.exe',
      'taskmgr.exe',
      '1password.exe',
      'KeePass.exe',
      'KeePassXC.exe',
      'bitwarden.exe',
    ])('blocks sensitive process %s even in full-access mode', processName => {
      expect(isSensitiveProcessName(processName)).toBe(true)
      setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
      const sensitiveWin = makeWindow({ processName, isSensitive: true })

      const clickRes = evaluateDesktopGuardrail({
        toolName: 'desktop_click',
        args: { x: 50, y: 50, dryRun: true },
        ctx: makeCtx(),
        foregroundWindow: sensitiveWin,
      })
      expect(clickRes).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_SENSITIVE_TARGET_BLOCKED' })

      const treeRes = evaluateDesktopGuardrail({
        toolName: 'desktop_ui_tree',
        args: {},
        ctx: makeCtx(),
        foregroundWindow: sensitiveWin,
      })
      expect(treeRes).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_SENSITIVE_TARGET_BLOCKED' })
    })

    it('redacts sensitive window titles in readonly list_windows output', () => {
      const sanitized = sanitizeWindowForReadonly(makeWindow({
        processName: '1password.exe',
        title: 'Vault - Production Keys',
        isSensitive: false,
      }))
      expect(sanitized.isSensitive).toBe(true)
      expect(sanitized.title).toBe('[REDACTED]')
    })
  })

  describe('Layer 3: dangerous hotkeys & optional process allowlist', () => {
    it.each([
      [['Ctrl', 'Alt', 'Del']],
      [['Control', 'Alt', 'Delete']],
      [['Win', 'L']],
      [['Meta', 'l']],
      [['Ctrl', 'Shift', 'Esc']],
      [['Ctrl', 'Shift', 'Escape']],
      [['Win', 'R']],
      [['Win', 'X']],
      [['Win', 'U']],
    ])('hard-blocks dangerous hotkey %j even in full-access mode', keys => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
      expect(checkBlockedDesktopHotkey(keys).blocked).toBe(true)

      const res = evaluateDesktopGuardrail({
        toolName: 'desktop_hotkey',
        args: { keys, dryRun: true },
        ctx: makeCtx(),
        foregroundWindow: makeWindow(),
      })
      expect(res).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_BLOCKED_HOTKEY' })
    })

    it('allows normal hotkeys like Ctrl+C and enforces optional allowedProcesses allowlist', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
      expect(checkBlockedDesktopHotkey(['Ctrl', 'C']).blocked).toBe(false)

      const allowed = evaluateDesktopGuardrail({
        toolName: 'desktop_hotkey',
        args: { keys: ['Ctrl', 'C'], dryRun: true },
        ctx: makeCtx(),
        foregroundWindow: makeWindow({ processName: 'notepad.exe' }),
        config: { allowedProcesses: ['notepad', 'code.exe'] },
      })
      expect(allowed).toEqual({ decision: 'allow', mode: 'full-access' })

      const denied = evaluateDesktopGuardrail({
        toolName: 'desktop_hotkey',
        args: { keys: ['Ctrl', 'C'], dryRun: true },
        ctx: makeCtx(),
        foregroundWindow: makeWindow({ processName: 'explorer.exe' }),
        config: { allowedProcesses: ['notepad.exe', 'code.exe'] },
      })
      expect(denied).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_PROCESS_NOT_ALLOWED' })
    })
  })

  describe('Layer 4 & Layer 5: cooldown, sliding-window rate limit, and AbortSignal', () => {
    it('enforces minIntervalMs cooldown and maxActionsPerMinute sliding window', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
      const fg = makeWindow()
      let clock = 10_000
      const now = () => clock
      const cfg = { minIntervalMs: 250, maxActionsPerMinute: 3 }

      // Action 1 at t=10000 -> allow
      expect(evaluateDesktopGuardrail({
        toolName: 'desktop_scroll', args: { deltaY: 120 }, ctx: makeCtx(), foregroundWindow: fg, config: cfg, now, recordAction: true,
      })).toEqual({ decision: 'allow', mode: 'full-access' })

      // Action 2 at t=10100 (< 250ms) -> cooldown deny
      clock = 10_100
      expect(evaluateDesktopGuardrail({
        toolName: 'desktop_scroll', args: { deltaY: 120 }, ctx: makeCtx(), foregroundWindow: fg, config: cfg, now, recordAction: true,
      })).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_COOLDOWN' })

      // Action 2 at t=10300 -> allow
      clock = 10_300
      expect(evaluateDesktopGuardrail({
        toolName: 'desktop_scroll', args: { deltaY: 120 }, ctx: makeCtx(), foregroundWindow: fg, config: cfg, now, recordAction: true,
      })).toEqual({ decision: 'allow', mode: 'full-access' })

      // Action 3 at t=10600 -> allow
      clock = 10_600
      expect(evaluateDesktopGuardrail({
        toolName: 'desktop_scroll', args: { deltaY: 120 }, ctx: makeCtx(), foregroundWindow: fg, config: cfg, now, recordAction: true,
      })).toEqual({ decision: 'allow', mode: 'full-access' })

      // Action 4 at t=11000 (3 actions already in 60s window) -> rate limited
      clock = 11_000
      expect(evaluateDesktopGuardrail({
        toolName: 'desktop_scroll', args: { deltaY: 120 }, ctx: makeCtx(), foregroundWindow: fg, config: cfg, now, recordAction: true,
      })).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_RATE_LIMITED' })

      // After 60s window expires at t=70100 -> allow again
      clock = 70_100
      expect(evaluateDesktopGuardrail({
        toolName: 'desktop_scroll', args: { deltaY: 120 }, ctx: makeCtx(), foregroundWindow: fg, config: cfg, now, recordAction: true,
      })).toEqual({ decision: 'allow', mode: 'full-access' })
    })

    it('immediately denies when AbortSignal is aborted', () => {
      setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
      const controller = new AbortController()
      controller.abort()

      const res = evaluateDesktopGuardrail({
        toolName: 'desktop_list_windows',
        args: {},
        ctx: makeCtx({ signal: controller.signal }),
        foregroundWindow: makeWindow(),
      })
      expect(res).toMatchObject({ decision: 'deny', code: 'DESKTOP_CUA_ABORTED' })
    })
  })

  describe('aether-config integration', () => {
    it('maps desktopCua config section into environment variables with defaults disabled', () => {
      vi.stubEnv('AETHER_DESKTOP_CUA_ENABLED', '')
      vi.stubEnv('AETHER_DESKTOP_CUA_ALLOWED_PROCESSES', '')
      vi.stubEnv('AETHER_DESKTOP_CUA_MIN_INTERVAL_MS', '')
      vi.stubEnv('AETHER_DESKTOP_CUA_MAX_ACTIONS_PER_MINUTE', '')

      expect(resolveDesktopCuaConfig()).toEqual({
        enabled: false,
        allowedProcesses: [],
        minIntervalMs: 250,
        maxActionsPerMinute: 30,
      })

      applyAetherConfigToEnv({
        desktopCua: {
          enabled: true,
          allowedProcesses: ['Notepad.exe', 'code'],
          minIntervalMs: 400,
          maxActionsPerMinute: 20,
        },
      })

      expect(resolveDesktopCuaConfig()).toEqual({
        enabled: true,
        allowedProcesses: ['notepad.exe', 'code.exe'],
        minIntervalMs: 400,
        maxActionsPerMinute: 20,
      })
    })
  })
})
