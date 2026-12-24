import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolveDistPath } from '../../runtime/dist-paths.js'

const SHA256_HEX = /^[a-f0-9]{64}$/
const DEFAULT_TIMEOUT_MS = 15_000
const MIN_TIMEOUT_MS = 50
const MAX_STDOUT_BYTES = 24 * 1024 * 1024

declare const __AETHER_PACKAGED_DESKTOP_CUA_SHA256__: string | undefined

const DEFAULT_PACKAGED_DESKTOP_CUA_SHA256 = '1e462a9f40c166e24e1a60e08cf5c1bc49daac214313be5892377e072d752afa'

export const PACKAGED_DESKTOP_CUA_SHA256: string =
  typeof __AETHER_PACKAGED_DESKTOP_CUA_SHA256__ === 'string' && SHA256_HEX.test(__AETHER_PACKAGED_DESKTOP_CUA_SHA256__)
    ? __AETHER_PACKAGED_DESKTOP_CUA_SHA256__
    : DEFAULT_PACKAGED_DESKTOP_CUA_SHA256

const packagedExecutable = resolveDistPath(import.meta.url, 'tools/desktop/assets/aether-desktop-cua.exe')
const packagedSha256Path = resolveDistPath(import.meta.url, 'tools/desktop/assets/aether-desktop-cua.sha256')

let cachedExecutable: string | undefined

export type DesktopCuaErrorCode =
  | 'DESKTOP_CUA_INTEGRITY_FAILED'
  | 'DESKTOP_CUA_UNSUPPORTED_PLATFORM'
  | 'DESKTOP_CUA_ABORTED'
  | 'DESKTOP_CUA_TIMEOUT'
  | 'DESKTOP_CUA_HELPER_ERROR'

export class DesktopCuaHelperError extends Error {
  readonly code: DesktopCuaErrorCode
  readonly statusCode: number
  readonly helperCode?: string
  readonly details?: Record<string, unknown>

  constructor(
    code: DesktopCuaErrorCode,
    message: string,
    options?: { statusCode?: number; helperCode?: string; details?: Record<string, unknown> },
  ) {
    super(message)
    this.name = 'DesktopCuaHelperError'
    this.code = code
    this.statusCode = options?.statusCode ?? 500
    this.helperCode = options?.helperCode
    this.details = options?.details
  }
}

export interface DesktopRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DesktopWindowInfo {
  hwnd: number
  hwndHex: string
  pid: number
  processName: string
  title: string
  className: string
  bounds: DesktopRect
  isForeground: boolean
  isMinimized: boolean
  isSensitive: boolean
}

export interface DesktopMonitorInfo {
  index: number
  deviceName: string
  primary: boolean
  bounds: DesktopRect
  workingArea: DesktopRect
}

export interface DesktopSelfTestResult {
  ok: true
  protocolVersion: number
  helper: string
  pid: number
  dpiAwareness: string
  inputStructSize: number
  virtualScreen: DesktopRect
  monitors: DesktopMonitorInfo[]
  uiAutomationAvailable: boolean
  foregroundWindow: DesktopWindowInfo | null
}

export interface DesktopListWindowsResult {
  ok: true
  virtualScreen: DesktopRect
  foregroundWindow: DesktopWindowInfo | null
  count: number
  windows: DesktopWindowInfo[]
}

export interface DesktopScreenshotResult {
  ok: true
  target: string
  mimeType: 'image/png' | 'image/jpeg'
  dataUrl: string
  byteLength: number
  virtualScreen: DesktopRect
  captureRect: DesktopRect
  imageSize: { width: number; height: number }
  foregroundWindow: DesktopWindowInfo | null
  targetWindow?: DesktopWindowInfo | null
}

export interface DesktopUiTreeNode {
  controlType: string
  name: string
  automationId?: string
  className?: string
  isEnabled: boolean
  isOffscreen: boolean
  isPassword?: boolean
  value?: string
  bounds?: DesktopRect
  children?: DesktopUiTreeNode[]
}

export interface DesktopUiTreeResult {
  ok: true
  window: DesktopWindowInfo | null
  foregroundWindow: DesktopWindowInfo | null
  nodeCount: number
  truncated: boolean
  tree: DesktopUiTreeNode | null
}

export interface DesktopActionResult {
  ok: true
  dryRun: boolean
  op: string
  foregroundWindow?: DesktopWindowInfo | null
  targetWindow?: DesktopWindowInfo | null
  [key: string]: unknown
}

