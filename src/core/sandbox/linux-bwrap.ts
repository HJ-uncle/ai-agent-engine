import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OsSandboxCapabilities } from '../../security/tool-policy.js'
import { stopCommandProcessTree } from '../command-jobs/process-tree.js'
import type {
  ProcessSandboxAdapter,
  ProcessSandboxSpec,
  SandboxedProcessHandle,
  SandboxedSpawnRequest,
  SandboxSelfTestResult,
} from './types.js'

const LINUX_SYSTEM_RO_BINDS: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/alternatives',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/hosts',
  '/etc/resolv.conf',
]

export interface BwrapArgOptions {
  cwd: string
  scratchDir: string
  command: string
  args: string[]
  /** When running inside a PTY (node-pty), preserve the controlling terminal instead of calling setsid (--new-session). */
  pty?: boolean
  /** Optional path existence checker for unit testing without host Linux filesystem. */
  exists?: (targetPath: string) => boolean
}

function dedupePaths(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const normalized = path.posix.normalize(trimmed)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * Build bubblewrap (`bwrap`) argv for isolated Linux execution.
 *
 * Security invariants:
 * - Never does `--ro-bind / /`; only explicitly required system runtime paths and
 *   requested `readableRoots` / `writableRoots` are mounted, leaving host `~/.ssh`,
 *   `~/.aws`, and engine `DATA_DIR` physically invisible inside the mount namespace.
 * - Unshares user, pid, ipc, uts namespaces and attaches `--die-with-parent` + `--new-session`.
 * - `networkMode === 'none'` or `'proxy-only'` always enables `--unshare-net`.
 * - `proxy-only` with a UDS proxy endpoint bind-mounts only that single socket path.
 */
export function buildBwrapArgs(spec: ProcessSandboxSpec, options: BwrapArgOptions): string[] {
  const exists = options.exists ?? (target => fs.existsSync(target))
  const args: string[] = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    ...(options.pty ? [] : ['--new-session']),
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
  ]

  if (spec.networkMode !== 'full') {
    args.push('--unshare-net')
  }

  for (const sysPath of LINUX_SYSTEM_RO_BINDS) {
    if (exists(sysPath)) {
      args.push('--ro-bind', sysPath, sysPath)
    }
  }

  const denySet = new Set((spec.denyReadPaths ?? []).map(p => path.posix.normalize(p)))
  const writableSet = new Set(
    spec.fsMode === 'workspace-write'
      ? dedupePaths([...spec.writableRoots, ...(spec.cacheDir ? [spec.cacheDir] : [])])
      : [],
  )

  const readableRoots = dedupePaths([
    ...spec.readableRoots,
    ...(spec.fsMode !== 'workspace-write' && spec.cacheDir ? [spec.cacheDir] : []),
    options.cwd,
  ])

  for (const roRoot of readableRoots) {
    if (writableSet.has(roRoot) || denySet.has(roRoot)) continue
    if (exists(roRoot)) {
      args.push('--ro-bind', roRoot, roRoot)
    }
  }

  for (const rwRoot of writableSet) {
    if (denySet.has(rwRoot)) continue
    if (exists(rwRoot)) {
      args.push('--bind', rwRoot, rwRoot)
    }
  }

  if (options.scratchDir && exists(options.scratchDir)) {
    args.push('--bind', options.scratchDir, options.scratchDir)
  }

  // Mask .git/hooks inside writable roots with read-only remounts if present
  if (spec.fsMode === 'workspace-write') {
    for (const rwRoot of writableSet) {
      const hooksDir = path.posix.join(rwRoot, '.git', 'hooks')
      if (exists(hooksDir)) {
        args.push('--ro-bind', hooksDir, hooksDir)
      }
    }
  }

  // Mask explicitly denied subpaths that might live inside a mounted parent
  for (const denied of denySet) {
    if (exists(denied)) {
      args.push('--tmpfs', denied)
    }
  }

  if (spec.networkMode === 'proxy-only' && spec.proxyEndpoint?.kind === 'uds') {
    const sockPath = path.posix.normalize(spec.proxyEndpoint.path)
    args.push('--bind', sockPath, sockPath)
  }

  args.push('--chdir', options.cwd, '--', options.command, ...options.args)
  return args
}

export class LinuxBwrapAdapter implements ProcessSandboxAdapter {
  readonly mechanism = 'linux-bwrap' as const
  readonly platform: NodeJS.Platform = 'linux'

