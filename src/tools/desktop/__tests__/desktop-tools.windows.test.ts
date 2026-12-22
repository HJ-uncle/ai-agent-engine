import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { imageToolPayload } from '../../../core/utils/multimodal-context.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { skillsRegistry } from '../../../skills/index.js'
import { CORE_MODEL_TOOLS, selectRequestTools } from '../../model-tool-loading.js'
import { createToolRegistry } from '../../registry-factory.js'
import { createDesktopTools, DESKTOP_TOOL_NAMES } from '../desktop-tools.js'
import { resetDesktopGuardrailState } from '../guardrails.js'
import type { DesktopListWindowsResult, DesktopWindowInfo } from '../helper-client.js'

const isWin32 = process.platform === 'win32'
const TENANT_ID = 'desktop-tools-test-tenant'
const SESSION_ID = 'desktop-tools-test-session'

vi.mock('../../../storage/mcp/mcp-config.js', () => ({ listServers: () => [] }))

function makeAgentContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    tenantId: TENANT_ID,
    sessionId: SESSION_ID,
    workspaceDir: process.cwd(),
    tools: {} as AgentContext['tools'],
    history: {} as AgentContext['history'],
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as AgentContext['logger'],
    currentToolCallId: 'tool-call-1',
    ...overrides,
  }
}

beforeEach(() => {
  resetDesktopGuardrailState()
  clearSecurityMode(TENANT_ID, SESSION_ID)
  vi.spyOn(skillsRegistry, 'getSkills').mockReturnValue([])
})

