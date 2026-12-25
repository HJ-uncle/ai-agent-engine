import fs from 'node:fs'
import net from 'node:net'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { resolveDistPath } from '../../runtime/dist-paths.js'
import { buildSandboxRunnerArgs, type CommandLaunchPlan } from './launch-plan.js'
import type { CommandSandboxConfig } from './types.js'
import type { WindowsSupervisedCommandHandle } from './windows-supervisor.js'

const SHA256_HEX = /^[a-f0-9]{64}$/
const LOW_INTEGRITY_SID = 'S-1-16-4096'

declare const __AETHER_PACKAGED_SANDBOX_RUNNER_SHA256__: string | undefined

const DEFAULT_PACKAGED_SANDBOX_RUNNER_SHA256 = '918e69a4ca092ae59fb65603ce5acb7bc2a7aee03747dabd906cd46870bc14a7'

export const PACKAGED_SANDBOX_RUNNER_SHA256: string =
  typeof __AETHER_PACKAGED_SANDBOX_RUNNER_SHA256__ === 'string' && SHA256_HEX.test(__AETHER_PACKAGED_SANDBOX_RUNNER_SHA256__)
    ? __AETHER_PACKAGED_SANDBOX_RUNNER_SHA256__
    : DEFAULT_PACKAGED_SANDBOX_RUNNER_SHA256

const packagedExecutable = resolveDistPath(import.meta.url, 'core/command-jobs/assets/aether-sandbox-runner.exe')
const packagedSha256Path = resolveDistPath(import.meta.url, 'core/command-jobs/assets/aether-sandbox-runner.sha256')

let cachedExecutable: string | undefined

export interface WindowsSandboxResolveOptions {
  executablePath?: string
  sha256Path?: string
  expectedSha256?: string
}

export interface WindowsSandboxSelfTestResult {
  ok: true
  protocolVersion: number
  runner: string
  backend?: 'low-il' | 'appcontainer'
  integritySid: string
  integrityLevel: 'low'
  restrictedToken: boolean
  jobObject: boolean
  uiLimitAll: boolean
  appContainerSupported?: boolean
  appContainerSid?: string
  readOnlyFsEnforced?: boolean
  workspaceWriteFsEnforced?: boolean
  networkIsolated?: boolean
  ptySupported?: boolean
  defaultMaxProcesses?: number
}

export interface WindowsSandboxCpuSpinEvent {
  elapsedMs: number
  cpuMs: number
  deltaCpuMs: number
  deltaWallMs: number
  streak: number
  activeProcesses: number
}

export interface SpawnSandboxedWindowsCommandOptions {
  runnerPath: string
  plan: CommandLaunchPlan
  originalCommand: string
  cwd: string
  env: NodeJS.ProcessEnv
  interactive: boolean
  pty?: { cols: number; rows: number }
  sandbox: CommandSandboxConfig
  protocolVersion?: 1 | 2
  backend?: 'auto' | 'low-il' | 'appcontainer'
  allowRoPaths?: string[]
  allowRwPaths?: string[]
  allowPipePaths?: string[]
  profileName?: string
  cleanupAcls?: boolean
  cpuSpinPollMs?: number
  cpuSpinWindows?: number
  onCpuSpin?: (event: WindowsSandboxCpuSpinEvent) => void
}

export interface WindowsSandboxCommandHandle extends WindowsSupervisedCommandHandle {
  readonly mode: 'read-only' | 'restricted' | 'workspace-write'
  readonly backend: 'low-il' | 'appcontainer'
  readonly fsMode: 'read-only' | 'workspace-write'
  readonly networkMode: 'none' | 'proxy-only' | 'full'
  readonly networkIsolated: boolean
  readonly integritySid: string
  readonly appContainerSid?: string
  resize?(cols: number, rows: number): void
}

function sandboxError(
  code: 'SANDBOX_BINARY_MISSING' | 'SANDBOX_INTEGRITY_MISMATCH' | 'SANDBOX_UNSUPPORTED_PLATFORM',
  message: string,
  statusCode = 500,
): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(message), { code, statusCode })
}

