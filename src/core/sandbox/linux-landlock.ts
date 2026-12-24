import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OsSandboxCapabilities } from '../../security/tool-policy.js'
import { stopCommandProcessTree } from '../command-jobs/process-tree.js'
import type {
  ProcessSandboxAdapter,
  ProcessSandboxSpec,
  SandboxedProcessHandle,
  SandboxedSpawnRequest,
  SandboxSelfTestResult,
} from './types.js'

const RUNNER_BASENAME = 'aether-linux-sandbox-runner'

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export function resolveLinuxLandlockRunner(explicitPath?: string): string | null {
  const candidates: string[] = []
  if (explicitPath) candidates.push(path.resolve(explicitPath))
  if (process.env.AETHER_LINUX_SANDBOX_RUNNER_PATH) {
    candidates.push(path.resolve(process.env.AETHER_LINUX_SANDBOX_RUNNER_PATH))
  }
  const dir = path.dirname(fileURLToPath(import.meta.url))
  candidates.push(path.join(dir, 'assets', RUNNER_BASENAME))
  candidates.push(path.resolve(process.cwd(), 'dist', 'assets', RUNNER_BASENAME))

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    const shaFile = `${candidate}.sha256`
    if (!fs.existsSync(shaFile)) continue
    const expected = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0]?.toLowerCase()
    if (!expected || !/^[a-f0-9]{64}$/.test(expected)) continue
    if (sha256File(candidate) !== expected) {
      throw Object.assign(
        new Error(`Linux sandbox runner integrity check failed for ${candidate}`),
        { code: 'SANDBOX_INTEGRITY_MISMATCH' },
      )
    }
    return candidate
  }
  return null
}

export function buildLandlockRunnerArgs(
  spec: ProcessSandboxSpec,
  options: { cwd: string; scratchDir: string; command: string; args: string[] },
): string[] {
  const args: string[] = [
    '--fs-mode', spec.fsMode,
    '--network-mode', spec.networkMode,
    '--cwd', options.cwd,
    '--rw-path', options.scratchDir,
  ]
  for (const ro of spec.readableRoots) {
    args.push('--ro-path', ro)
  }
  if (spec.fsMode === 'workspace-write') {
    for (const rw of spec.writableRoots) {
      args.push('--rw-path', rw)
    }
    if (spec.cacheDir) {
      args.push('--rw-path', spec.cacheDir)
    }
  } else if (spec.cacheDir) {
    args.push('--ro-path', spec.cacheDir)
  }
  args.push('--', options.command, ...options.args)
  return args
}

/**
 * Fallback Linux OS sandbox using Landlock LSM (Linux 5.13+) + seccomp-bpf.
 * Works inside containers or Ubuntu 24.04 AppArmor setups where unprivileged userns (`bwrap`) is blocked.
 */
export class LinuxLandlockAdapter implements ProcessSandboxAdapter {
  readonly mechanism = 'linux-landlock-seccomp' as const
  readonly platform: NodeJS.Platform = 'linux'

  constructor(private readonly explicitRunnerPath?: string) {}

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
    const test = await this.selfTest()
    if (!test.ok) {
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
      networkIsolated: test.networkIsolated === true,
      ptySupported: false,
    }
  }

  async selfTest(): Promise<SandboxSelfTestResult> {
    if (process.platform !== 'linux') {
      return { ok: false, mechanism: 'none', detail: `Landlock requires Linux (current=${process.platform})` }
    }
    let runnerPath: string | null
    try {
      runnerPath = resolveLinuxLandlockRunner(this.explicitRunnerPath)
    } catch (error) {
      return {
        ok: false,
        mechanism: 'none',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
    if (!runnerPath) {
      return {
        ok: false,
        mechanism: 'none',
        detail: 'aether-linux-sandbox-runner binary is not packaged in this build',
      }
    }
    const res = spawnSync(runnerPath, ['--self-test'], { encoding: 'utf8', timeout: 5_000 })
    if (res.error || res.status !== 0) {
      const reason = res.error ? res.error.message : (res.stderr || res.stdout || `exit=${res.status}`).trim()
      return { ok: false, mechanism: 'none', detail: `Landlock self-test failed: ${reason}` }
    }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { ok?: boolean; landlockAbi?: number; seccomp?: boolean }
      const ok = parsed.ok === true
      return {
        ok,
        mechanism: ok ? this.mechanism : 'none',
        detail: ok
          ? `Linux Landlock ABI v${parsed.landlockAbi ?? '?'} + seccomp self-test passed`
          : `Linux Landlock self-test returned ok=false`,
        readOnlyFsEnforced: ok,
        workspaceWriteFsEnforced: ok,
        networkIsolated: parsed.seccomp === true,
      }
    } catch (error) {
      return { ok: false, mechanism: 'none', detail: `Invalid Landlock self-test JSON: ${String(error)}` }
    }
  }

  async spawn(request: SandboxedSpawnRequest): Promise<SandboxedProcessHandle> {
    const runnerPath = resolveLinuxLandlockRunner(this.explicitRunnerPath)
    if (!runnerPath) {
      throw Object.assign(
        new Error('aether-linux-sandbox-runner binary is not available'),
        { code: 'SANDBOX_BINARY_MISSING' },
      )
    }
    const ownsScratch = !request.spec.scratchDir
    const scratchDir = request.spec.scratchDir
      ? path.resolve(request.spec.scratchDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'aether-landlock-scratch-'))
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })

    const runnerArgs = buildLandlockRunnerArgs(request.spec, {
      cwd: request.cwd,
      scratchDir,
      command: request.command,
      args: request.args,
    })
    const startedAt = Date.now()
    const child = spawn(runnerPath, runnerArgs, {
      cwd: request.cwd,
      env: { ...request.env, TMPDIR: scratchDir },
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
}
