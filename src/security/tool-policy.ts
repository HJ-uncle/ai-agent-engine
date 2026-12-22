import type { AgentContext, Tool, ToolResult } from '../core/agent-context/index.js'
import { getSecurityMode, type SecurityMode } from './policy-engine.js'

export interface OsSandboxCapabilities {
  platform: NodeJS.Platform
  mechanism: 'windows-restricted-token-low-il-job' | 'none'
  /** Windows Low IL (S-1-16-4096) + MIC NO_WRITE_UP genuinely blocks writes to Medium/High IL paths and registry. */
  readOnlyFsEnforced: boolean
  /** Restricted Token (DISABLE_MAX_PRIVILEGE | LUA_TOKEN) + Job Object (KILL_ON_JOB_CLOSE, ACTIVE_PROCESS_LIMIT, UILIMIT_ALL). */
  processAndUiIsolated: boolean
  /** Workspace ACLs are never mutated; selective workspace-write FS enforcement is intentionally false. */
  workspaceWriteFsEnforced: boolean
  /** OS sandbox does not enforce network namespace or firewall isolation. */
  networkIsolated: boolean
  integrityLevel?: 'low'
  integritySid?: string
}

export type CommandSandboxPolicyMode =
  | 'require-readonly-for-auto-allow'
  | 'optional-readonly'
  | 'none'

export interface SecurityModeSandboxPolicy {
  commandSandbox: CommandSandboxPolicyMode
}

export const SECURITY_MODE_SANDBOX_POLICY: Readonly<Record<SecurityMode, SecurityModeSandboxPolicy>> = {
  safe: { commandSandbox: 'require-readonly-for-auto-allow' },
  standard: { commandSandbox: 'optional-readonly' },
  'full-access': { commandSandbox: 'none' },
}

export function getCommandSandboxPolicy(mode: SecurityMode): CommandSandboxPolicyMode {
  return SECURITY_MODE_SANDBOX_POLICY[mode].commandSandbox
}

export function getOsSandboxCapabilities(platform: NodeJS.Platform = process.platform): OsSandboxCapabilities {
  if (platform === 'win32') {
    return {
      platform,
      mechanism: 'windows-restricted-token-low-il-job',
      readOnlyFsEnforced: true,
      processAndUiIsolated: true,
      workspaceWriteFsEnforced: false,
      networkIsolated: false,
      integrityLevel: 'low',
      integritySid: 'S-1-16-4096',
    }
  }
  return {
    platform,
    mechanism: 'none',
    readOnlyFsEnforced: false,
    processAndUiIsolated: false,
    workspaceWriteFsEnforced: false,
    networkIsolated: false,
  }
}

/** Trust attaches to implementations, not model-supplied or extension-supplied names. */
const trustedModes = new WeakMap<Tool, 'readonly' | 'subagent' | 'serial'>()
const orchestrationTools = new WeakSet<Tool>()
/** Name collisions and extension metadata cannot opt into builtin history rewriting. */
export function isTrustedBuiltinTool(tool: Tool): boolean { return trustedModes.has(tool) }
export function trustBuiltinTool<T extends Tool>(tool: T, mode: 'readonly' | 'subagent' | 'serial' = 'serial', options: { orchestration?: boolean } = {}): T {
  trustedModes.set(tool, mode)
  if (options.orchestration) orchestrationTools.add(tool)
  else orchestrationTools.delete(tool)
  return tool
}

/** Joins and cancellation cannot compete with the child operations they must release. */
export function bypassesOrdinaryToolPool(tool: Tool): boolean {
  return orchestrationTools.has(tool) || toolExecutionMode(tool) === 'subagent'
}

export function toolExecutionMode(tool: Tool): 'readonly' | 'subagent' | 'serial' {
  return trustedModes.get(tool) ?? 'serial'
}

export function extensionPolicy(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>): ToolResult | undefined {
  if (getSecurityMode(ctx.tenantId, ctx.sessionId) !== 'safe') return undefined
  const osSandboxCapabilities = getOsSandboxCapabilities()
  return {
    success: false,
    output: '安全模式当前 OS 沙箱仅强制只读文件系统与进程/UI 隔离（不隔离网络或选择性工作区写入），无法约束此扩展的副作用，因此当前不可执行。',
    metadata: {
      blocked: true,
      policy: 'uncontained_extension',
      securityMode: 'safe',
      commandSandbox: SECURITY_MODE_SANDBOX_POLICY.safe.commandSandbox,
      osSandboxCapabilities,
    },
  }
}

export async function preflightTool(tool: Tool, args: unknown, ctx: AgentContext): Promise<ToolResult | undefined> {
  const source = (tool as Tool & { source?: string }).source
  if (!trustedModes.has(tool) && (source === 'skill' || source === 'mcp' || source === 'plugin' || tool.name.startsWith('mcp_'))) {
    const denied = extensionPolicy(ctx)
    if (denied) return denied
  }
  return tool.preflight?.(args, ctx)
}
