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

export const PACKAGED_SANDBOX_RUNNER_SHA256 = 'a856ff3f4c1b3a05067f34011f1325467f2ad5a9b7ccfc9816326a91c7507e3f'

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
  integritySid: string
  integrityLevel: 'low'
  restrictedToken: boolean
  jobObject: boolean
  uiLimitAll: boolean
  defaultMaxProcesses?: number
}

export interface SpawnSandboxedWindowsCommandOptions {
  runnerPath: string
  plan: CommandLaunchPlan
  originalCommand: string
  cwd: string
  env: NodeJS.ProcessEnv
  interactive: boolean
  sandbox: CommandSandboxConfig
}

export interface WindowsSandboxCommandHandle extends WindowsSupervisedCommandHandle {
  readonly mode: 'read-only' | 'restricted'
  readonly integritySid: string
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
 * Execute `aether-sandbox-runner.exe --protocol-version 1 --self-test` after SHA-256 verification
 * and validate the kernel-reported Low Integrity Level SID (`S-1-16-4096`).
 */
export async function runWindowsSandboxSelfTest(options?: WindowsSandboxResolveOptions): Promise<WindowsSandboxSelfTestResult> {
  const runnerPath = resolveWindowsSandboxRunner(options)
  return new Promise<WindowsSandboxSelfTestResult>((resolve, reject) => {
    const child = spawn(runnerPath, ['--protocol-version', '1', '--self-test'], {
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
        if (
          parsed.ok !== true ||
          parsed.integritySid !== LOW_INTEGRITY_SID ||
          parsed.restrictedToken !== true ||
          parsed.jobObject !== true ||
          parsed.uiLimitAll !== true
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
 * never nested). Returns a `WindowsSandboxCommandHandle` compatible with `createSupervisedStopTarget`.
 */
export function spawnSandboxedWindowsCommand(options: SpawnSandboxedWindowsCommandOptions): WindowsSandboxCommandHandle {
  const mode: 'read-only' | 'restricted' = options.sandbox.mode === 'restricted' ? 'restricted' : 'read-only'
  const pipeName = `aether-sandbox-${process.pid}-${randomUUID()}`
  const pipePath = `\\\\.\\pipe\\${pipeName}`

  let controlSocket: net.Socket | undefined
  let targetPid: number | undefined
  let reportedIntegritySid = LOW_INTEGRITY_SID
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
              integritySid?: string
              win32Error?: number
              message?: string
            }
            if (msg.type === 'started') {
              if (typeof msg.pid === 'number' && Number.isFinite(msg.pid) && msg.pid > 0) {
                targetPid = msg.pid
              }
              if (typeof msg.integritySid === 'string' && msg.integritySid) {
                reportedIntegritySid = msg.integritySid
              }
              finishStart(true)
            } else if (msg.type === 'spawn_error') {
              spawnError = mapWin32SpawnError(
                options.originalCommand,
                typeof msg.win32Error === 'number' ? msg.win32Error : 0,
                typeof msg.message === 'string' ? msg.message : '',
              )
              finishStart(false)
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
    mode,
    cwd: options.cwd,
    interactive: options.interactive,
    controlChannel: pipeName,
    maxProcesses: options.sandbox.maxProcesses,
    maxMemoryMb: options.sandbox.maxMemoryMb,
    sandboxTempDir: options.sandbox.sandboxTempDir,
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
      if (code === 70 || code === 71 || code === 72 || code === 73 || code === 74) {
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

  return {
    child,
    started,
    get mode() { return mode },
    get integritySid() { return reportedIntegritySid },
    getTargetPid: () => targetPid,
    getSpawnError: () => spawnError,
    terminate,
    dispose,
  }
}
