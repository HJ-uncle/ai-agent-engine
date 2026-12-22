import type { AgentContext, Tool, ToolResult } from '../../core/agent-context/types.js'
import {
  DesktopCuaHelperError,
  invokeDesktopCuaHelper,
  type DesktopActionResult,
  type DesktopCuaRequest,
  type DesktopListWindowsResult,
  type DesktopScreenshotResult,
  type DesktopUiTreeResult,
  type DesktopWindowInfo,
  type InvokeDesktopCuaOptions,
} from './helper-client.js'
import {
  checkBlockedDesktopHotkey,
  DESKTOP_ACTION_TOOLS,
  DESKTOP_READONLY_TOOLS,
  DESKTOP_TOOL_NAMES,
  evaluateDesktopGuardrail,
  guardrailDecisionToToolResult,
  sanitizeWindowForReadonly,
  type DesktopCuaRuntimeConfig,
} from './guardrails.js'
import { getSecurityMode } from '../../security/policy-engine.js'

export type DesktopHelperInvoker = <T = Record<string, unknown>>(
  request: DesktopCuaRequest,
  options?: InvokeDesktopCuaOptions,
) => Promise<T>

export interface CreateDesktopToolsOptions {
  invokeHelper?: DesktopHelperInvoker
  config?: Partial<DesktopCuaRuntimeConfig>
  now?: () => number
  timeoutMs?: number
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {}
}

