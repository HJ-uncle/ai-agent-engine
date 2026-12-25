import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OsSandboxCapabilities } from '../../security/tool-policy.js'
import { createCommandLaunchPlan } from '../command-jobs/launch-plan.js'
import {
  resolveWindowsSandboxRunner,
  runWindowsSandboxSelfTest,
  spawnSandboxedWindowsCommand,
  type WindowsSandboxResolveOptions,
} from '../command-jobs/windows-sandbox-runner.js'
import type {
  ProcessSandboxAdapter,
  SandboxedProcessHandle,
  SandboxedSpawnRequest,
  SandboxSelfTestResult,
} from './types.js'

function isBroadOrSystemWindowsDir(dir: string): boolean {
  const norm = path.win32.resolve(dir).replace(/[\\/]+$/, '').toLowerCase()
  if (/^[a-z]:$/.test(norm)) return true
  const systemRoot = (process.env.SystemRoot || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase()
  if (norm === systemRoot || norm.startsWith(`${systemRoot}\\`)) return true
  const home = os.homedir().replace(/[\\/]+$/, '').toLowerCase()
  if (norm === home) return true
  const usersDir = path.win32.dirname(home).toLowerCase()
  if (norm === usersDir) return true
  const programFiles = (process.env.ProgramFiles || 'C:\\Program Files').replace(/[\\/]+$/, '').toLowerCase()
  const programFilesX86 = (process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').replace(/[\\/]+$/, '').toLowerCase()
  if (norm === programFiles || norm === programFilesX86) return true
  const appData = (process.env.APPDATA || '').replace(/[\\/]+$/, '').toLowerCase()
  const localAppData = (process.env.LOCALAPPDATA || '').replace(/[\\/]+$/, '').toLowerCase()
  if ((appData && norm === appData) || (localAppData && norm === localAppData)) return true
  return false
}

/**
 * Expand a single toolchain directory into the smallest enclosing root needed for
 * AppContainer read+execute access (e.g. `.../git/cmd` -> `.../git`, `.../python/Scripts` -> `.../python`,
 * `.../toolchains/win32-x64/node` -> `.../toolchains/win32-x64`).
 */
export function expandWindowsToolchainRoot(dir: string): string {
  const norm = path.win32.resolve(dir).replace(/[\\/]+$/, '')
  const lower = norm.toLowerCase()
  const base = path.win32.basename(lower)
  const parent = path.win32.dirname(norm)
  const parentBase = path.win32.basename(parent).toLowerCase()

  // Bundled Aether toolchains tree: resources/toolchains/win32-x64/<tool>
  if (parentBase === 'win32-x64' && path.win32.basename(path.win32.dirname(parent)).toLowerCase() === 'toolchains') {
    return parent
  }
  // MinGit / Git for Windows: .../git/cmd or .../git/bin -> .../git (needs mingw64/ucrt64/usr siblings)
  if (
    (base === 'cmd' || base === 'bin') &&
    (fs.existsSync(path.win32.join(parent, 'mingw64')) ||
      fs.existsSync(path.win32.join(parent, 'ucrt64')) ||
      fs.existsSync(path.win32.join(parent, 'usr')))
  ) {
    return parent
  }
  // Python virtual/embedded Scripts dir -> .../python
  if (base === 'scripts' && fs.existsSync(path.win32.join(parent, 'python.exe'))) {
    return parent
  }
  return norm
}

function tryRealpathWin32(target: string): string | undefined {
  try {
    return fs.realpathSync(target)
  } catch {
    return undefined
  }
}

function isEphemeralWindowsSandboxWorkspace(normLowerPath: string): boolean {
  if (process.env.AETHER_SANDBOX_EPHEMERAL_PROFILE === '1') return true

  const tempCandidates = [os.tmpdir(), process.env.TEMP, process.env.TMP]
  for (const rawTemp of tempCandidates) {
    if (!rawTemp || !rawTemp.trim()) continue
    const normTemp = path.win32.resolve(rawTemp).replace(/[\\/]+$/, '').toLowerCase()
    if (!normTemp) continue
    if (normLowerPath === normTemp || normLowerPath.startsWith(`${normTemp}\\`)) {
      return true
    }
  }

  const segments = normLowerPath.split('\\').filter(Boolean)
  for (const segment of segments) {
    if (
      segment === '.e2e-tmp'
      || segment === '.tmp'
      || segment === 'test-results'
      || segment.startsWith('aether-cmd-sandbox-')
      || segment.startsWith('aether-sandbox-runner-test-')
    ) {
      return true
    }
  }
  return false
}

/**
 * Derive a deterministic Windows AppContainer profile name scoped to a workspace root
 * and filesystem mode (`aether.ro.<sha256_16>` vs `aether.ws.<sha256_16>`).
 * Reusing a stable SID avoids re-propagating inherited ACLs across large `node_modules` trees
 * on every command invocation. Returns undefined for standalone/ephemeral/temp/test workspaces
 * so `aether-sandbox-runner.exe` uses an ephemeral profile and revokes ancestor ACEs on exit.
 */
export function computeWindowsAppContainerProfileName(
  fsMode: 'read-only' | 'workspace-write',
  workspaceRoot: string | undefined,
): string | undefined {
  const trimmed = workspaceRoot?.trim()
  if (!trimmed) return undefined
  const norm = path.win32.resolve(trimmed).replace(/[\\/]+$/, '').toLowerCase()
  if (!norm || /^[a-z]:$/i.test(norm)) return undefined
  if (isEphemeralWindowsSandboxWorkspace(norm)) return undefined
  const digest = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16)
  return fsMode === 'workspace-write' ? `aether.ws.${digest}` : `aether.ro.${digest}`
}

/**
 * Collect safe read+execute directories for Windows AppContainer processes:
 * - explicit `readableRoots`
 * - current Node runtime & bundled Aether toolchains tree (including realpathSync targets)
 * - `AETHER_OFFICE_RUNTIME_ROOT`, `AETHER_RG_PATH` parent, and narrow PATH toolchain entries (including realpathSync)
 * Never includes drive roots, `C:\Windows`, or user home root.
 */
export function collectWindowsAppContainerRoDirs(request: {
  cwd: string
  command: string
  env: NodeJS.ProcessEnv
  readableRoots?: string[]
}): string[] {
  const candidates: string[] = []
  const pushWithRealpath = (raw: string | undefined, isFile = false): void => {
    if (!raw || !raw.trim()) return
    const cleaned = raw.trim().replace(/^"(.*)"$/, '$1')
    if (!path.win32.isAbsolute(cleaned)) return
    const directDir = expandWindowsToolchainRoot(isFile ? path.win32.dirname(cleaned) : cleaned)
    if (!isBroadOrSystemWindowsDir(directDir)) {
      candidates.push(directDir)
    }
    const real = tryRealpathWin32(cleaned)
    if (real && real.toLowerCase() !== cleaned.toLowerCase()) {
      const realDir = expandWindowsToolchainRoot(isFile ? path.win32.dirname(real) : real)
      if (!isBroadOrSystemWindowsDir(realDir)) {
        candidates.push(realDir)
      }
    }
  }

  if (request.readableRoots) candidates.push(...request.readableRoots)
  if (request.cwd) candidates.push(request.cwd)

  // Always allow reading the running Node runtime (and sibling bundled toolchains)
  if (process.execPath) {
    pushWithRealpath(process.execPath, true)
  }

  const officeRoot = request.env.AETHER_OFFICE_RUNTIME_ROOT
  if (officeRoot) pushWithRealpath(officeRoot, false)
  const rgPath = request.env.AETHER_RG_PATH
  if (rgPath) pushWithRealpath(rgPath, true)

  const pathKey = Object.keys(request.env).find(k => k.toUpperCase() === 'PATH')
  const rawPath = pathKey ? request.env[pathKey] : undefined
  const pathEntries: string[] = []
  if (rawPath) {
    for (const rawEntry of rawPath.split(';')) {
      const cleaned = rawEntry.trim().replace(/^"(.*)"$/, '$1')
      if (!cleaned || !path.win32.isAbsolute(cleaned)) continue
      pathEntries.push(cleaned)
      pushWithRealpath(cleaned, false)
    }
  }

  if (request.command && request.command.trim()) {
    const trimmedCmd = request.command.trim()
    if (path.win32.isAbsolute(trimmedCmd)) {
      pushWithRealpath(trimmedCmd, true)
    } else if (pathEntries.length > 0) {
      const pathextKey = Object.keys(request.env).find(k => k.toUpperCase() === 'PATHEXT')
      const exts = /\.(?:com|exe|cmd|bat)$/i.test(trimmedCmd)
        ? ['']
        : ((pathextKey ? request.env[pathextKey] : undefined) || '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .filter(ext => /^\.(?:com|exe|cmd|bat)$/i.test(ext))
      outer: for (const dir of pathEntries) {
        for (const ext of exts) {
          const probe = path.win32.join(dir, trimmedCmd + ext)
          try {
            if (fs.statSync(probe).isFile()) {
              pushWithRealpath(probe, true)
              break outer
            }
          } catch {
            // continue probing PATH
          }
        }
      }
    }
  }

  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    if (!raw) continue
    let resolved: string
    try {
      resolved = path.win32.resolve(raw).replace(/[\\/]+$/, '')
    } catch {
      continue
    }
    if (isBroadOrSystemWindowsDir(resolved)) continue
    if (!fs.existsSync(resolved)) continue
    try {
      const st = fs.statSync(resolved)
      if (!st.isDirectory()) resolved = path.win32.dirname(resolved)
    } catch {
      continue
    }
    if (isBroadOrSystemWindowsDir(resolved)) continue
    const key = resolved.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  return result
}

/**
 * Windows OS sandbox adapter wrapping the hash-verified `aether-sandbox-runner.exe`
 * Protocol v2 (Windows AppContainer + Hardened Job Object + per-directory ACL isolation
 * + kernel network capability isolation), with Protocol v1 Low IL backward compatibility.
 */
export class WindowsSandboxAdapter implements ProcessSandboxAdapter {
  readonly mechanism = 'windows-appcontainer' as const
  readonly platform: NodeJS.Platform = 'win32'

  constructor(private readonly options?: WindowsSandboxResolveOptions) {}

  async probe(): Promise<OsSandboxCapabilities> {
    if (process.platform !== 'win32') {
      return {
        platform: process.platform,
        mechanism: 'none',
        readOnlyFsEnforced: false,
        processAndUiIsolated: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      }
    }
    try {
      resolveWindowsSandboxRunner(this.options)
      return {
        platform: 'win32',
        mechanism: this.mechanism,
        readOnlyFsEnforced: true,
        processAndUiIsolated: true,
        workspaceWriteFsEnforced: true,
        networkIsolated: true,
        ptySupported: true,
        integrityLevel: 'low',
        integritySid: 'S-1-16-4096',
      }
    } catch {
      return {
        platform: 'win32',
        mechanism: 'none',
        readOnlyFsEnforced: false,
        processAndUiIsolated: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      }
    }
  }

  async selfTest(): Promise<SandboxSelfTestResult> {
    try {
      const result = await runWindowsSandboxSelfTest({ ...this.options, protocolVersion: 2 })
      return {
        ok: result.ok,
        mechanism: result.appContainerSupported ? 'windows-appcontainer' : 'windows-restricted-token-low-il-job',
        detail: result.appContainerSupported
          ? `Windows AppContainer v2 self-test passed (AppContainerSID=${result.appContainerSid}, LowIL=${result.integritySid})`
          : `Windows Low IL sandbox self-test passed (SID=${result.integritySid})`,
        readOnlyFsEnforced: true,
        workspaceWriteFsEnforced: Boolean(result.appContainerSupported),
        networkIsolated: Boolean(result.appContainerSupported),
        ptySupported: result.ptySupported !== false,
      }
    } catch (error) {
      return {
        ok: false,
        mechanism: 'none',
        detail: error instanceof Error ? error.message : String(error),
        readOnlyFsEnforced: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      }
    }
  }

  async spawn(request: SandboxedSpawnRequest): Promise<SandboxedProcessHandle> {
    const runnerPath = resolveWindowsSandboxRunner(this.options)
    // If caller already built a Windows launch plan (e.g. CommandJobManager passing
    // windowsVerbatimArguments explicitly), do not double-wrap via createCommandLaunchPlan.
    const plan = request.windowsVerbatimArguments !== undefined
      ? {
          command: request.command,
          args: request.args,
          windowsVerbatimArguments: request.windowsVerbatimArguments,
        }
      : createCommandLaunchPlan(
          request.command,
          request.args,
          request.cwd,
          request.env,
          'win32',
        )

    const fsMode: 'read-only' | 'workspace-write' =
      request.spec.fsMode === 'workspace-write' ? 'workspace-write' : 'read-only'
    const networkMode: 'none' | 'proxy-only' | 'full' = request.spec.networkMode ?? 'none'

    const allowRwPaths = fsMode === 'workspace-write'
      ? Array.from(new Set([
          ...(request.spec.writableRoots ?? []),
          ...(request.spec.cacheDir ? [request.spec.cacheDir] : []),
        ].filter(Boolean)))
      : []

    const allowRoPaths = collectWindowsAppContainerRoDirs({
      cwd: request.cwd,
      command: plan.command,
      env: request.env,
      readableRoots: request.spec.readableRoots,
    })

    const allowPipePaths: string[] = []
    if (request.spec.proxyEndpoint?.kind === 'uds' && request.spec.proxyEndpoint.path) {
      allowPipePaths.push(request.spec.proxyEndpoint.path)
    }

    const profileName = computeWindowsAppContainerProfileName(fsMode, request.spec.workspaceRoot)

    // Node's module loader otherwise lstat()s the toolchain drive root, which
    // AppContainer need not be able to read. Nested `npm run` needs the same
    // flags. Use only fixed options, never the host's NODE_OPTIONS.
    const originalCommand = request.originalCommand ?? request.command
    const npmShim = plan.windowsVerbatimArguments && /^(?:npm|npx)(?:\.cmd)?$/i.test(path.win32.basename(originalCommand))
    const handle = spawnSandboxedWindowsCommand({
      runnerPath,
      plan,
      originalCommand,
      cwd: request.cwd,
      env: npmShim ? { ...request.env, NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main' } : request.env,
      interactive: request.interactive === true || request.stdio[0] === 'pipe' || Boolean(request.pty),
      pty: request.pty,
      protocolVersion: 2,
      backend: 'appcontainer',
      profileName,
      allowRoPaths,
      allowRwPaths,
      allowPipePaths,
      cleanupAcls: !profileName,
      cpuSpinPollMs: request.cpuSpinPollMs,
      cpuSpinWindows: request.cpuSpinWindows,
      onCpuSpin: request.onCpuSpin,
      sandbox: {
        mode: fsMode === 'workspace-write' ? 'workspace-write' : 'read-only',
        fsMode,
        networkMode,
        allowFallback: request.spec.allowFallback,
        maxProcesses: request.spec.maxProcesses,
        maxMemoryMb: request.spec.maxMemoryMb,
        sandboxTempDir: request.spec.scratchDir,
      },
    })

    return {
      child: handle.child,
      mechanism: this.mechanism,
      fsMode,
      networkMode,
      networkIsolated: networkMode !== 'full',
      integrityLevel: 'low',
      get integritySid() { return handle.appContainerSid ?? handle.integritySid },
      started: handle.started,
      getTargetPid: () => handle.getTargetPid(),
      getSpawnError: () => handle.getSpawnError(),
      ...(handle.resize ? { resize: (cols: number, rows: number) => handle.resize?.(cols, rows) } : {}),
      terminate: () => handle.terminate(),
      dispose: () => handle.dispose(),
    }
  }
}