export interface DesktopCuaResolveOptions {
  executablePath?: string
  sha256Path?: string
  expectedSha256?: string
}

export interface InvokeDesktopCuaOptions extends DesktopCuaResolveOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface DesktopCuaRequest {
  op:
    | 'self_test'
    | 'list_windows'
    | 'screenshot'
    | 'ui_tree'
    | 'focus_window'
    | 'click'
    | 'type'
    | 'hotkey'
    | 'scroll'
  [key: string]: unknown
}

function readSha256File(filePath: string): string | null {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Failed to inspect desktop CUA checksum file: ${String(error)}`,
    )
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Desktop CUA checksum path must be a regular file, not a symlink: ${filePath}`,
    )
  }
  const digest = fs.readFileSync(filePath, 'utf8').trim().split(/\s+/, 1)[0]?.toLowerCase() ?? ''
  if (!SHA256_HEX.test(digest)) {
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Desktop CUA checksum file is malformed: ${filePath}`,
    )
  }
  return digest
}

/** Reset cached helper resolution state (for tests). */
export function resetDesktopCuaHelperCache(): void {
  cachedExecutable = undefined
}

/**
 * Resolve and strictly verify the packaged Windows Desktop CUA helper (`aether-desktop-cua.exe`).
 * - Supports `AETHER_DESKTOP_CUA_PATH` override or explicit `options.executablePath`.
 * - Fails closed with `DESKTOP_CUA_INTEGRITY_FAILED` on missing binary, symlink, missing/malformed `.sha256`, or SHA-256 mismatch.
 */
export function resolveDesktopCuaHelper(options?: DesktopCuaResolveOptions): string {
  if (process.platform !== 'win32') {
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_UNSUPPORTED_PLATFORM',
      `Windows desktop CUA helper is not supported on platform: ${process.platform}`,
      { statusCode: 501 },
    )
  }

  const envOverride = process.env.AETHER_DESKTOP_CUA_PATH?.trim() || undefined
  const custom = Boolean(
    envOverride ||
    (options && (options.executablePath || options.sha256Path || options.expectedSha256 !== undefined)),
  )
  if (!custom && cachedExecutable) return cachedExecutable

  const executablePath = options?.executablePath ?? envOverride ?? packagedExecutable
  const isCustomExecutable = Boolean(options?.executablePath || envOverride)
  const sha256Path = options?.sha256Path ?? (
    isCustomExecutable ? `${executablePath.replace(/\.exe$/i, '')}.sha256` : packagedSha256Path
  )

  let stat: fs.Stats
  try {
    stat = fs.lstatSync(executablePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new DesktopCuaHelperError(
        'DESKTOP_CUA_INTEGRITY_FAILED',
        `Desktop CUA helper binary is missing: ${executablePath}`,
      )
    }
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Failed to inspect desktop CUA helper binary: ${String(error)}`,
    )
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Desktop CUA helper binary must be a regular file, not a symlink: ${executablePath}`,
    )
  }

  const fileSha256 = readSha256File(sha256Path)
  const explicitExpected = options?.expectedSha256?.trim().toLowerCase()
  if (explicitExpected !== undefined && !SHA256_HEX.test(explicitExpected)) {
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Expected desktop CUA SHA-256 is malformed: ${explicitExpected}`,
    )
  }

  let expectedDigest: string
  if (explicitExpected) {
    if (fileSha256 && fileSha256 !== explicitExpected) {
      throw new DesktopCuaHelperError(
        'DESKTOP_CUA_INTEGRITY_FAILED',
        `Desktop CUA checksum file (${fileSha256}) disagrees with expected digest (${explicitExpected})`,
      )
    }
    expectedDigest = explicitExpected
  } else if (!isCustomExecutable) {
    if (!fileSha256) {
      throw new DesktopCuaHelperError(
        'DESKTOP_CUA_INTEGRITY_FAILED',
        `Desktop CUA checksum file is missing: ${sha256Path}`,
      )
    }
    if (fileSha256 !== PACKAGED_DESKTOP_CUA_SHA256) {
      throw new DesktopCuaHelperError(
        'DESKTOP_CUA_INTEGRITY_FAILED',
        `Desktop CUA checksum file (${fileSha256}) disagrees with packaged digest (${PACKAGED_DESKTOP_CUA_SHA256})`,
      )
    }
    expectedDigest = PACKAGED_DESKTOP_CUA_SHA256
  } else {
    if (!fileSha256) {
      throw new DesktopCuaHelperError(
        'DESKTOP_CUA_INTEGRITY_FAILED',
        `Desktop CUA checksum file is missing for custom helper: ${sha256Path}`,
      )
    }
    expectedDigest = fileSha256
  }

  const actualDigest = createHash('sha256').update(fs.readFileSync(executablePath)).digest('hex')
  if (actualDigest !== expectedDigest) {
    throw new DesktopCuaHelperError(
      'DESKTOP_CUA_INTEGRITY_FAILED',
      `Desktop CUA helper SHA-256 mismatch for ${executablePath}: expected ${expectedDigest}, got ${actualDigest}`,
    )
  }

  if (!custom) cachedExecutable = executablePath
  return executablePath
}

