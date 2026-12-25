import fs from 'node:fs'
import path from 'node:path'
import { throwIfAborted } from '../../core/utils/abort.js'
import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { COMMAND_PTY_MAX_COLS, COMMAND_PTY_MAX_ROWS, COMMAND_PTY_MIN_COLS, COMMAND_PTY_MIN_ROWS, commandJobs, type CommandJobScope } from '../../core/command-jobs/index.js'
import { getWorkspaceRuntimeMode } from '../../runtime/workspace-runtime.js'
import { APPROVE_NPM_BUILD, npmBuildIdentity, offersNpmBuildApproval } from '../../runtime/npm-build-approval.js'
import { MANAGED_KEYS } from '../../core/runtime-profile.js'
import { loadNetworkPolicy } from '../../security/network-policy.js'
import { auditLogStore } from '../../security/audit-log.js'
import { policyEngine, getSecurityMode, resolveCommandSandbox, type PolicyDecision } from '../../security/policy-engine.js'
import { resolveWindowsSandboxRunner } from '../../core/command-jobs/windows-sandbox-runner.js'
import { resolveActiveSandboxAdapter } from '../../core/sandbox/registry.js'
import { classifySandboxDenial, classifySandboxTimeout, detectWindowsAppContainerPipeHangCommand, type SandboxDenialCategory } from '../../core/sandbox/denial-classifier.js'
import { workspaceManager } from '../../workspace/index.js'
import { commandLooksLikeShellLine, createCommandLaunchPlan } from '../../core/command-jobs/launch-plan.js'
import { createCommandChangeObserver } from './command-change-observer.js'
import { formatCommandReceipt, readCommandReceipt, type CommandReceiptResult } from './command-receipt.js'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'
import { createCommandEnvironment } from './command-environment.js'
import { captureBuildSource, resolveSourceChangeChoice, sourceChangePendingAction, verifySourceSnapshot, type BuildSourceSnapshot, type SourceChangeChoice, type SourceChangeWait } from '../../runtime/source-change-protocol.js'
import { isSourceChangeProtectionEnabled } from '../../security/source-change-policy.js'
import { getSourceChangeWaitStatus, SOURCE_CHANGE_WAIT_DEFAULTS } from '../../runtime/source-change-wait.js'

export interface CMDToolOptions { timeoutMs?: number; allowedCommands?: string[] }
interface CommandArgs { command: string; args?: string[]; cwd?: string; timeoutMs?: number; background?: boolean; interactive?: boolean; pty?: boolean; cols?: number; rows?: number; unsandboxed?: boolean; escalationReason?: string }

async function localNpmBuild(ctx: AgentContext, args: CommandArgs) {
  try {
    if (process.platform !== 'win32' || process.env.AETHER_SANDBOX_STRICT === '1' ||
      process.env.AETHER_COMMAND_SANDBOX_DEFAULT || MANAGED_KEYS.has('DEFAULT_SECURITY_MODE') ||
      getWorkspaceRuntimeMode() !== 'host' || getSecurityMode(ctx.tenantId, ctx.sessionId) !== 'standard') return
    const identity = npmBuildIdentity(ctx, workspaceManager.getBindingSnapshot(ctx), args)
    if (!identity || (await loadNetworkPolicy({ strict: true })).sandboxProxyEnabled) return
    return identity
  } catch {
    // If we cannot positively identify the project or policy, do not offer/reuse a grant.
    return undefined
  }
}

function isBuildInvocation(command: string, args: readonly string[]): boolean {
  const name = path.basename(command).toLowerCase().replace(/\.cmd$|\.exe$/i, '')
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') return args.some(arg => /^build(?::|$)/i.test(arg)) || args.includes('run') && args.some(arg => /^build(?::|$)/i.test(arg))
  if (name === 'node' || name === 'tsx' || name === 'ts-node' || name === 'npx') return args.some(arg => /(?:^|[\\/])(?:scripts[\\/])?build(?:\.[cm]?[jt]s)?$/i.test(arg))
  return /(?:^|[\\/])build(?:\.[cm]?[jt]s)?$/i.test(command)
}

function tryBuildSourceSnapshot(cwd: string, command: string, args: readonly string[]): BuildSourceSnapshot | undefined {
  if (!isBuildInvocation(command, args) || !fs.existsSync(path.join(cwd, 'package.json')) || !fs.existsSync(path.join(cwd, 'src'))) return undefined
  try { return captureBuildSource(cwd) } catch { return undefined }
}

/**
 * A source-change receipt can remain visible while a different live command
 * still owns the overlapping workspace.  The receipt intentionally contains
 * only execution identifiers and paths; command text and output stay private.
 */