function readSha256File(filePath: string): string | null {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw sandboxError('SANDBOX_INTEGRITY_MISMATCH', `Failed to inspect sandbox runner checksum file: ${String(error)}`)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw sandboxError('SANDBOX_INTEGRITY_MISMATCH', `Sandbox runner checksum path must be a regular file, not a symlink: ${filePath}`)
  }
  const digest = fs.readFileSync(filePath, 'utf8').trim().split(/\s+/, 1)[0]?.toLowerCase() ?? ''
  if (!SHA256_HEX.test(digest)) {
    throw sandboxError('SANDBOX_INTEGRITY_MISMATCH', `Sandbox runner checksum file is malformed: ${filePath}`)
  }
  return digest
}

function mapWin32SpawnError(originalCommand: string, win32Error: number, message: string): Error {
  let posixCode: string | undefined
  if (win32Error === 2 || win32Error === 3 || win32Error === 267) posixCode = 'ENOENT'
  else if (win32Error === 5) posixCode = 'EACCES'
  else if (win32Error === 193) posixCode = 'EINVAL'
  const detail = message ? `: ${message}` : ''
  const text = posixCode
    ? `sandbox spawn ${originalCommand} ${posixCode} (win32=${win32Error}${detail})`
    : `sandbox spawn ${originalCommand} failed (win32=${win32Error}${detail})`
  return Object.assign(new Error(text), posixCode ? { code: posixCode, win32Error } : { win32Error })
}

/** Reset cached resolution state (for tests). */
export function resetWindowsSandboxRunnerCache(): void {
  cachedExecutable = undefined
}

/**
 * Resolve and strictly verify the packaged Windows OS sandbox runner (`aether-sandbox-runner.exe`).
 * - Supports `AETHER_SANDBOX_RUNNER_PATH` override or explicit `options.executablePath`.
 * - Fails closed on missing binary (`SANDBOX_BINARY_MISSING`) or symlink/SHA-256 tamper (`SANDBOX_INTEGRITY_MISMATCH`).
 */
export function resolveWindowsSandboxRunner(options?: WindowsSandboxResolveOptions): string {
  if (process.platform !== 'win32') {
    throw sandboxError('SANDBOX_UNSUPPORTED_PLATFORM', `Windows OS sandbox runner is not supported on platform: ${process.platform}`, 501)
  }

  const envOverride = process.env.AETHER_SANDBOX_RUNNER_PATH?.trim() || undefined
  const custom = Boolean(
    envOverride ||
    (options && (options.executablePath || options.sha256Path || options.expectedSha256 !== undefined)),
  )
  if (!custom && cachedExecutable) return cachedExecutable

  const executablePath = options?.executablePath ?? envOverride ?? packagedExecutable
  const isCustomExecutable = Boolean(options?.executablePath || envOverride)
  const sha256Path = options?.sha256Path ?? (isCustomExecutable ? `${executablePath.replace(/\.exe$/i, '')}.sha256` : packagedSha256Path)

  let stat: fs.Stats
  try {
    stat = fs.lstatSync(executablePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw sandboxError('SANDBOX_BINARY_MISSING', `Windows sandbox runner binary is missing: ${executablePath}`)
    }
    throw sandboxError('SANDBOX_INTEGRITY_MISMATCH', `Failed to inspect Windows sandbox runner binary: ${String(error)}`)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw sandboxError('SANDBOX_INTEGRITY_MISMATCH', `Windows sandbox runner binary must be a regular file, not a symlink: ${executablePath}`)
  }

  const fileSha256 = readSha256File(sha256Path)
  const explicitExpected = options?.expectedSha256?.trim().toLowerCase()
  if (explicitExpected !== undefined && !SHA256_HEX.test(explicitExpected)) {
    throw sandboxError('SANDBOX_INTEGRITY_MISMATCH', `Expected sandbox runner SHA-256 is malformed: ${explicitExpected}`)
  }

  let expectedDigest: string
  if (explicitExpected) {
    expectedDigest = explicitExpected
  } else if (!isCustomExecutable) {
    if (!fileSha256) {
      throw sandboxError('SANDBOX_BINARY_MISSING', `Windows sandbox runner checksum file is missing: ${sha256Path}`)
    }
    if (fileSha256 !== PACKAGED_SANDBOX_RUNNER_SHA256) {
      throw sandboxError(
        'SANDBOX_INTEGRITY_MISMATCH',
        `Windows sandbox runner checksum file (${fileSha256}) disagrees with packaged digest (${PACKAGED_SANDBOX_RUNNER_SHA256})`,
      )
    }
    expectedDigest = PACKAGED_SANDBOX_RUNNER_SHA256
  } else {
    // Custom override path: verify against sibling .sha256 if present, otherwise against packaged SHA-256.
    expectedDigest = fileSha256 ?? PACKAGED_SANDBOX_RUNNER_SHA256
  }

  const actualDigest = createHash('sha256').update(fs.readFileSync(executablePath)).digest('hex')
  if (actualDigest !== expectedDigest) {
    throw sandboxError(
      'SANDBOX_INTEGRITY_MISMATCH',
      `Windows sandbox runner SHA-256 mismatch for ${executablePath}: expected ${expectedDigest}, got ${actualDigest}`,
    )
  }

  if (!custom) cachedExecutable = executablePath
  return executablePath
}

