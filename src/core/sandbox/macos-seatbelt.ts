import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { OsSandboxCapabilities } from '../../security/tool-policy.js'
import { stopCommandProcessTree } from '../command-jobs/process-tree.js'
import { defaultSensitiveDenyReadPaths } from './extension-policy.js'
import type {
  ProcessSandboxAdapter,
  ProcessSandboxSpec,
  SandboxedProcessHandle,
  SandboxedSpawnRequest,
  SandboxSelfTestResult,
} from './types.js'

const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec'

const MACOS_SYSTEM_READ_ROOTS: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library/Frameworks',
  '/Library/Preferences',
  '/private/etc',
  '/private/var/db',
  '/opt/homebrew',
  '/usr/local',
]

/** Escape a path for inclusion inside an SBPL string literal (`"..."`). */
export function escapeSbplString(value: string): string {
  if (value.includes('\0')) {
    throw new Error('SBPL path must not contain NUL bytes')
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** Resolve realpath on darwin so macOS /var -> /private/var symlinks match Seatbelt rules. */
export function normalizeMacosPath(rawPath: string): string {
  const posixInput = rawPath.replace(/\\/g, '/')
  const resolved = path.posix.resolve(posixInput)
  if (process.platform === 'darwin') {
    try {
      return fs.realpathSync(resolved)
    } catch {
      // Fall through to lexical macOS top-level symlink normalization.
    }
  }
  if (resolved === '/tmp' || resolved.startsWith('/tmp/')) return '/private' + resolved
  if (resolved === '/var' || resolved.startsWith('/var/')) return '/private' + resolved
  if (resolved === '/etc' || resolved.startsWith('/etc/')) return '/private' + resolved
  return resolved
}

function dedupeNormalized(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of paths) {
    if (!item) continue
    const normalized = normalizeMacosPath(item)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * Generate a Seatbelt SBPL (Scheme-based Profile Language) policy string.
 *
 * Security invariants:
 * - Default deny (`(deny default)`).
 * - Explicit deny rules for sensitive user/engine directories (`~/.ssh`, `~/.aws`, Keychains, DATA_DIR)
 *   are emitted AFTER general read allowances so deny-specificity blocks credential exfiltration.
 * - `read-only` restricts writes solely to `/dev/null` and the runner-owned `scratchDir`.
 * - `workspace-write` restricts writes to `writableRoots`, `scratchDir`, and optional `cacheDir`,
 *   while protecting `.git/hooks` from modification.
 * - `networkMode: 'none'` emits zero network allow rules (blocks external & localhost sockets).
 */
export function buildSeatbeltProfile(
  spec: ProcessSandboxSpec,
  options: { scratchDir: string; cwd: string; pty?: boolean },
): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '',
    '; Minimal process & runtime primitives',
    '(allow process-exec*)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow file-read-metadata)',
    '(allow mach-lookup',
    '  (global-name "com.apple.system.logger")',
    '  (global-name "com.apple.system.notification_center")',
    '  (global-name "com.apple.CoreServices.coreservicesd")',
    '  (global-name "com.apple.SecurityServer")',
    '  (global-name "com.apple.cfprefsd.daemon")',
    '  (global-name "com.apple.cfprefsd.agent"))',
    '',
    '; Standard device nodes',
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero"))',
    '(allow file-read* (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper"))',
    ...(options.pty
      ? ['(allow file-read* file-write* (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))']
      : []),
  ]

  const scratch = normalizeMacosPath(options.scratchDir)
  const readableRoots = dedupeNormalized([
    ...MACOS_SYSTEM_READ_ROOTS,
    ...spec.readableRoots,
    ...spec.writableRoots,
    options.cwd,
    scratch,
    ...(spec.cacheDir ? [spec.cacheDir] : []),
  ])

  lines.push('', '; Read-only system, toolchain, and workspace roots')
  for (const root of readableRoots) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(root)}"))`)
  }

  // Write rules
  const writeTargets: string[] = [scratch]
  if (spec.fsMode === 'workspace-write') {
    writeTargets.push(...spec.writableRoots)
    if (spec.cacheDir) writeTargets.push(spec.cacheDir)
  }
  const normalizedWrites = dedupeNormalized(writeTargets)
  lines.push('', `; Write policy (fsMode=${spec.fsMode})`)
  for (const target of normalizedWrites) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(target)}"))`)
  }

  // Protect .git/hooks inside writable roots from hook-injection persistence
  if (spec.fsMode === 'workspace-write') {
    for (const root of dedupeNormalized(spec.writableRoots)) {
      const hooksDir = path.posix.join(root, '.git', 'hooks')
      lines.push(`(deny file-write* (subpath "${escapeSbplString(hooksDir)}"))`)
    }
  }

  // Explicit sensitive read/write deny list (takes precedence over broader read allowances)
  const denyPaths = dedupeNormalized(
    spec.denyReadPaths?.length ? spec.denyReadPaths : defaultSensitiveDenyReadPaths(),
  )
  if (denyPaths.length > 0) {
    lines.push('', '; Sensitive credential and engine state deny rules')
    for (const sensitive of denyPaths) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(sensitive)}"))`)
    }
  }

  // Network policy
  lines.push('', `; Network policy (networkMode=${spec.networkMode})`)
  if (spec.networkMode === 'full') {
    lines.push('(allow network*)')
  } else if (spec.networkMode === 'proxy-only' && spec.proxyEndpoint) {
    if (spec.proxyEndpoint.kind === 'uds') {
      const sock = normalizeMacosPath(spec.proxyEndpoint.path)
      lines.push(`(allow network-outbound (local unix-socket (literal "${escapeSbplString(sock)}")))`)
    } else {
      const port = Math.floor(spec.proxyEndpoint.port)
      if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`Invalid Seatbelt proxy loopback port: ${spec.proxyEndpoint.port}`)
      }
      lines.push(`(allow network-outbound (remote tcp "localhost:${port}"))`)
    }
  } else {
    lines.push('; networkMode=none -> all network operations remain denied by default')
  }

  return lines.join('\n') + '\n'
}

