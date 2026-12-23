import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface ProcessIdentity {
  pid: number
  birth: string
  alive: boolean
}

export interface NativeAudit {
  verified: boolean
  ownerAlive: boolean
  supervisorAlive: boolean
  jobExists: boolean
  empty: boolean
}

export interface RunAudit {
  file: string
  args: string[]
  cwd: string
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  durationMs: number
}

export interface RunOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  input?: string
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  beforeDispatch?: () => void
  onStderr?: (data: string) => void
}

export interface RepositoryProcessScope {
  readonly audits: readonly RunAudit[]
  run(file: string, args: string[], options: RunOptions): Promise<string>
  close(): Promise<void>
}

// 17-digit monotonic start tag for the current Node process (compatible with
// legacy binding-lease numeric birth format without spawning native helpers).
const processBirth = String(Date.now()).padEnd(17, '0')
const ownerIdentity: Readonly<ProcessIdentity> = Object.freeze({
  pid: process.pid,
  birth: processBirth,
  alive: true
})

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function repositoryOwnerIdentity(): Readonly<ProcessIdentity> {
  return ownerIdentity
}

export async function repositoryOwnerIdentityAsync(): Promise<Readonly<ProcessIdentity>> {
  return ownerIdentity
}

export function auditRepositoryJob(_jobName: string, owner: ProcessIdentity): NativeAudit {
  const ownerAlive = isPidAlive(owner.pid)
  return {
    verified: !ownerAlive,
    ownerAlive,
    supervisorAlive: false,
    jobExists: false,
    empty: !ownerAlive
  }
}

export async function auditRepositoryJobAsync(jobName: string, owner: ProcessIdentity): Promise<NativeAudit> {
  return auditRepositoryJob(jobName, owner)
}

/** Terminate a timed-out or cancelled Git command and any descendant helpers
 * (ssh, credential helpers, hooks) using standard OS process-tree primitives. */
export async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000
      })
      return
    } catch {
      try { process.kill(pid, 'SIGKILL') } catch { /* Already exited. */ }
      return
    }
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try { process.kill(pid, 'SIGTERM') } catch { return }
  }
  const deadline = Date.now() + 1_500
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (isPidAlive(pid)) {
    try { process.kill(-pid, 'SIGKILL') } catch {
      try { process.kill(pid, 'SIGKILL') } catch { /* Already exited. */ }
    }
  }
}

function runDirectProcess(
  file: string,
  args: string[],
  options: RunOptions,
  audits: RunAudit[]
): { promise: Promise<string>; abort: () => void; settled: Promise<void> } {
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024
  const startedAt = Date.now()
  let child: ChildProcessWithoutNullStreams | undefined
  let cancelled = false
  let timedOut = false
  let overflowed = false
  let killing = false

  const triggerKill = (): void => {
    if (killing) return
    killing = true
    if (child?.pid) void killProcessTree(child.pid)
    else child?.kill()
  }

  let resolveSettled!: () => void
  const settled = new Promise<void>(resolve => { resolveSettled = resolve })

  const promise = new Promise<string>((resolve, reject) => {
    try {
      options.beforeDispatch?.()
    } catch (error) {
      resolveSettled()
      reject(error)
      return
    }
    if (options.signal?.aborted) {
      resolveSettled()
      reject(Object.assign(new Error('Git command was cancelled'), { code: 'ABORT_ERR' }))
      return
    }

    const spawned = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child = spawned

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const onAbort = (): void => {
      cancelled = true
      triggerKill()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        triggerKill()
      }, options.timeoutMs)
    }

    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    spawned.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > maxBytes) {
        overflowed = true
        triggerKill()
        return
      }
      stdoutChunks.push(chunk)
    })

    spawned.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes <= maxBytes) {
        stderrChunks.push(chunk)
      }
      if (options.onStderr) {
        try { options.onStderr(chunk.toString('utf8')) } catch { /* Observer failure must not interrupt Git. */ }
      }
    })

    spawned.stdin.on('error', () => { /* Ignore EPIPE if Git exits before reading stdin. */ })
    if (options.input !== undefined) {
      spawned.stdin.end(options.input, 'utf8')
    } else {
      spawned.stdin.end()
    }

    spawned.once('error', error => {
      cleanup()
      audits.push({
        file,
        args,
        cwd: options.cwd,
        exitCode: null,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt
      })
      resolveSettled()
      reject(error)
    })

    spawned.once('close', (code, signal) => {
      cleanup()
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      audits.push({
        file,
        args,
        cwd: options.cwd,
        exitCode: code,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt
      })
      resolveSettled()

      if (overflowed) {
        reject(Object.assign(new Error('Git command output exceeded limit'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout, stderr }))
        return
      }
      if (timedOut) {
        reject(Object.assign(new Error('Git command timed out'), { code: 'ETIMEDOUT', stdout, stderr }))
        return
      }
      if (cancelled) {
        reject(Object.assign(new Error('Git command was cancelled'), { code: 'ABORT_ERR', stdout, stderr }))
        return
      }
      if (code === 0) {
        resolve(stdout)
        return
      }
      const message = stderr.trim() || stdout.trim() || `Git exited with ${signal ? `signal ${signal}` : `code ${code ?? 1}`}`
      reject(Object.assign(new Error(message), { code: code ?? 1, stdout, stderr }))
    })
  })

  return {
    promise,
    abort: () => {
      cancelled = true
      triggerKill()
    },
    settled
  }
}

/** Lightweight direct process runner: zero helper processes on the normal path,
 * and reliable OS process-tree termination on timeout, cancel, or scope close. */
export function createRepositoryProcessScope(): RepositoryProcessScope {
  const audits: RunAudit[] = []
  const active = new Set<{ abort: () => void; settled: Promise<void> }>()
  let closed = false

  return {
    audits,
    run(file, args, options) {
      if (closed) {
        return Promise.reject(new Error('Git process scope is already closed'))
      }
      const entry = runDirectProcess(file, args, options, audits)
      active.add(entry)
      void entry.settled.finally(() => active.delete(entry))
      return entry.promise
    },
    async close() {
      closed = true
      const pending = [...active]
      for (const entry of pending) entry.abort()
      await Promise.allSettled(pending.map(entry => entry.settled))
    }
  }
}