afterEach(() => {
  resetDesktopGuardrailState()
  clearSecurityMode(TENANT_ID, SESSION_ID)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe.skipIf(!isWin32)('desktop CUA tools on Windows (readonly real + action dryRun only)', () => {
  const tools = createDesktopTools({ config: { minIntervalMs: 0, maxActionsPerMinute: 100 } })
  const byName = (name: string) => {
    const found = tools.find(t => t.name === name)
    if (!found) throw new Error(`Missing tool ${name}`)
    return found
  }

  it('executes real readonly observation: list_windows, screenshot (multimodal dataUrl), ui_tree', async () => {
    setSecurityMode(TENANT_ID, SESSION_ID, 'standard')
    const ctx = makeAgentContext()

    // 1. desktop_list_windows (real)
    const listRes = await byName('desktop_list_windows').execute({ maxResults: 20 }, ctx)
    expect(listRes.success, listRes.output).toBe(true)
    const listData = JSON.parse(listRes.output) as DesktopListWindowsResult
    expect(listData.virtualScreen.width).toBeGreaterThan(0)
    expect(Array.isArray(listData.windows)).toBe(true)

    // 2. desktop_screenshot (real primary screen, scaled down for speed)
    const shotRes = await byName('desktop_screenshot').execute(
      { target: 'primary', format: 'jpeg', quality: 60, maxWidth: 640, maxHeight: 360 },
      ctx,
    )
    expect(shotRes.success, shotRes.output).toBe(true)
    expect(typeof shotRes.metadata?.dataUrl).toBe('string')
    expect(String(shotRes.metadata?.dataUrl)).toMatch(/^data:image\/jpeg;base64,/)
    // Verify compatibility with multimodal-context.ts imageToolPayload pipeline
    const multimodalPayload = imageToolPayload(shotRes.output)
    expect(multimodalPayload).toBeDefined()
    expect(multimodalPayload?.dataUrl).toBe(shotRes.metadata?.dataUrl)
    expect(multimodalPayload?.imageSize.width).toBeLessThanOrEqual(640)

    // 3. desktop_ui_tree (real bounded traversal of foreground window)
    const treeRes = await byName('desktop_ui_tree').execute({ maxDepth: 2, maxNodes: 20 }, ctx)
    expect(treeRes.success, treeRes.output).toBe(true)
    const treeData = JSON.parse(treeRes.output)
    expect(treeData.nodeCount).toBeGreaterThan(0)
    expect(treeData.nodeCount).toBeLessThanOrEqual(20)
    expect(treeData.tree).toBeTruthy()
  })

  it('executes action tools ONLY with dryRun: true (never sends real input to user desktop)', async () => {
    setSecurityMode(TENANT_ID, SESSION_ID, 'full-access')
    const ctx = makeAgentContext()

    // Click dryRun inside virtual screen
    const clickRes = await byName('desktop_click').execute(
      { x: 100, y: 100, button: 'left', clickCount: 1, dryRun: true },
      ctx,
    )
    expect(clickRes.success, clickRes.output).toBe(true)
    expect(JSON.parse(clickRes.output)).toMatchObject({ ok: true, dryRun: true, op: 'click', x: 100, y: 100 })

    // Click dryRun out of bounds -> rejected by helper coordinate check
    const oobClick = await byName('desktop_click').execute(
      { x: 999_999, y: 999_999, dryRun: true },
      ctx,
    )
    expect(oobClick.success).toBe(false)
    expect(oobClick.metadata?.code).toBe('COORDINATE_OUT_OF_BOUNDS')

    // Type dryRun with Chinese + ASCII
    const typeRes = await byName('desktop_type').execute(
      { text: '你好 Aether 桌面测试', submit: false, dryRun: true },
      ctx,
    )
    expect(typeRes.success, typeRes.output).toBe(true)
    expect(JSON.parse(typeRes.output)).toMatchObject({ ok: true, dryRun: true, op: 'type', utf16Length: 14 })

    // Hotkey dryRun safe combination
    const hotkeyRes = await byName('desktop_hotkey').execute(
      { keys: ['Ctrl', 'C'], dryRun: true },
      ctx,
    )
    expect(hotkeyRes.success, hotkeyRes.output).toBe(true)
    expect(JSON.parse(hotkeyRes.output)).toMatchObject({ ok: true, dryRun: true, op: 'hotkey', normalizedKeys: ['ctrl', 'c'] })

    // Hotkey dangerous combination blocked by guardrail
    const blockedHotkey = await byName('desktop_hotkey').execute(
      { keys: ['Ctrl', 'Alt', 'Del'], dryRun: true },
      ctx,
    )
    expect(blockedHotkey.success).toBe(false)
    expect(blockedHotkey.metadata?.code).toBe('DESKTOP_CUA_BLOCKED_HOTKEY')

    // Scroll dryRun
    const scrollRes = await byName('desktop_scroll').execute(
      { deltaY: 120, dryRun: true },
      ctx,
    )
    expect(scrollRes.success, scrollRes.output).toBe(true)
    expect(JSON.parse(scrollRes.output)).toMatchObject({ ok: true, dryRun: true, op: 'scroll', deltaY: 120 })

    // Focus window dryRun using a real non-sensitive window handle
    const listRes = await byName('desktop_list_windows').execute({ maxResults: 20 }, ctx)
    const windows = (JSON.parse(listRes.output) as DesktopListWindowsResult).windows
    const nonSensitive = windows.find(w => !w.isSensitive)
    if (nonSensitive) {
      const focusRes = await byName('desktop_focus_window').execute(
        { hwnd: nonSensitive.hwnd, dryRun: true },
        ctx,
      )
      expect(focusRes.success, focusRes.output).toBe(true)
      expect(JSON.parse(focusRes.output)).toMatchObject({ ok: true, dryRun: true, op: 'focus_window' })
    }
  })

  it('enforces standard-mode preflight confirmation, one-time approval, and TOCTOU check with mocked helper', async () => {
    setSecurityMode(TENANT_ID, SESSION_ID, 'standard')

    let currentFg: DesktopWindowInfo = {
      hwnd: 555,
      hwndHex: '0x22B',
      pid: 999,
      processName: 'notepad.exe',
      title: 'Notes',
      className: 'Notepad',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      isForeground: true,
      isMinimized: false,
      isSensitive: false,
    }
    const helperCalls: string[] = []
    const mockedTools = createDesktopTools({
      config: { minIntervalMs: 0 },
      invokeHelper: async (req) => {
        helperCalls.push(req.op)
        if (req.op === 'list_windows') {
          return {
            ok: true,
            virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 },
            foregroundWindow: currentFg,
            count: 1,
            windows: [currentFg],
          } as never
        }
        return { ok: true, dryRun: true, op: req.op, foregroundWindow: currentFg } as never
      },
    })
    const clickTool = mockedTools.find(t => t.name === 'desktop_click')!

    // Step 1: Unapproved preflight returns needsConfirmation + pendingAction
    const preflightRes = await clickTool.preflight!(
      { x: 100, y: 100, dryRun: true },
      makeAgentContext({ currentToolCallId: 'click-std-1' }),
    )
    expect(preflightRes?.needsConfirmation).toBe(true)
    expect(preflightRes?.pendingAction).toMatchObject({
      type: 'desktop_cua_action',
      toolName: 'desktop_click',
      foregroundWindow: { hwnd: 555, processName: 'notepad.exe' },
    })

    // Step 2: Approved & same foreground window -> preflight passes & execute runs
    const approvedCtx = makeAgentContext({
      currentToolCallId: 'click-std-1',
      approvedToolCallId: 'click-std-1',
      resumeToolCall: {
        toolCall: { id: 'click-std-1', name: 'desktop_click', args: { x: 100, y: 100, dryRun: true } },
        decision: 'approved',
        pendingAction: preflightRes!.pendingAction,
      },
    })
    expect(await clickTool.preflight!({ x: 100, y: 100, dryRun: true }, approvedCtx)).toBeUndefined()
    const execRes = await clickTool.execute({ x: 100, y: 100, dryRun: true }, approvedCtx)
    expect(execRes.success).toBe(true)
    expect(helperCalls.filter(op => op === 'click')).toHaveLength(1)

    // Step 3: Approved new call but foreground window switched -> TOCTOU mismatch denies without calling click
    currentFg = { ...currentFg, hwnd: 777, processName: 'powershell.exe', title: 'PowerShell' }
    const toctouCtx = makeAgentContext({
      currentToolCallId: 'click-std-2',
      approvedToolCallId: 'click-std-2',
      resumeToolCall: {
        toolCall: { id: 'click-std-2', name: 'desktop_click', args: { x: 100, y: 100, dryRun: true } },
        decision: 'approved',
        pendingAction: preflightRes!.pendingAction,
      },
    })
    const toctouRes = await clickTool.execute({ x: 100, y: 100, dryRun: true }, toctouCtx)
    expect(toctouRes.success).toBe(false)
    expect(toctouRes.metadata?.code).toBe('DESKTOP_CUA_TOCTOU_MISMATCH')
    expect(helperCalls.filter(op => op === 'click')).toHaveLength(1)
  })

  it('registers desktop_* tools only when explicitly enabled and never for managed child accounts', async () => {
    vi.stubEnv('OSM_MODE', 'balanced')

    // Default (disabled): 0 desktop_* tools
    vi.stubEnv('AETHER_DESKTOP_CUA_ENABLED', '')
    const defaultReg = await createToolRegistry({ securityContext: { tenantId: 'default', sessionId: 's1' } })
    const defaultNames = defaultReg.registry.list().map(t => t.name)
    expect(defaultNames.filter(n => DESKTOP_TOOL_NAMES.has(n))).toEqual([])

    // Enabled on win32 for normal tenant: all 8 registered, all optional / loaded on-demand under 'Desktop'
    vi.stubEnv('AETHER_DESKTOP_CUA_ENABLED', '1')
    const enabledReg = await createToolRegistry({ securityContext: { tenantId: 'default', sessionId: 's2' } })
    const enabledNames = enabledReg.registry.list().map(t => t.name)
    expect(enabledNames.filter(n => DESKTOP_TOOL_NAMES.has(n)).sort()).toEqual([...DESKTOP_TOOL_NAMES].sort())

    // Not in initial CORE_MODEL_TOOLS; exposed in load_tools Desktop catalogue
    expect([...DESKTOP_TOOL_NAMES].some(n => CORE_MODEL_TOOLS.has(n))).toBe(false)
    const initialTools = selectRequestTools(
      enabledReg.registry.list(),
      new Set(enabledReg.registry.modelToolLoadingCandidates()),
      new Set(),
      [],
      true,
    )
    expect(initialTools.some(t => DESKTOP_TOOL_NAMES.has(t.name))).toBe(false)
    const loadToolsDef = initialTools.find(t => t.name === 'load_tools')
    expect(loadToolsDef?.description).toContain('Desktop: desktop_list_windows')

    // Managed child account: still 0 desktop_* tools even when enabled
    const childReg = await createToolRegistry({
      securityContext: { tenantId: 'account_child_12345678-1234-1234-1234-123456789abc', sessionId: 's3' },
    })
    expect(childReg.registry.list().map(t => t.name).filter(n => DESKTOP_TOOL_NAMES.has(n))).toEqual([])
  })
})
