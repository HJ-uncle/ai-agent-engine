import fs from 'node:fs'
import net from 'node:net'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { resolveDistPath } from '../../runtime/dist-paths.js'
import { buildWindowsCommandLine, type CommandLaunchPlan } from './launch-plan.js'

const SPEC_ENV_NAME = 'AETHER_CMD_SUPERVISOR_SPEC'
const SHA256_HEX = /^[a-f0-9]{64}$/

declare const __AETHER_PACKAGED_COMMAND_SUPERVISOR_SHA256__: string | undefined

const DEFAULT_PACKAGED_COMMAND_SUPERVISOR_SHA256 = '26f1c1ccecd094761f3e196fb49773b682687cce270c67af60ef5700b5dff15b'

export const PACKAGED_COMMAND_SUPERVISOR_SHA256: string =
  typeof __AETHER_PACKAGED_COMMAND_SUPERVISOR_SHA256__ === 'string' && SHA256_HEX.test(__AETHER_PACKAGED_COMMAND_SUPERVISOR_SHA256__)
    ? __AETHER_PACKAGED_COMMAND_SUPERVISOR_SHA256__
    : DEFAULT_PACKAGED_COMMAND_SUPERVISOR_SHA256

const supervisedHandles = new WeakMap<ChildProcess, WindowsSupervisedCommandHandle>()

/** Return the Windows Job Object supervisor handle associated with a ChildProcess (or stop proxy), if any. */
export function getSupervisedCommandHandle(child: ChildProcess): WindowsSupervisedCommandHandle | undefined {
  return supervisedHandles.get(child)
}

/**
 * Create a lightweight ChildProcess proxy whose `pid` reflects the supervised
 * target process PID while still mapping back to the Job Object supervisor handle.
 */
export function createSupervisedStopTarget(handle: WindowsSupervisedCommandHandle): ChildProcess {
  const proxy = new Proxy(handle.child, {
    get(target, property, receiver) {
      if (property === 'pid') return handle.getTargetPid() ?? target.pid
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  supervisedHandles.set(proxy, handle)
  return proxy
}

const packagedExecutable = resolveDistPath(import.meta.url, 'core/command-jobs/assets/command-supervisor.exe')
const packagedSha256Path = resolveDistPath(import.meta.url, 'core/command-jobs/assets/command-supervisor.sha256')

let cachedExecutable: string | undefined
let warnedMissingSupervisor = false

export interface WindowsSupervisorResolveOptions {
  executablePath?: string
  sha256Path?: string
  expectedSha256?: string
  requireSupervisor?: boolean
}

export interface SpawnSupervisedWindowsCommandOptions {
  supervisorPath: string
  plan: CommandLaunchPlan
  originalCommand: string
  cwd: string
  env: NodeJS.ProcessEnv
  interactive: boolean
}

export interface WindowsSupervisedCommandHandle {
  readonly child: ChildProcess
  /** Resolves true once the target process is running inside the Job Object; false on target spawn failure. */
  readonly started: Promise<boolean>
  /** Target process PID reported by the supervisor once started. */
  getTargetPid(): number | undefined
  /** Spawn failure reported by the supervisor (or supervisor launch error), if any. */
  getSpawnError(): Error | undefined
  /** Request Job Object termination over the control pipe and wait for exit, falling back to child.kill(). */
  terminate(): Promise<void>
  /** Close control pipe resources after process exit. */
  dispose(): void
}

function integrityError(message: string): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(message), {
    code: 'COMMAND_SUPERVISOR_INTEGRITY_FAILED',
    statusCode: 500,
  })
}

function readSha256File(filePath: string): string | null {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw integrityError(`Failed to inspect command supervisor checksum file: ${String(error)}`)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw integrityError(`Command supervisor checksum path must be a regular file, not a symlink: ${filePath}`)
  }
  const digest = fs.readFileSync(filePath, 'utf8').trim().split(/\s+/, 1)[0]?.toLowerCase() ?? ''
  if (!SHA256_HEX.test(digest)) {
    throw integrityError(`Command supervisor checksum file is malformed: ${filePath}`)
  }
  return digest
}

function hasEnvKeyCaseInsensitive(env: NodeJS.ProcessEnv, key: string): boolean {
  const lower = key.toLowerCase()
  return Object.keys(env).some(existing => existing.toLowerCase() === lower)
}

function mapWin32SpawnError(originalCommand: string, win32Error: number, message: string): Error {
  let posixCode: string | undefined
  if (win32Error === 2 || win32Error === 3 || win32Error === 267) posixCode = 'ENOENT'
  else if (win32Error === 5) posixCode = 'EACCES'
  else if (win32Error === 193) posixCode = 'EINVAL'
  const detail = message ? `: ${message}` : ''
  const text = posixCode
    ? `spawn ${originalCommand} ${posixCode} (win32=${win32Error}${detail})`
    : `spawn ${originalCommand} failed (win32=${win32Error}${detail})`
  return Object.assign(new Error(text), posixCode ? { code: posixCode, win32Error } : { win32Error })
}