function forceKillChild(child: ChildProcess): void {
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill()
    } catch {
      // Ignore already-exited process.
    }
  }
}

/**
 * Invoke `aether-desktop-cua.exe` using the one-shot stdin JSON -> stdout JSON protocol.
 * Arguments are strictly sent via stdin (never CLI args), with timeout and AbortSignal hard-kill protection.
 */
export async function invokeDesktopCuaHelper<T = Record<string, unknown>>(
  request: DesktopCuaRequest,
  options?: InvokeDesktopCuaOptions,
): Promise<T> {
  if (options?.signal?.aborted) {
    throw new DesktopCuaHelperError('DESKTOP_CUA_ABORTED', 'Desktop CUA helper invocation aborted before start.')
  }

  const executablePath = resolveDesktopCuaHelper(options)
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.floor(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const payload = JSON.stringify(request)

  return new Promise<T>((resolve, reject) => {
    let settled = false
    let stdoutBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    const child = spawn(executablePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const finish = (err?: Error, value?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (options?.signal) {
        options.signal.removeEventListener('abort', onAbort)
      }
      if (err) reject(err)
      else resolve(value as T)
    }

    const onAbort = () => {
      forceKillChild(child)
      finish(new DesktopCuaHelperError('DESKTOP_CUA_ABORTED', `Desktop CUA operation '${request.op}' aborted by signal.`))
    }

    const timer = setTimeout(() => {
      forceKillChild(child)
      finish(new DesktopCuaHelperError(
        'DESKTOP_CUA_TIMEOUT',
        `Desktop CUA operation '${request.op}' timed out after ${timeoutMs}ms.`,
        { statusCode: 504 },
      ))
    }, timeoutMs)

    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        forceKillChild(child)
        finish(new DesktopCuaHelperError(
          'DESKTOP_CUA_HELPER_ERROR',
          `Desktop CUA helper stdout exceeded maximum limit (${MAX_STDOUT_BYTES} bytes).`,
        ))
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk)
    })

    child.on('error', (error: Error) => {
      finish(new DesktopCuaHelperError(
        'DESKTOP_CUA_HELPER_ERROR',
        `Failed to launch desktop CUA helper: ${error.message}`,
      ))
    })

    child.on('close', (code, signal) => {
      if (settled) return
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()

      let parsed: Record<string, unknown> | undefined
      if (stdout) {
        try {
          parsed = JSON.parse(stdout) as Record<string, unknown>
        } catch {
          // Handled below.
        }
      }

      if (parsed && parsed.ok === true && code === 0) {
        finish(undefined, parsed as T)
        return
      }

      if (parsed && parsed.ok === false) {
        const helperCode = typeof parsed.code === 'string' ? parsed.code : 'HELPER_ERROR'
        const msg = typeof parsed.error === 'string' ? parsed.error : `Desktop CUA helper rejected operation '${request.op}'.`
        finish(new DesktopCuaHelperError('DESKTOP_CUA_HELPER_ERROR', msg, {
          statusCode: 400,
          helperCode,
          details: typeof parsed.details === 'object' && parsed.details !== null
            ? parsed.details as Record<string, unknown>
            : undefined,
        }))
        return
      }

      finish(new DesktopCuaHelperError(
        'DESKTOP_CUA_HELPER_ERROR',
        `Desktop CUA helper exited abnormally (code=${String(code)}, signal=${String(signal)})${stderr ? `: ${stderr.slice(0, 400)}` : ''}`,
      ))
    })

    child.stdin.on('error', () => {
      // Child may exit before consuming stdin; close handler reports the real error.
    })
    child.stdin.end(payload, 'utf8')
  })
}

export async function runDesktopCuaSelfTest(options?: InvokeDesktopCuaOptions): Promise<DesktopSelfTestResult> {
  return invokeDesktopCuaHelper<DesktopSelfTestResult>({ op: 'self_test' }, options)
}
