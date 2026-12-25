import type { ChildProcess } from 'node:child_process'
import type { OsSandboxCapabilities } from '../../security/tool-policy.js'
import type { CommandSandboxConfig } from '../command-jobs/types.js'

export type SandboxFsMode = 'none' | 'read-only' | 'workspace-write'
export type SandboxNetworkMode = 'none' | 'proxy-only' | 'full'

export type OsSandboxMechanism =
  | 'none'
  | 'windows-restricted-token-low-il-job'
  | 'windows-appcontainer'
  | 'macos-seatbelt'
  | 'linux-bwrap'
  | 'linux-landlock-seccomp'

export type SandboxProxyEndpoint =
  | { kind: 'uds'; path: string }
  | { kind: 'loopback'; port: number }

export interface ProcessSandboxSpec {
  fsMode: SandboxFsMode
  networkMode: SandboxNetworkMode
  /** Optional canonical workspace root anchoring deterministic sandbox profiles/caches. */
  workspaceRoot?: string
  /** Normalized absolute roots allowed for write access (only honored under workspace-write). */
  writableRoots: string[]
  /** Additional normalized absolute roots readable inside the sandbox (e.g. toolchains, SKILLS_ROOT, plugin dir). */
  readableRoots: string[]
  /** Sensitive paths explicitly denied for read/write (e.g. ~/.ssh, ~/.aws, engine data dir). */
  denyReadPaths?: string[]
  /** Runner-managed ephemeral scratch directory for TEMP/TMP/TMPDIR. */
  scratchDir?: string
  /** Optional persistent workspace-scoped cache directory (e.g. npm/pip cache). */
  cacheDir?: string
  /** Allowed local proxy endpoint when networkMode is 'proxy-only'. */
  proxyEndpoint?: SandboxProxyEndpoint
  /** Optional active process ceiling. */
  maxProcesses?: number
  /** Optional memory ceiling in MiB. */
  maxMemoryMb?: number
  /** When false or omitted, sandbox unavailability fails closed instead of running unsandboxed. */
  allowFallback?: boolean
}

export interface SandboxCpuSpinEvent {
  elapsedMs: number
  cpuMs: number
  deltaCpuMs: number
  deltaWallMs: number
  streak: number
  activeProcesses: number
}

export interface SandboxedSpawnRequest {
  command: string
  args: string[]
  originalCommand?: string
  cwd: string
  env: NodeJS.ProcessEnv
  stdio: ['ignore' | 'pipe', 'pipe', 'pipe']
  interactive?: boolean
  /** Optional PTY geometry; supported natively inside the sandbox on Windows ConPTY (and via preparePtyCommand on POSIX). */
  pty?: { cols: number; rows: number }
  windowsVerbatimArguments?: boolean
  cpuSpinPollMs?: number
  cpuSpinWindows?: number
  onCpuSpin?: (event: SandboxCpuSpinEvent) => void
  spec: ProcessSandboxSpec
}

export interface SandboxedPtyCommandPlan {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  dispose(): void
}

export interface SandboxedProcessHandle {
  child: ChildProcess
  mechanism: OsSandboxMechanism
  fsMode: SandboxFsMode
  networkMode: SandboxNetworkMode
  networkIsolated: boolean
  integrityLevel?: 'low'
  integritySid?: string
  started?: Promise<boolean>
  getTargetPid?(): number | undefined
  getSpawnError?(): Error | undefined
  resize?(cols: number, rows: number): void
  terminate(): Promise<void>
  dispose(): void
}

export interface SandboxSelfTestResult {
  ok: boolean
  mechanism: OsSandboxMechanism
  detail: string
  readOnlyFsEnforced?: boolean
  workspaceWriteFsEnforced?: boolean
  networkIsolated?: boolean
  ptySupported?: boolean
}

export interface ProcessSandboxAdapter {
  readonly mechanism: OsSandboxMechanism
  readonly platform: NodeJS.Platform
  probe(): Promise<OsSandboxCapabilities>
  selfTest(): Promise<SandboxSelfTestResult>
  spawn(request: SandboxedSpawnRequest): Promise<SandboxedProcessHandle>
  /** Optional POSIX helper: build a sandbox-wrapped command line for execution inside node-pty without weakening isolation. */
  preparePtyCommand?(request: SandboxedSpawnRequest): Promise<SandboxedPtyCommandPlan>
}

export type ExtensionKind = 'skill' | 'plugin' | 'mcp'

export interface ExtensionSandboxConfig {
  fsMode?: SandboxFsMode
  networkMode?: SandboxNetworkMode
  /** Explicit host environment variable names allowed to pass into the sandboxed extension. */
  envAllowlist?: string[]
  /** Explicit static environment overrides declared by the extension config (never overriding forbidden runtime keys). */
  envOverrides?: Record<string, string>
  /** Reuse a workspace-scoped cache directory for package managers / runtimes instead of cold scratch every run. */
  reuseWorkspaceCache?: boolean
  /** Explicit opt-in allowing outbound network in safe mode when paired with user approval or proxy-only mode. */
  allowNetworkInSafeMode?: boolean
}

/** Normalize legacy CommandSandboxConfig into a structured ProcessSandboxSpec. */
export function normalizeCommandSandboxSpec(
  config: CommandSandboxConfig,
  defaults: {
    cwd: string
    workspaceRoot?: string
    workspacePaths?: string[]
    readableRoots?: string[]
    denyReadPaths?: string[]
    cacheDir?: string
  },
): ProcessSandboxSpec {
  const fsMode: SandboxFsMode = config.fsMode
    ?? (config.mode === 'none'
      ? 'none'
      : config.mode === 'workspace-write'
        ? 'workspace-write'
        : 'read-only')
  const networkMode: SandboxNetworkMode = config.networkMode ?? 'none'
  const writableRoots = fsMode === 'workspace-write'
    ? dedupeStrings([
      ...(config.writableRoots ?? []),
      ...(defaults.workspaceRoot ? [defaults.workspaceRoot] : []),
      ...(defaults.workspacePaths ?? []),
      defaults.cwd,
    ])
    : []
  const readableRoots = dedupeStrings([
    ...(config.readableRoots ?? []),
    ...(defaults.readableRoots ?? []),
    defaults.cwd,
  ])
  return {
    fsMode,
    networkMode,
    ...(defaults.workspaceRoot ? { workspaceRoot: defaults.workspaceRoot } : {}),
    writableRoots,
    readableRoots,
    denyReadPaths: dedupeStrings([
      ...(config.denyReadPaths ?? []),
      ...(defaults.denyReadPaths ?? []),
    ]),
    scratchDir: config.sandboxTempDir,
    cacheDir: config.cacheDir ?? defaults.cacheDir,
    proxyEndpoint: config.proxyEndpoint,
    maxProcesses: config.maxProcesses,
    maxMemoryMb: config.maxMemoryMb,
    allowFallback: config.allowFallback,
  }
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}