function toHelperFailure(error: unknown): ToolResult {
  if (error instanceof DesktopCuaHelperError) {
    return {
      success: false,
      status: error.code === 'DESKTOP_CUA_ABORTED' ? 'cancelled' : 'failed',
      output: error.message,
      error: error.message,
      metadata: {
        code: error.helperCode ?? error.code,
        helperErrorCode: error.code,
        operationPerformed: false,
        ...(error.details ? { details: error.details } : {}),
      },
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    success: false,
    status: 'failed',
    output: message,
    error: message,
    metadata: {
      code: 'DESKTOP_CUA_ERROR',
      operationPerformed: false,
    },
  }
}

async function probeDesktopContext(
  invokeHelper: DesktopHelperInvoker,
  args: Record<string, unknown>,
  ctx: AgentContext,
  timeoutMs?: number,
): Promise<{ foregroundWindow: DesktopWindowInfo | null; targetWindow: DesktopWindowInfo | null }> {
  const listRes = await invokeHelper<DesktopListWindowsResult>(
    { op: 'list_windows', includeMinimized: true, maxResults: 200 },
    { signal: ctx.signal, timeoutMs },
  )
  const foregroundWindow = listRes.foregroundWindow ?? null
  let targetWindow: DesktopWindowInfo | null = null
  if (args.hwnd !== undefined && args.hwnd !== null) {
    const rawHwnd = String(args.hwnd).trim()
    const parsedHwnd = rawHwnd.toLowerCase().startsWith('0x')
      ? Number.parseInt(rawHwnd.slice(2), 16)
      : Number(rawHwnd)
    if (Number.isFinite(parsedHwnd)) {
      targetWindow = listRes.windows.find(w => w.hwnd === parsedHwnd) ?? null
    }
  }
  return { foregroundWindow, targetWindow }
}

async function runGuardrailStage(
  toolName: string,
  args: Record<string, unknown>,
  ctx: AgentContext,
  stage: 'preflight' | 'execute',
  options: {
    invokeHelper: DesktopHelperInvoker
    config?: Partial<DesktopCuaRuntimeConfig>
    now?: () => number
    timeoutMs?: number
    needsWindowProbe: boolean
  },
): Promise<ToolResult | undefined> {
  // Fast-path static checks before spawning helper (AbortSignal, safe mode, dangerous hotkeys).
  // Window-dependent checks (sensitive blacklist, allowlist, TOCTOU) run after probing live windows.
  if (ctx.signal?.aborted) {
    return guardrailDecisionToToolResult({
      decision: 'deny',
      code: 'DESKTOP_CUA_ABORTED',
      message: '桌面操作已被取消（AbortSignal 急停触发）。',
    })
  }
  if (getSecurityMode(ctx.tenantId, ctx.sessionId) === 'safe') {
    return guardrailDecisionToToolResult({
      decision: 'deny',
      code: 'DESKTOP_CUA_SAFE_MODE_DENIED',
      message: '当前处于安全模式（safe），禁止越出工作区访问或操控 Windows 桌面。请切换至标准模式（standard）或完全访问模式（full-access）。',
    })
  }
  if (toolName === 'desktop_hotkey') {
    const keys = Array.isArray(args.keys) ? args.keys.map(String) : []
    const hotkeyCheck = checkBlockedDesktopHotkey(keys)
    if (hotkeyCheck.blocked) {
      return guardrailDecisionToToolResult({
        decision: 'deny',
        code: 'DESKTOP_CUA_BLOCKED_HOTKEY',
        message: `高危系统热键已被硬拦截：${hotkeyCheck.reason}`,
        details: { normalizedKeys: hotkeyCheck.normalized },
      })
    }
  }

  let foregroundWindow: DesktopWindowInfo | null = null
  let targetWindow: DesktopWindowInfo | null = null
  if (options.needsWindowProbe) {
    try {
      const probed = await probeDesktopContext(options.invokeHelper, args, ctx, options.timeoutMs)
      foregroundWindow = probed.foregroundWindow
      targetWindow = probed.targetWindow
    } catch (error) {
      return toHelperFailure(error)
    }
  }

  const decision = evaluateDesktopGuardrail({
    toolName,
    args,
    ctx,
    foregroundWindow,
    targetWindow,
    config: options.config,
    now: options.now,
    consumeApproval: stage === 'execute',
    recordAction: stage === 'execute',
  })

  if (decision.decision !== 'allow') {
    return guardrailDecisionToToolResult(decision)
  }
  return undefined
}

export function createDesktopTools(options: CreateDesktopToolsOptions = {}): Tool[] {
  const invokeHelper: DesktopHelperInvoker = options.invokeHelper ?? invokeDesktopCuaHelper
  const guardOpts = {
    invokeHelper,
    config: options.config,
    now: options.now,
    timeoutMs: options.timeoutMs,
  }

  const listWindowsTool: Tool = {
    name: 'desktop_list_windows',
    displayName: '列出桌面窗口',
    description: '只读列出当前 Windows 桌面可见窗口（自动过滤 UWP 隐藏/Cloaked 窗口，敏感进程窗口标题脱敏）。用于定位目标窗口句柄、进程名、坐标范围与前台状态。',
    executionMode: 'readonly',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeMinimized: { type: 'boolean', default: false, description: '是否包含已最小化窗口。' },
        processName: { type: 'string', minLength: 1, maxLength: 128, description: '按进程名精确筛选（可省略 .exe）。' },
        titleContains: { type: 'string', minLength: 1, maxLength: 200, description: '按窗口标题子串不区分大小写筛选。' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: '最大返回窗口数量（默认 50，上限 200）。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_list_windows', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: false,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_list_windows', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: false,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopListWindowsResult>(
          {
            op: 'list_windows',
            includeMinimized: Boolean(args.includeMinimized),
            ...(typeof args.processName === 'string' ? { processName: args.processName } : {}),
            ...(typeof args.titleContains === 'string' ? { titleContains: args.titleContains } : {}),
            ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        const sanitizedWindows = res.windows.map(sanitizeWindowForReadonly)
        const sanitizedForeground = res.foregroundWindow ? sanitizeWindowForReadonly(res.foregroundWindow) : null
        return {
          success: true,
          status: 'succeeded',
          output: JSON.stringify({
            virtualScreen: res.virtualScreen,
            foregroundWindow: sanitizedForeground,
            count: sanitizedWindows.length,
            windows: sanitizedWindows,
          }),
        }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const screenshotTool: Tool = {
    name: 'desktop_screenshot',
    displayName: '截取桌面画面',
    description: '只读截取 Windows 桌面、指定显示器、窗口或矩形区域图像（返回 PNG/JPEG dataUrl 及虚拟屏幕与截图坐标系元数据，敏感进程窗口将被拒绝）。',
    executionMode: 'readonly',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', enum: ['primary', 'all', 'monitor', 'window', 'region'], default: 'primary', description: '截图范围：主屏、全虚拟屏、指定显示器、窗口或矩形区域。' },
        monitorIndex: { type: 'integer', minimum: 0, description: 'target=monitor 时的显示器序号（从 0 开始）。' },
        hwnd: { anyOf: [{ type: 'integer' }, { type: 'string', minLength: 1, maxLength: 32 }], description: 'target=window 时的目标窗口句柄（支持整数或 0x 十六进制）。' },
        region: {
          type: 'object',
          additionalProperties: false,
          required: ['x', 'y', 'width', 'height'],
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
          },
          description: 'target=region 时的虚拟桌面像素矩形。',
        },
        format: { type: 'string', enum: ['png', 'jpeg'], default: 'png', description: '输出图片格式。' },
        quality: { type: 'integer', minimum: 10, maximum: 100, default: 80, description: 'JPEG 压缩质量（10..100）。' },
        maxWidth: { type: 'integer', minimum: 0, maximum: 7680, default: 1920, description: '等比缩放最大宽度（0 表示不缩放）。' },
        maxHeight: { type: 'integer', minimum: 0, maximum: 4320, default: 1080, description: '等比缩放最大高度（0 表示不缩放）。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_screenshot', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_screenshot', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopScreenshotResult>(
          {
            op: 'screenshot',
            target: typeof args.target === 'string' ? args.target : 'primary',
            ...(typeof args.monitorIndex === 'number' ? { monitorIndex: args.monitorIndex } : {}),
            ...(args.hwnd !== undefined ? { hwnd: args.hwnd } : {}),
            ...(args.region && typeof args.region === 'object' ? { region: args.region } : {}),
            ...(typeof args.format === 'string' ? { format: args.format } : {}),
            ...(typeof args.quality === 'number' ? { quality: args.quality } : {}),
            ...(typeof args.maxWidth === 'number' ? { maxWidth: args.maxWidth } : {}),
            ...(typeof args.maxHeight === 'number' ? { maxHeight: args.maxHeight } : {}),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        const ext = res.mimeType === 'image/jpeg' ? 'jpg' : 'png'
        const sanitizedForeground = res.foregroundWindow ? sanitizeWindowForReadonly(res.foregroundWindow) : null
        const description = `Windows desktop screenshot (${res.target}): captureRect=(${res.captureRect.x},${res.captureRect.y},${res.captureRect.width}x${res.captureRect.height}), imageSize=${res.imageSize.width}x${res.imageSize.height}, virtualScreen=(${res.virtualScreen.x},${res.virtualScreen.y},${res.virtualScreen.width}x${res.virtualScreen.height}).`
        return {
          success: true,
          status: 'succeeded',
          output: JSON.stringify({
            filename: `desktop-screenshot.${ext}`,
            mimeType: res.mimeType,
            size: res.byteLength,
            width: res.imageSize.width,
            height: res.imageSize.height,
            dataUrl: res.dataUrl,
            hasDataUrl: true,
            target: res.target,
            virtualScreen: res.virtualScreen,
            captureRect: res.captureRect,
            imageSize: res.imageSize,
            foregroundWindow: sanitizedForeground,
            description,
          }),
          metadata: {
            dataUrl: res.dataUrl,
            mimeType: res.mimeType,
            width: res.imageSize.width,
            height: res.imageSize.height,
            virtualScreen: res.virtualScreen,
            captureRect: res.captureRect,
            imageSize: res.imageSize,
            foregroundWindow: sanitizedForeground,
          },
        }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const uiTreeTool: Tool = {
    name: 'desktop_ui_tree',
    displayName: '读取桌面 UI 自动化树',
    description: '只读遍历指定或当前前台窗口的 Windows UI Automation 控件树（有界深度与节点数；密码框强制脱敏为 [REDACTED]，敏感进程窗口被拒绝）。',
    executionMode: 'readonly',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hwnd: { anyOf: [{ type: 'integer' }, { type: 'string', minLength: 1, maxLength: 32 }], description: '目标窗口句柄；省略时读取当前前台窗口。' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 8, default: 4, description: '最大遍历深度（1..8，默认 4）。' },
        maxNodes: { type: 'integer', minimum: 1, maximum: 500, default: 120, description: '最大返回节点数（1..500，默认 120）。' },
        includeOffscreen: { type: 'boolean', default: false, description: '是否包含屏幕外控件节点。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_ui_tree', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_ui_tree', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopUiTreeResult>(
          {
            op: 'ui_tree',
            ...(args.hwnd !== undefined ? { hwnd: args.hwnd } : {}),
            ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
            ...(typeof args.maxNodes === 'number' ? { maxNodes: args.maxNodes } : {}),
            ...(typeof args.includeOffscreen === 'boolean' ? { includeOffscreen: args.includeOffscreen } : {}),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        return {
          success: true,
          status: 'succeeded',
          output: JSON.stringify({
            window: res.window ? sanitizeWindowForReadonly(res.window) : null,
            nodeCount: res.nodeCount,
            truncated: res.truncated,
            tree: res.tree,
          }),
        }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const focusWindowTool: Tool = {
    name: 'desktop_focus_window',
    displayName: '切换桌面窗口焦点',
    description: '将指定句柄的 Windows 窗口恢复并切换到前台。标准模式下需逐次人工审批；敏感进程窗口会被硬拦截。',
    executionMode: 'serial',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['hwnd'],
      properties: {
        hwnd: { anyOf: [{ type: 'integer' }, { type: 'string', minLength: 1, maxLength: 32 }], description: 'desktop_list_windows 返回的目标窗口句柄。' },
        dryRun: { type: 'boolean', default: false, description: '仅校验参数与安全策略，不实际切换焦点。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_focus_window', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_focus_window', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopActionResult>(
          { op: 'focus_window', hwnd: args.hwnd, dryRun: Boolean(args.dryRun) },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        return { success: true, status: 'succeeded', output: JSON.stringify(res) }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const clickTool: Tool = {
    name: 'desktop_click',
    displayName: '桌面鼠标点击',
    description: '在虚拟桌面物理像素坐标 (x, y) 执行鼠标点击。校验坐标位于虚拟屏幕内且非敏感窗口；标准模式下需逐次人工审批。',
    executionMode: 'serial',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['x', 'y'],
      properties: {
        x: { type: 'integer', description: '虚拟桌面像素横坐标。' },
        y: { type: 'integer', description: '虚拟桌面像素纵坐标。' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left', description: '鼠标按键。' },
        clickCount: { type: 'integer', minimum: 1, maximum: 3, default: 1, description: '点击次数（1=单击，2=双击）。' },
        modifiers: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 16 }, maxItems: 4, description: '可选修饰键，如 ["Ctrl"]。' },
        dryRun: { type: 'boolean', default: false, description: '仅校验参数、坐标与护栏，不发送真实鼠标输入。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_click', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_click', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopActionResult>(
          {
            op: 'click',
            x: args.x,
            y: args.y,
            ...(typeof args.button === 'string' ? { button: args.button } : {}),
            ...(typeof args.clickCount === 'number' ? { clickCount: args.clickCount } : {}),
            ...(Array.isArray(args.modifiers) ? { modifiers: args.modifiers } : {}),
            dryRun: Boolean(args.dryRun),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        return { success: true, status: 'succeeded', output: JSON.stringify(res) }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const typeTool: Tool = {
    name: 'desktop_type',
    displayName: '桌面文本输入',
    description: '使用 Win32 SendInput + KEYEVENTF_UNICODE 向当前前台窗口输入文本（原生支持中文与 Unicode）。标准模式下需逐次人工审批。',
    executionMode: 'serial',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 4000, description: '待输入的文本内容（通过 stdin 传输，绝不暴露在命令行）。' },
        submit: { type: 'boolean', default: false, description: '输入完成后是否追加 Enter 回车键。' },
        dryRun: { type: 'boolean', default: false, description: '仅校验参数与护栏，不发送真实键盘输入。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_type', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_type', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopActionResult>(
          {
            op: 'type',
            text: args.text,
            submit: Boolean(args.submit),
            dryRun: Boolean(args.dryRun),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        return { success: true, status: 'succeeded', output: JSON.stringify(res) }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const hotkeyTool: Tool = {
    name: 'desktop_hotkey',
    displayName: '桌面快捷键',
    description: '向当前前台窗口发送组合键（如 ["Ctrl","C"]），自动保证修饰键释放；硬拦截 Ctrl+Alt+Del/Win+L/Ctrl+Shift+Esc/Win+R/Win+X/Win+U。标准模式下需逐次人工审批。',
    executionMode: 'serial',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['keys'],
      properties: {
        keys: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: { type: 'string', minLength: 1, maxLength: 32 },
          description: '按键组合数组，如 ["Ctrl", "S"] 或 ["Alt", "F4"]。',
        },
        dryRun: { type: 'boolean', default: false, description: '仅校验键名、黑名单与护栏，不发送真实按键。' },
      },
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_hotkey', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_hotkey', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopActionResult>(
          {
            op: 'hotkey',
            keys: args.keys,
            dryRun: Boolean(args.dryRun),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        return { success: true, status: 'succeeded', output: JSON.stringify(res) }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  const scrollTool: Tool = {
    name: 'desktop_scroll',
    displayName: '桌面滚轮滚动',
    description: '在当前位置或指定坐标 (x, y) 发送鼠标滚轮事件（deltaY 正值向下滚动，deltaX 正值向右滚动）。标准模式下需逐次人工审批。',
    executionMode: 'serial',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deltaY: { type: 'integer', minimum: -10000, maximum: 10000, default: 0, description: '垂直滚动量（正值向下，负值向上）。' },
        deltaX: { type: 'integer', minimum: -10000, maximum: 10000, default: 0, description: '水平滚动量（正值向右，负值向左）。' },
        x: { type: 'integer', description: '可选目标横坐标，与 y 成对提供。' },
        y: { type: 'integer', description: '可选目标纵坐标，与 x 成对提供。' },
        dryRun: { type: 'boolean', default: false, description: '仅校验参数与护栏，不发送真实滚轮输入。' },
      },
      anyOf: [{ required: ['deltaY'] }, { required: ['deltaX'] }],
    },
    preflight: async (rawArgs, ctx) => runGuardrailStage('desktop_scroll', asRecord(rawArgs), ctx, 'preflight', {
      ...guardOpts,
      needsWindowProbe: true,
    }),
    execute: async (rawArgs, ctx) => {
      const args = asRecord(rawArgs)
      const blocked = await runGuardrailStage('desktop_scroll', args, ctx, 'execute', {
        ...guardOpts,
        needsWindowProbe: true,
      })
      if (blocked) return blocked
      try {
        const res = await invokeHelper<DesktopActionResult>(
          {
            op: 'scroll',
            deltaY: typeof args.deltaY === 'number' ? args.deltaY : 0,
            deltaX: typeof args.deltaX === 'number' ? args.deltaX : 0,
            ...(typeof args.x === 'number' && typeof args.y === 'number' ? { x: args.x, y: args.y } : {}),
            dryRun: Boolean(args.dryRun),
          },
          { signal: ctx.signal, timeoutMs: options.timeoutMs },
        )
        return { success: true, status: 'succeeded', output: JSON.stringify(res) }
      } catch (error) {
        return toHelperFailure(error)
      }
    },
  }

  return [
    listWindowsTool,
    screenshotTool,
    uiTreeTool,
    focusWindowTool,
    clickTool,
    typeTool,
    hotkeyTool,
    scrollTool,
  ]
}

export const desktopTools: readonly Tool[] = createDesktopTools()
export { DESKTOP_READONLY_TOOLS, DESKTOP_ACTION_TOOLS, DESKTOP_TOOL_NAMES }