  constructor(private readonly bwrapBinary = 'bwrap') {}

  async probe(): Promise<OsSandboxCapabilities> {
    if (process.platform !== 'linux') {
      return {
        platform: process.platform,
        mechanism: 'none',
        readOnlyFsEnforced: false,
        processAndUiIsolated: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      }
    }
    const result = await this.selfTest()
    if (!result.ok) {
      return {
        platform: 'linux',
        mechanism: 'none',
        readOnlyFsEnforced: false,
        processAndUiIsolated: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      }
    }
    return {
      platform: 'linux',
      mechanism: this.mechanism,
      readOnlyFsEnforced: true,
      processAndUiIsolated: true,
      workspaceWriteFsEnforced: true,
      networkIsolated: true,
      ptySupported: true,
    }
  }

  async selfTest(): Promise<SandboxSelfTestResult> {
    if (process.platform !== 'linux') {
      return { ok: false, mechanism: 'none', detail: `bwrap requires Linux (current=${process.platform})` }
    }
    const res = spawnSync(
      this.bwrapBinary,
      ['--unshare-user', '--unshare-pid', '--unshare-net', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--', '/bin/true'],
      { encoding: 'utf8', timeout: 5_000 },
    )
    if (res.error || res.status !== 0) {
      const reason = res.error ? res.error.message : (res.stderr || res.stdout || `exit=${res.status}`).trim()
      return {
        ok: false,
        mechanism: 'none',
        detail: `bwrap self-test failed (likely missing bwrap or AppArmor userns restriction): ${reason}`,
      }
    }
    return {
      ok: true,
      mechanism: this.mechanism,
      detail: 'Linux bubblewrap self-test passed (userns + pidns + netns + mountns)',
      readOnlyFsEnforced: true,
      workspaceWriteFsEnforced: true,
      networkIsolated: true,
    }
  }

  async spawn(request: SandboxedSpawnRequest): Promise<SandboxedProcessHandle> {
    if (process.platform !== 'linux') {
      throw Object.assign(
        new Error(`Linux bwrap adapter cannot run on ${process.platform}`),
        { code: 'SANDBOX_BINARY_MISSING' },
      )
    }

    const ownsScratch = !request.spec.scratchDir
    const scratchDir = request.spec.scratchDir
      ? path.resolve(request.spec.scratchDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'aether-bwrap-scratch-'))
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })

    const bwrapArgs = buildBwrapArgs(request.spec, {
      cwd: request.cwd,
      scratchDir,
      command: request.command,
      args: request.args,
    })

    const startedAt = Date.now()
    const env: NodeJS.ProcessEnv = {
      ...request.env,
      TMPDIR: scratchDir,
    }
    const child = spawn(this.bwrapBinary, bwrapArgs, {
      cwd: request.cwd,
      env,
      stdio: request.stdio,
      detached: true,
    })

    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (ownsScratch) {
        try { fs.rmSync(scratchDir, { recursive: true, force: true }) } catch {}
      }
    }
    child.once('close', dispose)

    return {
      child,
      mechanism: this.mechanism,
      fsMode: request.spec.fsMode,
      networkMode: request.spec.networkMode,
      networkIsolated: request.spec.networkMode !== 'full',
      terminate: async () => {
        await stopCommandProcessTree(child, startedAt)
        dispose()
      },
      dispose,
    }
  }

  async preparePtyCommand(request: SandboxedSpawnRequest) {
    if (process.platform !== 'linux') {
      throw Object.assign(
        new Error(`Linux bwrap adapter cannot run on ${process.platform}`),
        { code: 'SANDBOX_BINARY_MISSING' },
      )
    }

    const ownsScratch = !request.spec.scratchDir
    const scratchDir = request.spec.scratchDir
      ? path.resolve(request.spec.scratchDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'aether-bwrap-scratch-'))
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })

    const bwrapArgs = buildBwrapArgs(request.spec, {
      cwd: request.cwd,
      scratchDir,
      command: request.command,
      args: request.args,
      pty: true,
    })

    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (ownsScratch) {
        try { fs.rmSync(scratchDir, { recursive: true, force: true }) } catch {}
      }
    }

    return {
      command: this.bwrapBinary,
      args: bwrapArgs,
      env: { ...request.env, TMPDIR: scratchDir },
      dispose,
    }
  }
}