async function sourceChangeWaitFor(ctx: AgentContext, root: string, snapshot: BuildSourceSnapshot, currentJobId: string): Promise<SourceChangeWait | undefined> {
  const status = await getSourceChangeWaitStatus({ tenantId: ctx.tenantId, root,
    currentSessionId: ctx.rootSessionId ?? ctx.sessionId, currentRunId: ctx.rootRunId ?? ctx.runId,
    currentJobId,
    snapshot, stableWindowMs: SOURCE_CHANGE_WAIT_DEFAULTS.stableWindowMs })
  // Automatic waiting is reserved for a proven overlapping writer. A build
  // can legitimately change generated sources by itself; that case must keep
  // the explicit source-change choices instead of silently retrying.
  if (!status.blockers.length) return undefined
  const reason = status.reason === 'ready' ? 'stable-window' : status.reason
  return { mode: 'external-writer', reason, startedAt: status.observedAt, pollMs: SOURCE_CHANGE_WAIT_DEFAULTS.pollMs,
    stableWindowMs: status.stableWindowMs, blockers: status.blockers }
}

export function commandJobScope(ctx: AgentContext): CommandJobScope {
  return { tenantId: ctx.tenantId, sessionId: ctx.rootSessionId ?? ctx.sessionId,
    ...(ctx.rootSessionId && ctx.rootSessionId !== ctx.sessionId ? { ownerSessionId: ctx.sessionId, ownerRunId: ctx.runId } : {}) }
}

function pipeHangPreflightBlock(
  pipeHangMatch: string,
  decision: PolicyDecision,
): { blocked: ToolResult; decision: PolicyDecision } {
  return {
    blocked: {
      success: false,
      error: 'COMMAND_SANDBOX_PIPE_UNSUPPORTED',
      output: `当前 Windows AppContainer OS 沙箱禁止创建全局命名管道（\\\\.\\pipe\\uv\\*），\`${pipeHangMatch}\` 会因 Node/libuv 建管重试陷入忙等且内部超时不生效，本次未启动。请改用 execute_cmd 并设置 unsandboxed=true 与具体的 escalationReason（说明需运行测试或启动浏览器），向用户申请单次脱离沙箱在宿主执行。`,
      metadata: {
        blocked: true,
        sandboxUnavailable: false,
        sandboxErrorCode: 'COMMAND_SANDBOX_PIPE_UNSUPPORTED',
        blockedCategory: 'ipc_pipe',
        matchedCommand: pipeHangMatch,
      },
    },
    decision,
  }
}

function sandboxIntegrityHardBlock(detail?: string): ToolResult {
  return {
    success: false,
    error: 'SANDBOX_INTEGRITY_MISMATCH',
    output: `OS 沙箱运行器完整性校验失败（SANDBOX_INTEGRITY_MISMATCH），已强制阻断执行${detail ? `：${detail}` : ''}`,
    metadata: {
      blocked: true,
      sandboxUnavailable: true,
      sandboxErrorCode: 'SANDBOX_INTEGRITY_MISMATCH',
    },
  }
}

function sandboxUnavailableConfirmation(
  args: CommandArgs,
  decision: PolicyDecision,
  sandboxErrorCode: string,
  detail?: string,
): ToolResult {
  const scope = decision.sandbox?.mode === 'workspace-write' ? '工作区可写' : '只读'
  const reason = `OS ${scope}沙箱不可用（${sandboxErrorCode}）。本次未执行，普通确认不会解除沙箱限制。${detail ? `详情：${detail}` : ''}`
  return {
    success: false,
    needsConfirmation: true,
    pendingAction: {
      type: 'confirm_command',
      command: args.command,
      args: args.args ?? [],
      cwd: args.cwd,
      background: args.background ?? false,
      timeoutMs: args.timeoutMs,
      reason,
      ruleId: decision.ruleId,
      ruleName: decision.ruleName,
    },
    metadata: {
      sandboxUnavailable: true,
      sandboxErrorCode,
    },
    output: `该命令需要用户确认: ${reason}`,
  }
}