/**
 * Execute `aether-sandbox-runner.exe --protocol-version <1|2> --self-test` after SHA-256 verification
 * and validate kernel-reported Low Integrity SID (`S-1-16-4096`) and (for v2) AppContainer SID (`S-1-15-2-*`).
 */
export async function runWindowsSandboxSelfTest(
  options?: WindowsSandboxResolveOptions & { protocolVersion?: 1 | 2 },
): Promise<WindowsSandboxSelfTestResult> {
  const runnerPath = resolveWindowsSandboxRunner(options)
  const protocolVersion = options?.protocolVersion ?? 2
  return new Promise<WindowsSandboxSelfTestResult>((resolve, reject) => {
    const child = spawn(runnerPath, ['--protocol-version', String(protocolVersion), '--self-test'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout += chunk })
    child.stderr?.on('data', (chunk: string) => { stderr += chunk })
    child.once('error', error => {
      reject(sandboxError('SANDBOX_BINARY_MISSING', `Failed to execute Windows sandbox runner self-test: ${error.message}`))
    })
    child.once('exit', code => {
      if (code !== 0) {
        reject(sandboxError(
          'SANDBOX_INTEGRITY_MISMATCH',
          `Windows sandbox runner self-test failed (exit=${code ?? 'null'}): ${stderr.trim() || stdout.trim()}`,
        ))
        return
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as Partial<WindowsSandboxSelfTestResult>
        const appContainerValid = protocolVersion < 2
          || (parsed.appContainerSupported === true && typeof parsed.appContainerSid === 'string' && parsed.appContainerSid.startsWith('S-1-15-2-'))
        if (
          parsed.ok !== true ||
          parsed.integritySid !== LOW_INTEGRITY_SID ||
          parsed.restrictedToken !== true ||
          parsed.jobObject !== true ||
          parsed.uiLimitAll !== true ||
          !appContainerValid
        ) {
          reject(sandboxError(
            'SANDBOX_INTEGRITY_MISMATCH',
            `Windows sandbox runner self-test returned invalid capabilities: ${stdout.trim()}`,
          ))
          return
        }
        resolve(parsed as WindowsSandboxSelfTestResult)
      } catch (error) {
        reject(sandboxError(
          'SANDBOX_INTEGRITY_MISMATCH',
          `Windows sandbox runner self-test returned unparseable JSON (${String(error)}): ${stdout.trim()}`,
        ))
      }
    })
  })
}

/**
 * Spawn a command directly inside `aether-sandbox-runner.exe` (peer replacement for `command-supervisor.exe`,
 * never nested). Supports Protocol v1 (Low IL Restricted Token) and Protocol v2 (Windows AppContainer).
 */