/** Reset cached resolution and missing-binary warning state (for tests). */
export function resetWindowsCommandSupervisorCache(): void {
  cachedExecutable = undefined
  warnedMissingSupervisor = false
}

/**
 * Resolve and verify the packaged Windows Job Object command supervisor.
 * - Rejects symlinks, non-regular files, or SHA-256 mismatches with COMMAND_SUPERVISOR_INTEGRITY_FAILED.
 * - Returns null (allowing explicit fallback to spawn + taskkill) only when the binary is absent
 *   and AETHER_REQUIRE_COMMAND_SUPERVISOR is not set to '1'.
 */
export function resolveWindowsCommandSupervisor(options?: WindowsSupervisorResolveOptions): string | null {
  if (process.platform !== 'win32') return null
  const custom = Boolean(options && (options.executablePath || options.sha256Path || options.expectedSha256 !== undefined || options.requireSupervisor !== undefined))
  if (!custom && cachedExecutable) return cachedExecutable

  const executablePath = options?.executablePath ?? packagedExecutable
  const sha256Path = options?.sha256Path ?? (options?.executablePath ? `${executablePath.replace(/\.exe$/i, '')}.sha256` : packagedSha256Path)
  const requireSupervisor = options?.requireSupervisor ?? (process.env.AETHER_REQUIRE_COMMAND_SUPERVISOR === '1')

  let stat: fs.Stats
  try {
    stat = fs.lstatSync(executablePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (requireSupervisor) {
        throw integrityError(`Required Windows command supervisor binary is missing: ${executablePath}`)
      }
      if (!warnedMissingSupervisor) {
        warnedMissingSupervisor = true
        console.warn(`[command-jobs] Windows command supervisor not found at ${executablePath}; falling back to direct spawn + taskkill`)
      }
      return null
    }
    throw integrityError(`Failed to inspect Windows command supervisor binary: ${String(error)}`)
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw integrityError(`Windows command supervisor must be a regular file, refusing symlink or special file: ${executablePath}`)
  }

  const fileSha256 = readSha256File(sha256Path)
  const explicitSha256 = options?.expectedSha256?.trim().toLowerCase()
  if (explicitSha256 !== undefined && !SHA256_HEX.test(explicitSha256)) {
    throw integrityError('Expected Windows command supervisor SHA-256 is malformed')
  }

  let expectedSha256: string
  if (explicitSha256 !== undefined) {
    if (fileSha256 !== null && fileSha256 !== explicitSha256) {
      throw integrityError(`Windows command supervisor checksum file does not match expected SHA-256: ${sha256Path}`)
    }
    expectedSha256 = explicitSha256
  } else if (!custom) {
    if (fileSha256 !== null && fileSha256 !== PACKAGED_COMMAND_SUPERVISOR_SHA256) {
      throw integrityError(`Packaged Windows command supervisor checksum file has been tampered with: ${sha256Path}`)
    }
    expectedSha256 = PACKAGED_COMMAND_SUPERVISOR_SHA256
  } else if (fileSha256 !== null) {
    expectedSha256 = fileSha256
  } else {
    expectedSha256 = PACKAGED_COMMAND_SUPERVISOR_SHA256
  }

  const actualSha256 = createHash('sha256').update(fs.readFileSync(executablePath)).digest('hex')
  if (actualSha256 !== expectedSha256) {
    throw integrityError(
      `Windows command supervisor SHA-256 mismatch for ${executablePath}: expected ${expectedSha256}, got ${actualSha256}`,
    )
  }

  if (!custom) cachedExecutable = executablePath
  return executablePath
}

function listenNamedPipe(pipePath: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      server.unref()
      resolve(server)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(pipePath)
  })
}