async function evaluateCommandPreflight(
  rawArgs: unknown,
  ctx: AgentContext,
  options?: { consumeGuardianApproval?: boolean },
): Promise<{ blocked?: ToolResult; decision?: PolicyDecision }> {
  const args = rawArgs as CommandArgs
  if (!args || typeof args.command !== 'string' || !args.command.trim() || args.command.includes('\0') ||
    (args.args !== undefined && (!Array.isArray(args.args) || args.args.some(value => typeof value !== 'string' || value.includes('\0')))) ||
    (args.cwd !== undefined && (typeof args.cwd !== 'string' || !args.cwd || args.cwd.includes('\0'))) ||
    (args.background !== undefined && typeof args.background !== 'boolean') ||
    (args.interactive !== undefined && typeof args.interactive !== 'boolean') ||
    (args.pty !== undefined && typeof args.pty !== 'boolean') ||
    (args.cols !== undefined && (typeof args.cols !== 'number' || !Number.isFinite(args.cols))) ||
    (args.rows !== undefined && (typeof args.rows !== 'number' || !Number.isFinite(args.rows))) ||
    (args.timeoutMs !== undefined && (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) ||
    (args.unsandboxed !== undefined && typeof args.unsandboxed !== 'boolean') ||
    (args.escalationReason !== undefined && (typeof args.escalationReason !== 'string' || args.escalationReason.includes('\0')))) {
    return { blocked: { success: false, output: '命令参数无效：command/cwd 必须为字符串，args 为字符串数组，background/interactive/pty/unsandboxed 为布尔值，escalationReason 为字符串，cols/rows/timeoutMs 为有效数字', error: 'COMMAND_INVALID_ARGUMENTS' } }
  }
  const escalationReason = typeof args.escalationReason === 'string' ? args.escalationReason.trim() : ''
  if (args.unsandboxed === true && (!escalationReason || Array.from(escalationReason).length > 240)) {
    return {
      blocked: {
        success: false,
        error: 'COMMAND_INVALID_ARGUMENTS',
        output: '命令参数无效：当 unsandboxed=true 时必须提供非空 escalationReason（不超过 240 字），说明为何必须脱离 OS 沙箱在宿主执行。',
      },
    }
  }
  if (args.pty === true) {
    let runtimeMode: string | undefined
    try { runtimeMode = getWorkspaceRuntimeMode(process.env) } catch { runtimeMode = undefined }
    if (runtimeMode === 'docker') {
      return {
        blocked: {
          success: false,
          error: 'COMMAND_PTY_UNSUPPORTED_IN_DOCKER',
          output: '当前处于 Docker 隔离运行时（AETHER_WORKSPACE_RUNTIME=docker），暂未验证容器 -t/PTY 兼容性，不支持 pty=true；请将 pty 设为 false 后重试。',
        },
      }
    }
  }
  const cwd = path.resolve(workspaceManager.getWorkingDirectory(ctx), args.cwd ?? '.')
  if (commandLooksLikeShellLine(args.command, cwd)) {
    return {
      blocked: {
        success: false, error: 'COMMAND_INVALID_ARGUMENTS',
        output: 'command 必须是可执行文件名或路径，不能填写整行 shell 命令；参数逐项放入 args，文件路径本身不要加引号。' +
          '\n示例：{"command":"node","args":["-v"]}；{"command":"where","args":["python"]}。' +
          '\n运行脚本直接使用 {"command":"node","args":["-e","你的 JavaScript 源码"]}，无需嵌套 cmd 或手工转义源码。' +
          '\n确需 Windows 管道/重定向时使用 {"command":"cmd.exe","args":["/d","/s","/c","完整 shell 脚本"]}。',
      },
    }
  }
  try { createCommandLaunchPlan(args.command, args.args ?? [], cwd, process.env) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'COMMAND_INVALID_ARGUMENTS') {
      return { blocked: { success: false, error: 'COMMAND_INVALID_ARGUMENTS', output: error.message } }
    }
    throw error
  }
  const guardianApproved = Boolean(ctx.currentToolCallId && ctx.guardianApprovedCallIds?.has(ctx.currentToolCallId))
  const decision = await policyEngine.evaluate({ command: args.command, args: args.args ?? [], tenantId: ctx.tenantId,
    // Security mode belongs to the visible root conversation; child agents keep
    // separate sessions for history and job ownership.
    sessionId: ctx.rootSessionId ?? ctx.sessionId,
    // A single-call approval must not fall back to a session grant when its call ID is stale.
    ignoreSessionApproval: ctx.ignoreSessionCommandApproval === true || ctx.approvedToolCallId !== undefined,
    approved: Boolean(ctx.currentToolCallId && ctx.currentToolCallId === ctx.approvedToolCallId) || guardianApproved,
    background: args.background === true, workspaceRoot: workspaceManager.getWorkingDirectory(ctx),
    unsandboxed: args.unsandboxed === true,
    ...(escalationReason ? { escalationReason } : {}) })
  if (guardianApproved && options?.consumeGuardianApproval && ctx.currentToolCallId) {
    ctx.guardianApprovedCallIds?.delete(ctx.currentToolCallId)
  }
  if (decision.action === 'allow') {
    if (decision.sandbox && decision.sandbox.mode !== 'none') {
      try {
        const resolved = await resolveActiveSandboxAdapter()
        if (!resolved.adapter) {
          if (process.platform === 'win32') {
            resolveWindowsSandboxRunner()
          }
          if (decision.sandbox.allowFallback !== true) {
            throw Object.assign(
              new Error(`OS sandbox adapter is unavailable on ${process.platform}`),
              { code: 'SANDBOX_UNAVAILABLE' },
            )
          }
        } else {
          if (args.unsandboxed !== true && resolved.capabilities.mechanism === 'windows-appcontainer') {
            const pipeHangMatch = detectWindowsAppContainerPipeHangCommand(args.command, args.args ?? [])
            if (pipeHangMatch) {
              return pipeHangPreflightBlock(pipeHangMatch, decision)
            }
          }
          if (decision.sandbox.allowFallback !== true) {
            if (args.pty === true && !resolved.capabilities.ptySupported && !resolved.adapter.preparePtyCommand) {
              return {
                blocked: {
                  success: false,
                  error: 'COMMAND_SANDBOX_PTY_UNSUPPORTED',
                  output: `当前平台的 OS 沙箱（${resolved.capabilities.mechanism}）暂不支持 PTY（pty=true）；请将 pty 设为 false 后重试，或由用户确认后在非沙箱下运行。`,
                },
                decision,
              }
            }
            if (decision.sandbox.mode === 'workspace-write' && !resolved.capabilities.workspaceWriteFsEnforced) {
              throw Object.assign(
                new Error(`OS sandbox (${resolved.capabilities.mechanism}) does not enforce workspace-write mode`),
                { code: 'SANDBOX_MODE_UNSUPPORTED' },
              )
            }
          }
        }
      } catch (error) {
        const sandboxErrorCode = error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'SANDBOX_UNAVAILABLE'
        // Tampered sandbox runner MUST hard-fail unconditionally (never downgrade to confirmation or fallback).
        if (sandboxErrorCode === 'SANDBOX_INTEGRITY_MISMATCH') {
          return {
            blocked: sandboxIntegrityHardBlock(error instanceof Error ? error.message : undefined),
            decision,
          }
        }
        if (decision.sandbox.allowFallback !== true) {
          return {
            blocked: sandboxUnavailableConfirmation(args, decision, sandboxErrorCode, error instanceof Error ? error.message : undefined),
            decision,
          }
        }
      }
    }
    return { decision }
  }
  if (decision.action === 'deny') return { blocked: { success: false, output: `命令被策略拒绝: ${decision.reason}`, metadata: { blocked: true } }, decision }
  // Preview the same post-approval policy used by evaluate(); actual enforcement
  // is only known after the command job reports its sandbox status.
  const mode = getSecurityMode(ctx.tenantId, ctx.rootSessionId ?? ctx.sessionId)
  const planned = args.unsandboxed ? undefined : resolveCommandSandbox(args.command, args.args ?? [], mode, 'allow')
  if (args.unsandboxed !== true && planned && planned.mode !== 'none') {
    const pipeHangMatch = detectWindowsAppContainerPipeHangCommand(args.command, args.args ?? [])
    if (pipeHangMatch) {
      try {
        const resolved = await resolveActiveSandboxAdapter()
        if (resolved.adapter && resolved.capabilities.mechanism === 'windows-appcontainer') {
          return pipeHangPreflightBlock(pipeHangMatch, decision)
        }
      } catch {
        // Defer sandbox availability errors to the regular path.
      }
    }
  }
  const isolation = !planned || planned.mode === 'none' ? '批准后将在 OS 沙箱外运行。'
    : '批准后请求' + (planned.mode === 'workspace-write' ? '工作区可写' : '只读') + '沙箱，' +
      (planned.allowFallback ? '沙箱不可用时可能在沙箱外运行。' : '沙箱不可用时不会自动放行。')
  const reason = isolation + ' ' + decision.reason
  const build = decision.policyCategory === 'sandbox_escalation' ? await localNpmBuild(ctx, args) : undefined
  return {
    blocked: {
      success: false, needsConfirmation: true,
      pendingAction: { type: 'confirm_command', command: args.command, args: args.args ?? [], cwd: args.cwd,
        background: args.background ?? false, timeoutMs: args.timeoutMs, reason, ruleId: decision.ruleId, ruleName: decision.ruleName,
        guardianEligible: decision.guardianEligible, policyCategory: decision.policyCategory,
        ...(build ? { npmBuildScope: build.scope } : {}),
        ...(decision.policyCategory === 'sandbox_escalation' ? { sandboxEscalation: { justification: escalationReason } } : {}) },
      output: `该命令需要用户确认: ${reason}`,
    },
    decision,
  }
}