export function spawnSandboxedWindowsCommand(options: SpawnSandboxedWindowsCommandOptions): WindowsSandboxCommandHandle {
  const mode: 'read-only' | 'restricted' | 'workspace-write' =
    options.sandbox.mode === 'workspace-write' || options.sandbox.fsMode === 'workspace-write'
      ? 'workspace-write'
      : options.sandbox.mode === 'restricted'
        ? 'restricted'
        : 'read-only'
  const fsMode: 'read-only' | 'workspace-write' =
    options.sandbox.fsMode === 'workspace-write' || mode === 'workspace-write' ? 'workspace-write' : 'read-only'
  const networkMode: 'none' | 'proxy-only' | 'full' =
    options.sandbox.networkMode ?? (options.protocolVersion === 1 || options.backend === 'low-il' ? 'full' : 'none')
  const useAppContainer =
    options.backend === 'appcontainer'
    || (options.backend !== 'low-il' && (options.protocolVersion === 2 || fsMode === 'workspace-write' || networkMode !== 'full'))
  const protocolVersion: 1 | 2 = options.protocolVersion ?? (useAppContainer ? 2 : 1)
  const effectiveBackend: 'low-il' | 'appcontainer' = useAppContainer ? 'appcontainer' : 'low-il'
  const pipeName = `aether-sandbox-${process.pid}-${randomUUID()}`
  const pipePath = `\\\\.\\pipe\\${pipeName}`

  let controlSocket: net.Socket | undefined
  let targetPid: number | undefined
  let reportedIntegritySid = LOW_INTEGRITY_SID
  let reportedAppContainerSid: string | undefined
  let reportedBackend: 'low-il' | 'appcontainer' = effectiveBackend
  let reportedNetworkIsolated = useAppContainer && networkMode !== 'full'
  let spawnError: Error | undefined
  let settled = false
  let disposed = false
  let terminateRequested = false

  let resolveStarted!: (started: boolean) => void
  const started = new Promise<boolean>(resolve => {
    resolveStarted = resolve
  })

  const finishStart = (ok: boolean): void => {
    if (settled) return
    settled = true
    resolveStarted(ok)
  }

  const server = net.createServer(socket => {
    controlSocket = socket
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) {
          try {
            const msg = JSON.parse(line) as {
              type?: string
              pid?: number
              backend?: string
              integritySid?: string
              appContainerSid?: string
              networkIsolated?: boolean
              win32Error?: number
              message?: string
              elapsedMs?: number
              cpuMs?: number
              deltaCpuMs?: number
              deltaWallMs?: number
              streak?: number
              activeProcesses?: number
            }
            if (msg.type === 'started') {
              if (typeof msg.pid === 'number' && Number.isFinite(msg.pid) && msg.pid > 0) {
                targetPid = msg.pid
              }
              if (msg.backend === 'appcontainer' || msg.backend === 'low-il') {
                reportedBackend = msg.backend
              }
              if (typeof msg.integritySid === 'string' && msg.integritySid) {
                reportedIntegritySid = msg.integritySid
              }
              if (typeof msg.appContainerSid === 'string' && msg.appContainerSid) {
                reportedAppContainerSid = msg.appContainerSid
              }
              if (typeof msg.networkIsolated === 'boolean') {
                reportedNetworkIsolated = msg.networkIsolated
              }
              finishStart(true)
            } else if (msg.type === 'spawn_error') {
              spawnError = mapWin32SpawnError(
                options.originalCommand,
                typeof msg.win32Error === 'number' ? msg.win32Error : 0,
                typeof msg.message === 'string' ? msg.message : '',
              )
              finishStart(false)
            } else if (msg.type === 'cpu_spin' && options.onCpuSpin) {
              try {
                options.onCpuSpin({
                  elapsedMs: typeof msg.elapsedMs === 'number' ? msg.elapsedMs : 0,
                  cpuMs: typeof msg.cpuMs === 'number' ? msg.cpuMs : 0,
                  deltaCpuMs: typeof msg.deltaCpuMs === 'number' ? msg.deltaCpuMs : 0,
                  deltaWallMs: typeof msg.deltaWallMs === 'number' ? msg.deltaWallMs : 0,
                  streak: typeof msg.streak === 'number' ? msg.streak : 0,
                  activeProcesses: typeof msg.activeProcesses === 'number' ? msg.activeProcesses : 0,
                })
              } catch {
                // Best-effort cpu_spin listener must never disrupt control channel parsing.
              }
            }
          } catch {
            // Ignore malformed control frames.
          }
        }
        nl = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => {
      // Ignore transient control pipe close errors.
    })
    if (terminateRequested) {
      try { socket.write('{"type":"terminate"}\n') } catch {}
    }
  })

  server.on('error', () => {
    // Pipe server error handled via child lifecycle.
  })
  server.listen(pipePath)

  const runnerArgs = buildSandboxRunnerArgs(options.plan, {
    protocolVersion,
    backend: effectiveBackend,
    mode,
    fsMode,
    networkMode: useAppContainer ? networkMode : 'full',
    profileName: options.profileName,
    cleanupAcls: options.cleanupAcls,
    allowRoPaths: options.allowRoPaths,
    allowRwPaths: options.allowRwPaths,
    allowPipePaths: options.allowPipePaths,
    cwd: options.cwd,
    interactive: options.interactive,
    pty: options.pty,
    controlChannel: pipeName,
    maxProcesses: options.sandbox.maxProcesses,
    maxMemoryMb: options.sandbox.maxMemoryMb,
    sandboxTempDir: options.sandbox.sandboxTempDir,
    cpuSpinPollMs: options.cpuSpinPollMs,
    cpuSpinWindows: options.cpuSpinWindows,
  })

  const child = spawn(options.runnerPath, runnerArgs, {
    cwd: options.cwd,
    env: options.env,
    stdio: [options.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try { controlSocket?.destroy() } catch {}
    controlSocket = undefined
    try { server.close() } catch {}
  }

  child.once('error', error => {
    if (!spawnError) spawnError = error
    finishStart(false)
    dispose()
  })

  child.once('exit', code => {
    if (!settled) {
      if (code === 70 || code === 71 || code === 72 || code === 73 || code === 74 || code === 75) {
        if (!spawnError) {
          spawnError = Object.assign(
            new Error(`Windows sandbox runner failed with infrastructure exit code ${code}`),
            { code: 'COMMAND_SANDBOX_INFRA_FAILED', exitCode: code },
          )
        }
        finishStart(false)
      } else {
        finishStart(true)
      }
    }
    dispose()
  })

  const terminate = async (): Promise<void> => {
    terminateRequested = true
    if (child.exitCode !== null || child.signalCode !== null) {
      dispose()
      return
    }
    const exited = new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      child.once('exit', () => resolve())
    })
    if (controlSocket && !controlSocket.destroyed) {
      try {
        controlSocket.write('{"type":"terminate"}\n')
      } catch {
        try { child.kill() } catch {}
      }
    } else {
      try { child.kill() } catch {}
    }

    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      exited,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL') } catch {}
          }
          resolve()
        }, 3000)
        timer.unref()
      }),
    ])
    if (timer) clearTimeout(timer)
    dispose()
  }

  const resize = (cols: number, rows: number): void => {
    if (disposed || !options.pty || !controlSocket || controlSocket.destroyed) return
    const clampedCols = Math.max(20, Math.min(500, Math.floor(cols)))
    const clampedRows = Math.max(5, Math.min(200, Math.floor(rows)))
    try {
      controlSocket.write(`${JSON.stringify({ type: 'resize', cols: clampedCols, rows: clampedRows })}\n`)
    } catch {
      // Ignore transient control pipe write errors during shutdown.
    }
  }

  return {
    child,
    started,
    get mode() { return mode },
    get backend() { return reportedBackend },
    get fsMode() { return fsMode },
    get networkMode() { return useAppContainer ? networkMode : 'full' },
    get networkIsolated() { return reportedNetworkIsolated },
    ...(options.pty ? { resize } : {}),
    get integritySid() { return reportedIntegritySid },
    get appContainerSid() { return reportedAppContainerSid },
    getTargetPid: () => targetPid,
    getSpawnError: () => spawnError,
    terminate,
    dispose,
  }
}
