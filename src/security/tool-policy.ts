import type { AgentContext, Tool, ToolResult } from '../core/agent-context/index.js'
import { getSecurityMode, type SecurityMode } from './policy-engine.js'
import {
  resolveExtensionFsMode,
  resolveExtensionNetworkPolicy,
} from '../core/sandbox/extension-policy.js'
import { getCachedDetectedOsSandboxCapabilities, resolveActiveSandboxAdapter } from '../core/sandbox/registry.js'
import type {
  ExtensionKind,
  ExtensionSandboxConfig,
  OsSandboxMechanism,
  SandboxProxyEndpoint,
} from '../core/sandbox/types.js'

export interface OsSandboxCapabilities {
  platform: NodeJS.Platform
  mechanism: OsSandboxMechanism
  /** Read-only filesystem isolation is genuinely enforced by the OS sandbox. */
  readOnlyFsEnforced: boolean
  /** Process/IPC/UI isolation is enforced (Windows Restricted Token + Job Object, Seatbelt, or Linux namespaces/Landlock). */
  processAndUiIsolated: boolean
  /** Selective workspace-write FS enforcement (macOS Seatbelt / Linux bwrap/Landlock / Windows AppContainer v2). */
  workspaceWriteFsEnforced: boolean
  /** Kernel-level outbound network isolation is enforced when networkMode is 'none'. */
  networkIsolated: boolean
  /** True when this OS sandbox adapter supports interactive PTY execution without downgrading isolation. */
  ptySupported?: boolean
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
  const cached = getCachedDetectedOsSandboxCapabilities(platform)
  if (cached) return cached
  if (platform === 'win32') {
    return {
      platform,
      mechanism: 'windows-appcontainer',
      readOnlyFsEnforced: true,
      processAndUiIsolated: true,
      workspaceWriteFsEnforced: true,
      networkIsolated: true,
      ptySupported: true,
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

export interface ExtensionPolicyOptions {
  kind?: ExtensionKind
  /** Caller guarantees the extension child process will actually run inside the active OS sandbox. */
  containedInOsSandbox?: boolean
  config?: ExtensionSandboxConfig
  networkApproved?: boolean
  proxyEndpoint?: SandboxProxyEndpoint
}

export function extensionPolicy(
  ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>,
  options?: ExtensionPolicyOptions,
): ToolResult | undefined {
  const securityMode = getSecurityMode(ctx.tenantId, ctx.sessionId)
  if (securityMode !== 'safe') return undefined
  const osSandboxCapabilities = getOsSandboxCapabilities()

  if (options?.containedInOsSandbox && options.kind) {
    const fsMode = resolveExtensionFsMode(options.kind, securityMode, options.config)
    const networkDecision = resolveExtensionNetworkPolicy({
      kind: options.kind,
      securityMode,
      config: options.config,
      networkApproved: options.networkApproved,
      proxyEndpoint: options.proxyEndpoint,
    })

    const fsCapable = fsMode === 'workspace-write'
      ? osSandboxCapabilities.workspaceWriteFsEnforced
      : fsMode === 'read-only'
        ? osSandboxCapabilities.readOnlyFsEnforced
        : false
    const netCapable = networkDecision.effectiveNetworkMode === 'full'
      ? true
      : osSandboxCapabilities.networkIsolated

    if (osSandboxCapabilities.processAndUiIsolated && fsCapable && netCapable && networkDecision.allowed) {
      return undefined
    }

    if (!networkDecision.allowed) {
      return {
        success: false,
        output: `安全模式拒绝了该扩展的网络访问请求：${networkDecision.reason}`,
        metadata: {
          blocked: true,
          policy: 'extension_network_denied',
          securityMode: 'safe',
          requiresNetworkApproval: networkDecision.requiresApproval,
          commandSandbox: SECURITY_MODE_SANDBOX_POLICY.safe.commandSandbox,
          osSandboxCapabilities,
        },
      }
    }
  }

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
    let options: ExtensionPolicyOptions | undefined
    if (source === 'plugin' && getSecurityMode(ctx.tenantId, ctx.sessionId) === 'safe') {
      const resolvedSandbox = await resolveActiveSandboxAdapter()
      options = { kind: 'plugin', containedInOsSandbox: Boolean(resolvedSandbox?.adapter) }
    }
    const denied = extensionPolicy(ctx, options)
    if (denied) return denied
  }
  return tool.preflight?.(args, ctx)
}