export async function preflightCommand(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult | undefined> {
  return (await evaluateCommandPreflight(rawArgs, ctx, { consumeGuardianApproval: false })).blocked
}

export const cmdTool: Tool = {
  name: 'execute_cmd', displayName: '执行命令',
  description: '按当前策略执行程序及参数，默认不经shell、前台等退出。构建、测试、检查等有限命令请直接前台执行（background=false）直到结束，避免拆后台反复wait_command轮询；仅watch/dev server等常驻进程使用background=true。后台返回jobId，启动不等于成功；command_output分页读取完整输出/退出状态，cancel_command停止。结束（含失败/取消）返回cwd内有界changes/changeTracking；排除依赖/内部目录、链接、超限文件和目录外副作用，可能含并发编辑，须审阅并明确选择回退，非全部副作用可撤回。重启不重跑或接管原进程。',
  preflight: preflightCommand,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '仅程序名/路径，如node或npm；不加引号或参数。Windows支持PATH/PATHEXT的.cmd/.bat。' },
      args: { type: 'array', items: { type: 'string' }, description: '逐项原文，不加shell引号；例["-v"]。Node/Python源码直接跟在-e/-c后。管道/重定向显式用shell解析：Windows command="cmd.exe", args=["/d","/s","/c","脚本"]。' },
      cwd: { type: 'string', description: '工作目录，受工作区策略限制' },
      timeoutMs: { type: 'number', description: '可选正数毫秒；省略则直到退出或取消（Windows AppContainer 前台命令默认上限 10 分钟，可通过 AETHER_WIN_APPCONTAINER_DEFAULT_TIMEOUT_MS 调整或设 <=0 关闭）' },
      background: { type: 'boolean', description: '默认false（构建/测试等有限命令保持false前台直等）；仅watch/常驻服务设true启动后返回jobId' },
      interactive: { type: 'boolean', description: '默认false（关闭stdin，零额外开销）；仅需向运行中的后台进程写入stdin时设为true，随后用write_command_stdin发送输入' },
      pty: { type: 'boolean', description: '默认false；设为true时通过伪终端（Windows ConPTY / POSIX PTY）运行并隐式开启interactive=true' },
      cols: { type: 'integer', minimum: COMMAND_PTY_MIN_COLS, maximum: COMMAND_PTY_MAX_COLS, description: '可选：PTY 初始列宽（默认120，范围20..500），仅在pty=true时生效' },
      rows: { type: 'integer', minimum: COMMAND_PTY_MIN_ROWS, maximum: COMMAND_PTY_MAX_ROWS, description: '可选：PTY 初始行高（默认30，范围5..200），仅在pty=true时生效' },
      unsandboxed: { type: 'boolean', description: '默认false；仅在命令因 OS 沙箱内核限制（如确需访问外网或工作区外路径）失败后，设为true向用户申请单次脱离沙箱在宿主执行（必须同时提供 escalationReason）' },
      escalationReason: { type: 'string', maxLength: 240, description: '当 unsandboxed=true 时必填（≤240字），具体说明为何必须脱离 OS 沙箱在宿主执行以及将访问什么目标' },
    }, required: ['command'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const startedAt = Date.now()
    throwIfAborted(ctx.signal)
    const maxChars = getToolOutputLimit(ctx.toolProfile, ctx)
    // A newly launched job must return its identity plus an honest receipt even
    // if reading logs fails. Reject before side effects when that cannot fit.
    if (maxChars < 1024) return { success: false, error: 'COMMAND_OUTPUT_BUDGET_TOO_SMALL',
      output: 'Command not started. Retry execute_cmd alone with an output allowance of at least 1024 characters.'.slice(0, maxChars) }
    const preflight = await evaluateCommandPreflight(rawArgs, ctx, { consumeGuardianApproval: true })
    if (preflight.blocked) return preflight.blocked
    const decision = preflight.decision
    const { command, args = [], cwd: cwdArg, timeoutMs, background = false, interactive = false, pty = false, cols, rows } = rawArgs as CommandArgs
    const mode = getSecurityMode(ctx.tenantId, ctx.rootSessionId ?? ctx.sessionId)
    workspaceManager.init(ctx)
    const cwd = fs.realpathSync(workspaceManager.resolveSafePath(ctx, cwdArg ?? workspaceManager.getWorkingDirectory(ctx)))
    workspaceManager.resolveSafePath(ctx, cwd)
    throwIfAborted(ctx.signal)
    const sourceAction = ctx.resumeToolCall?.pendingAction?.type === 'source_change' ? ctx.resumeToolCall.pendingAction : undefined
    const sourceChoice = sourceAction ? resolveSourceChangeChoice(sourceAction, ctx.resumeToolCall?.output) : undefined
    if (sourceAction && sourceChoice === 'pause') return { success: false, status: 'interrupted', output: '已暂停构建：外部源码变化仍需重新检查。', error: 'SOURCE_CHANGE_PAUSED', metadata: { sourceChange: { choice: sourceChoice, risk: false } } }
    // A recheck/rebuild choice starts this exact tool call again against a
    // fresh source identity. Full-access approvals never bypass this guard.
    const protectionEnabled = await isSourceChangeProtectionEnabled()
    const buildSnapshot = protectionEnabled ? tryBuildSourceSnapshot(cwd, command, args) : undefined
    // An omitted deadline is unlimited in every profile. A caller can still
    // opt into an explicit positive timeout for a bounded probe.
    if (background && buildSnapshot) return { success: false, status: 'failed', output: '构建源码保护要求前台执行，以便在结束时完成最终版本复核；请将 background 设为 false 后重试。', error: 'SOURCE_GUARD_REQUIRES_FOREGROUND', metadata: { sourceChange: { code: 'SOURCE_GUARD_REQUIRES_FOREGROUND', fileMutationApplied: false } } }
    const timeout = timeoutMs === undefined ? undefined
      : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.floor(timeoutMs)) : undefined)
    const scope = commandJobScope(ctx)
    // Only a sealed user answer from this resumed root turn can cover subsequent
    // ordinary scripts. An explicit unsandboxed request always goes through its
    // own approval, and explicit false always keeps the original sandbox.
    const scopedAnswer = ctx.resumeToolCalls?.find(resume => resume.decision === 'approved' &&
      resume.output === APPROVE_NPM_BUILD && offersNpmBuildApproval(resume.toolCall.name, resume.pendingAction))
    const applying = ctx.approvedToolCallId !== undefined && ctx.approvedToolCallId === ctx.currentToolCallId &&
      ctx.resumeToolCall?.output === APPROVE_NPM_BUILD
    const ordinary = !ctx.approvedToolCallId && (rawArgs as CommandArgs).unsandboxed === undefined &&
      decision?.sandbox?.mode === 'workspace-write' && decision.sandbox.allowFallback === true
    const approval = applying ? ctx.resumeToolCall : ordinary ? scopedAnswer : undefined
    const identity = approval ? await localNpmBuild(ctx, rawArgs as CommandArgs) : undefined
    const build = identity && identity.scope === approval?.pendingAction?.npmBuildScope ? identity : undefined
    if (applying && !build) return { success: false, error: 'COMMAND_BUILD_APPROVAL_STALE',
      output: '构建授权已失效，项目、工具或安全策略已变化。命令未启动，请重新请求。' }
    if (build) await auditLogStore.append({ tenantId: ctx.tenantId, sessionId: ctx.sessionId, category: 'cmd',
      target: [command, ...args].join(' '), decision: 'allow', reason: '用户已授权本轮项目构建与文档脚本在沙箱外执行',
      details: { rootRunId: ctx.rootRunId, turnId: ctx.turnId, approvedBy: approval?.toolCall.id, unsandboxed: true } })
    const sandboxConfig = build ? { mode: 'none' as const } : decision?.sandbox
    let launched: Awaited<ReturnType<typeof commandJobs.start>>
    try {
      launched = await commandJobs.start({ ...scope, ownerSessionId: ctx.sessionId,
        runId: ctx.rootRunId, ownerRunId: ctx.runId, turnId: ctx.turnId ?? ctx.parentConversationId ?? ctx.conversationId, toolCallId: ctx.currentToolCallId,
        command: build?.executable ?? command, args, cwd, background, interactive, pty, cols, rows, timeoutMs: timeout, signal: ctx.signal,
        sandbox: sandboxConfig,
        workspacePaths: ctx.workspacePaths,
        observeChanges: job => createCommandChangeObserver(ctx, cwd, job),
        env: createCommandEnvironment(mode, cwd),
      })
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined
      const sandboxErrorCode = error instanceof Error && 'sandboxErrorCode' in error && typeof (error as { sandboxErrorCode?: unknown }).sandboxErrorCode === 'string'
        ? (error as { sandboxErrorCode: string }).sandboxErrorCode
        : code
      if (code === 'SANDBOX_INTEGRITY_MISMATCH' || sandboxErrorCode === 'SANDBOX_INTEGRITY_MISMATCH') {
        return sandboxIntegrityHardBlock(error instanceof Error ? error.message : undefined)
      }
      if (code === 'COMMAND_SANDBOX_UNAVAILABLE' && decision && sandboxConfig && sandboxConfig.allowFallback !== true) {
        return sandboxUnavailableConfirmation(rawArgs as CommandArgs, decision, sandboxErrorCode ?? code, error instanceof Error ? error.message : undefined)
      }
      if (code === 'COMMAND_SANDBOX_PTY_UNSUPPORTED') {
        return {
          success: false,
          error: 'COMMAND_SANDBOX_PTY_UNSUPPORTED',
          output: error instanceof Error ? error.message : 'OS 沙箱模式与 PTY 互斥。',
        }
      }
      throw error
    }
    if (background) {
      const receipt = formatCommandReceipt(launched, { maxChars })
      return { success: !receipt.error && (launched.status === 'running' || launched.status === 'succeeded'),
        output: receipt.output, error: receipt.error ?? (launched.status === 'failed' ? launched.error?.code : undefined),
        changes: launched.changes,
        metadata: { commandJob: launched, ...(launched.sandbox ? { sandbox: launched.sandbox } : {}) },
        durationMs: Date.now() - startedAt }
    }
    if (ctx.emitCommandJob) {
      try {
        ctx.emitCommandJob(ctx.currentToolCallId && !launched.toolCallId
          ? { ...launched, toolCallId: ctx.currentToolCallId }
          : launched)
      } catch {
        // Best-effort live command snapshot must never fail command execution.
      }
    }
    let unsubscribeOutput: (() => void) | undefined
    if (ctx.emitCommandOutputDelta) {
      const emit = ctx.emitCommandOutputDelta
      try {
        unsubscribeOutput = commandJobs.subscribeOutput(
          launched.jobId,
          event => {
            try { emit(event) } catch {}
          },
          scope,
          { toolCallId: ctx.currentToolCallId },
        )
      } catch {
        // Best-effort live output subscription must never fail command execution.
      }
    }
    let finished: NonNullable<Awaited<ReturnType<typeof commandJobs.wait>>>
    try {
      finished = (await commandJobs.wait(scope, launched.jobId))!
    } finally {
      unsubscribeOutput?.()
    }
    // Preserve the foreground abort contract; the durable job retains all available output.
    throwIfAborted(ctx.signal)
    // Read one budgeted page in reception order. Full output remains durable;
    // the receipt cursor only advances past text actually returned to the model.
    let outputError: string | undefined
    const readResult = async (notice?: string, blockedCategory?: SandboxDenialCategory): Promise<CommandReceiptResult> => {
      const blockedOverhead = blockedCategory ? JSON.stringify({ blockedCategory }).length : 0
      const noticeCost = (notice ? JSON.stringify({ notice }).length - 1 : 0) + blockedOverhead
      let receipt: CommandReceiptResult | null = null
      try { receipt = await readCommandReceipt(scope, launched.jobId, { maxChars: Math.max(1, maxChars - noticeCost) }) }
      catch { outputError = 'COMMAND_OUTPUT_FAILED' }
      if (!receipt?.receipt) {
        outputError ??= receipt?.error ?? 'COMMAND_OUTPUT_EXPIRED'
        // Log delivery failure is separate from process execution. Preserve the
        // new jobId/exit status, changes metadata and any source-change approval;
        // never tell the model to repeat an already executed command.
        const fallbackNotice = [notice, `${outputError}: 命令已执行，请勿重复运行。使用 command_output 和本回执 jobId 从 cursor=0 读取日志；完整文件变化与覆盖限制请在界面审阅。`].filter(Boolean).join('\n')
        const overhead = JSON.stringify({ notice: fallbackNotice }).length - 1 + blockedOverhead
        const fallback = formatCommandReceipt({ ...finished, changes: undefined, changeTracking: undefined }, { maxChars: maxChars - overhead })
        if (!fallback.receipt) throw new Error('Minimum command execution receipt budget violated')
        const annotated = {
          ...fallback.receipt,
          ...(blockedCategory && fallback.receipt.sandbox ? { sandbox: { ...fallback.receipt.sandbox, blockedCategory } } : {}),
          notice: fallbackNotice,
        }
        return { job: finished, receipt: annotated, output: JSON.stringify(annotated) }
      }
      if (!notice && !blockedCategory) return receipt
      const annotated = {
        ...receipt.receipt,
        ...(blockedCategory && receipt.receipt.sandbox ? { sandbox: { ...receipt.receipt.sandbox, blockedCategory } } : {}),
        ...(notice ? { notice } : {}),
      }
      return { ...receipt, receipt: annotated, output: JSON.stringify(annotated) }
    }
    let sourceChange: { choice: SourceChangeChoice; risk: boolean } | undefined
    if (buildSnapshot) {
      try {
        const check = verifySourceSnapshot(buildSnapshot)
        if (check.changed) {
          const wait = await sourceChangeWaitFor(ctx, buildSnapshot.root, check.after as BuildSourceSnapshot, finished.jobId)
          const pending = sourceChangePendingAction(check, { phase: 'build', operation: 'execute_cmd', wait })
          const notice = [wait ? '检测到其他会话仍在修改同一源码目录，已自动等待其结束；结束后将重新校验并继续。' : '',
            sourceChoice ? `构建重试后再次检测到源码变化（上次选择 ${sourceChoice}）。请选择下一步；构建结果仍未被信任。` : '构建期间检测到外部源码变化。请选择 pause、recheck、rebuild 或 skip；构建结果未被信任。'].filter(Boolean).join('\n')
          const receipt = await readResult(notice)
          return { success: false, status: 'waiting', needsConfirmation: true,
            output: receipt.output,
            error: 'SOURCE_CHANGED_DURING_BUILD', pendingAction: pending, changes: finished.changes,
            metadata: { commandJob: finished, sourceChange: { code: 'SOURCE_CHANGED_DURING_BUILD', previousChoice: sourceChoice, choices: pending.choices, fileMutationApplied: false, ...(wait ? { wait } : {}) }, exitCode: finished.exitCode, signal: finished.signal,
              ...(outputError ? { commandOutputError: outputError } : {}) }, durationMs: Date.now() - startedAt }
        } else if (sourceChoice) sourceChange = { choice: sourceChoice, risk: sourceChoice === 'skip' }
      } catch (error) {
        return { success: false, status: 'failed', output: `SOURCE_RECHECK_FAILED: ${error instanceof Error ? error.message : String(error)}`,
          error: 'SOURCE_RECHECK_FAILED', metadata: { commandJob: finished, sourceChange: { choice: sourceChoice, risk: sourceChoice === 'skip', finalVerification: 'failed' } }, durationMs: Date.now() - startedAt }
      }
    }
    let sandboxDenial: ReturnType<typeof classifySandboxDenial>
    if ((finished.status === 'failed' || finished.status === 'timed_out') && finished.sandbox?.enforced) {
      try {
        const tailPage = await commandJobs.output(scope, launched.jobId, { tail: true, maxChars: 8192 })
        const entries = tailPage?.entries ?? []
        const stderrText = entries.filter(e => e.stream === 'stderr').map(e => e.text).join('')
        const allText = entries.map(e => e.text).join('')
        sandboxDenial = finished.status === 'timed_out'
          ? classifySandboxTimeout(finished.sandbox, finished.status, command, args, allText)
          : classifySandboxDenial(finished.sandbox, finished.exitCode, stderrText || allText)
      } catch {
        // Best-effort denial classification must never break receipt delivery.
      }
    }
    const combinedNotice = [
      build ? '用户已授权本轮项目构建和文档脚本在沙箱外执行。后续 npm run build、docs:check、docs:review 请直接调用，不传 unsandboxed。' : '',
      sourceChange ? `[source-change] choice=${sourceChange.choice}; risk=${sourceChange.risk}` : '',
      sandboxDenial?.notice ?? '',
    ].filter(Boolean).join('\n') || undefined
    const receipt = await readResult(combinedNotice, sandboxDenial?.category)
    return { success: !receipt.error && finished.status === 'succeeded', output: receipt.output,
      error: receipt.error ?? (finished.status === 'succeeded' ? undefined : finished.error?.code),
      changes: finished.changes,
      metadata: { commandJob: finished, exitCode: finished.exitCode, signal: finished.signal,
        ...(finished.sandbox ? { sandbox: { ...finished.sandbox, ...(sandboxDenial ? { blockedCategory: sandboxDenial.category } : {}) } } : {}),
        outputTruncated: receipt.receipt?.truncated ?? true, ...(outputError ? { commandOutputError: outputError } : {}), ...(sourceChange ? { sourceChange } : {}) },
      durationMs: Date.now() - startedAt }
  },
}