export async function spawnSupervisedWindowsCommand(
  options: SpawnSupervisedWindowsCommandOptions,
): Promise<WindowsSupervisedCommandHandle> {
  const pipeShortName = `aether-cmd-ctl-${randomUUID()}`
  const pipePath = `\\\\.\\pipe\\${pipeShortName}`
  const server = await listenNamedPipe(pipePath)

  const cmdSpec = buildWindowsCommandLine(options.plan)
  const spawnEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(options.env)) {
    if (key.toLowerCase() === SPEC_ENV_NAME.toLowerCase()) continue
    spawnEnv[key] = value
  }

  const stripEnvKeys = [SPEC_ENV_NAME]
  // .NET Framework CLR expects SystemRoot/WINDIR to initialize reliably even
  // when a caller passes a minimal/empty env; strip them before CreateProcessW.
  for (const clrKey of ['SystemRoot', 'WINDIR'] as const) {
    if (!hasEnvKeyCaseInsensitive(spawnEnv, clrKey) && process.env[clrKey]) {
      spawnEnv[clrKey] = process.env[clrKey]
      stripEnvKeys.push(clrKey)
    }
  }

  const specPayload = JSON.stringify({
    applicationName: cmdSpec.applicationName,
    commandLine: cmdSpec.commandLine,
    cwd: options.cwd,
    parentPid: process.pid,
    pipeName: pipeShortName,
    stripEnvKeys,
  })
  spawnEnv[SPEC_ENV_NAME] = Buffer.from(specPayload, 'utf8').toString('base64')

  let child: ChildProcess
  try {
    child = spawn(options.supervisorPath, ['--spec-env', SPEC_ENV_NAME], {
      cwd: options.cwd,
      env: spawnEnv,
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: [options.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    server.close()
    throw error
  }

  let controlSocket: net.Socket | undefined
  let targetPid: number | undefined
  let spawnError: Error | undefined
  let terminateRequested = false
  let terminationPromise: Promise<void> | undefined
  let disposed = false
  let startSettled = false
  let resolveStarted!: (value: boolean) => void
  const started = new Promise<boolean>(resolve => { resolveStarted = resolve })

  const settleStart = (ok: boolean) => {
    if (startSettled) return
    startSettled = true
    resolveStarted(ok)
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (controlSocket && !controlSocket.destroyed) {
      controlSocket.destroy()
    }
    controlSocket = undefined
    try { server.close() } catch { /* ignore */ }
  }

  const handleControlLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: { event?: string; pid?: number; win32Error?: number; message?: string }
    try {
      parsed = JSON.parse(trimmed) as { event?: string; pid?: number; win32Error?: number; message?: string }
    } catch {
      return
    }
    if (parsed.event === 'started') {
      if (typeof parsed.pid === 'number') targetPid = parsed.pid
      settleStart(true)
    } else if (parsed.event === 'spawn_error') {
      spawnError = mapWin32SpawnError(
        options.originalCommand,
        typeof parsed.win32Error === 'number' ? parsed.win32Error : 0,
        typeof parsed.message === 'string' ? parsed.message : 'CreateProcessW failed',
      )
      settleStart(false)
    }
  }

  server.once('connection', socket => {
    // Accept only the single supervisor instance for this job.
    try { server.close() } catch { /* ignore */ }
    if (disposed) {
      socket.destroy()
      return
    }
    controlSocket = socket
    socket.unref()
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        handleControlLine(line)
        newlineIndex = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => { /* Tear-down race with process exit is expected. */ })
    if (terminateRequested && !socket.destroyed) {
      try { socket.write('terminate\n') } catch { /* ignore */ }
    }
  })

  server.on('error', () => { /* Ignore post-close server errors. */ })

  child.once('error', error => {
    spawnError ??= error
    dispose()
    settleStart(false)
  })

  child.once('exit', (code, signal) => {
    if (!startSettled && !terminateRequested) {
      spawnError ??= new Error(
        `spawn ${options.originalCommand} failed (supervisor exited before start with ${signal ? `signal ${signal}` : `code ${code}`})`,
      )
    }
    settleStart(false)
  })

  const waitForChildExit = (timeoutMs: number): Promise<boolean> => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
    return new Promise(resolve => {
      let done = false
      const finish = (exited: boolean) => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.off('exit', onExit)
        child.off('close', onExit)
        resolve(exited)
      }
      const onExit = () => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref()
      child.once('exit', onExit)
      child.once('close', onExit)
    })
  }

  const terminate = (): Promise<void> => {
    terminateRequested = true
    if (terminationPromise) return terminationPromise
    terminationPromise = (async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        dispose()
        return
      }
      if (controlSocket && !controlSocket.destroyed) {
        try { controlSocket.write('terminate\n') } catch { /* fallback below */ }
      }
      const exitedGracefully = await waitForChildExit(2_000)
      if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
        // Fallback: killing the supervisor closes hJob in the kernel, triggering
        // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE for the entire process tree.
        try { child.kill() } catch { /* ignore */ }
        const exitedAfterKill = await waitForChildExit(2_500)
        if (!exitedAfterKill && child.exitCode === null && child.signalCode === null) {
          throw new Error('Supervised Windows command did not exit after Job Object termination')
        }
      }
      dispose()
    })()
    return terminationPromise
  }

  const handle: WindowsSupervisedCommandHandle = {
    child,
    started,
    getTargetPid: () => targetPid,
    getSpawnError: () => spawnError,
    terminate,
    dispose,
  }
  supervisedHandles.set(child, handle)
  return handle
}