export class MacosSeatbeltAdapter implements ProcessSandboxAdapter {
  readonly mechanism = 'macos-seatbelt' as const
  readonly platform: NodeJS.Platform = 'darwin'

  constructor(private readonly sandboxExecPath = SANDBOX_EXEC_PATH) {}

  async probe(): Promise<OsSandboxCapabilities> {
    if (process.platform !== 'darwin' || !fs.existsSync(this.sandboxExecPath)) {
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
        platform: 'darwin',
        mechanism: 'none',
        readOnlyFsEnforced: false,
        processAndUiIsolated: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      }
    }
    return {
      platform: 'darwin',
      mechanism: this.mechanism,
      readOnlyFsEnforced: true,
      processAndUiIsolated: true,
      workspaceWriteFsEnforced: true,
      networkIsolated: true,
      ptySupported: true,
    }
  }

  async selfTest(): Promise<SandboxSelfTestResult> {
    if (process.platform !== 'darwin' || !fs.existsSync(this.sandboxExecPath)) {
      return {
        ok: false,
        mechanism: 'none',
        detail: `sandbox-exec not available at ${this.sandboxExecPath}`,
      }
    }
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-seatbelt-selftest-'))
    const allowedDir = path.join(base, 'ws')
    const deniedDir = path.join(base, 'outside')
    const scratchDir = path.join(base, 'scratch')
    const profilePath = path.join(base, 'selftest.sb')
    fs.mkdirSync(allowedDir, { recursive: true })
    fs.mkdirSync(deniedDir, { recursive: true })
    fs.mkdirSync(scratchDir, { recursive: true })

    let server: net.Server | undefined
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server = net.createServer()
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          const addr = server!.address()
          if (addr && typeof addr === 'object') resolve(addr.port)
          else reject(new Error('Failed to bind localhost probe port'))
        })
      })

      const profile = buildSeatbeltProfile(
        {
          fsMode: 'workspace-write',
          networkMode: 'none',
          writableRoots: [allowedDir],
          readableRoots: [path.dirname(process.execPath)],
          denyReadPaths: [deniedDir],
          scratchDir,
        },
        { scratchDir, cwd: allowedDir },
      )
      fs.writeFileSync(profilePath, profile, { mode: 0o600 })

      const probeScript = [
        'const fs = require("node:fs"), net = require("node:net"), path = require("node:path");',
        'const [ws, outside, portStr] = process.argv.slice(1);',
        'fs.writeFileSync(path.join(ws, "ok.txt"), "ok");',
        'let outsideBlocked = false;',
        'try { fs.writeFileSync(path.join(outside, "bad.txt"), "bad"); } catch { outsideBlocked = true; }',
        'const s = net.connect(Number(portStr), "127.0.0.1");',
        's.on("connect", () => { console.log(JSON.stringify({ outsideBlocked, netBlocked: false })); s.destroy(); process.exit(0); });',
        's.on("error", () => { console.log(JSON.stringify({ outsideBlocked, netBlocked: true })); process.exit(0); });',
      ].join(' ')

      const res = spawnSync(
        this.sandboxExecPath,
        ['-f', profilePath, '--', process.execPath, '-e', probeScript, allowedDir, deniedDir, String(port)],
        { cwd: allowedDir, encoding: 'utf8', timeout: 10_000 },
      )
      if (res.status !== 0) {
        return {
          ok: false,
          mechanism: 'none',
          detail: `Seatbelt self-test exited ${res.status}: ${(res.stderr || res.stdout).trim()}`,
        }
      }
      const parsed = JSON.parse(res.stdout.trim()) as { outsideBlocked?: boolean; netBlocked?: boolean }
      const ok = parsed.outsideBlocked === true && parsed.netBlocked === true
      return {
        ok,
        mechanism: ok ? this.mechanism : 'none',
        detail: ok
          ? 'macOS Seatbelt self-test passed (workspace-write + outside-write blocked + network blocked)'
          : `macOS Seatbelt self-test failed assertions: ${res.stdout.trim()}`,
        readOnlyFsEnforced: ok,
        workspaceWriteFsEnforced: ok,
        networkIsolated: parsed.netBlocked === true,
      }
    } catch (error) {
      return {
        ok: false,
        mechanism: 'none',
        detail: error instanceof Error ? error.message : String(error),
      }
    } finally {
      try { server?.close() } catch {}
      try { fs.rmSync(base, { recursive: true, force: true }) } catch {}
    }
  }

  async spawn(request: SandboxedSpawnRequest): Promise<SandboxedProcessHandle> {
    if (process.platform !== 'darwin' || !fs.existsSync(this.sandboxExecPath)) {
      throw Object.assign(
        new Error(`macOS Seatbelt (${this.sandboxExecPath}) is not available on ${process.platform}`),
        { code: 'SANDBOX_BINARY_MISSING' },
      )
    }

    const ownsScratch = !request.spec.scratchDir
    const scratchDir = request.spec.scratchDir
      ? path.resolve(request.spec.scratchDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sbx-scratch-'))
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })

    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sbx-profile-'))
    const profilePath = path.join(profileDir, `${crypto.randomUUID()}.sb`)
    const profileContent = buildSeatbeltProfile(request.spec, { scratchDir, cwd: request.cwd })
    fs.writeFileSync(profilePath, profileContent, { mode: 0o600 })

    const startedAt = Date.now()
    const env: NodeJS.ProcessEnv = {
      ...request.env,
      TMPDIR: scratchDir,
    }
    const child = spawn(
      this.sandboxExecPath,
      ['-f', profilePath, '--', request.command, ...request.args],
      {
        cwd: request.cwd,
        env,
        stdio: request.stdio,
        detached: true,
      },
    )

    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      try { fs.rmSync(profileDir, { recursive: true, force: true }) } catch {}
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
    if (process.platform !== 'darwin' || !fs.existsSync(this.sandboxExecPath)) {
      throw Object.assign(
        new Error(`macOS Seatbelt (${this.sandboxExecPath}) is not available on ${process.platform}`),
        { code: 'SANDBOX_BINARY_MISSING' },
      )
    }

    const ownsScratch = !request.spec.scratchDir
    const scratchDir = request.spec.scratchDir
      ? path.resolve(request.spec.scratchDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sbx-scratch-'))
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })

    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sbx-profile-'))
    const profilePath = path.join(profileDir, `${crypto.randomUUID()}.sb`)
    const profileContent = buildSeatbeltProfile(request.spec, { scratchDir, cwd: request.cwd, pty: true })
    fs.writeFileSync(profilePath, profileContent, { mode: 0o600 })

    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      try { fs.rmSync(profileDir, { recursive: true, force: true }) } catch {}
      if (ownsScratch) {
        try { fs.rmSync(scratchDir, { recursive: true, force: true }) } catch {}
      }
    }

    return {
      command: this.sandboxExecPath,
      args: ['-f', profilePath, '--', request.command, ...request.args],
      env: { ...request.env, TMPDIR: scratchDir },
      dispose,
    }
  }
}
