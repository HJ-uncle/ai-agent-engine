import type { CommandSandboxStatus } from '../command-jobs/types.js'

export type SandboxDenialCategory = 'network' | 'fs_write' | 'fs_read' | 'ipc_pipe'

export interface SandboxDenialClassification {
  category: SandboxDenialCategory
  matchedSignal: string
  notice: string
}

const NETWORK_DENIAL_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'sandbox-proxy-blocked', regex: /Blocked by Aether sandbox network policy/i },
  { label: 'ENETUNREACH', regex: /\b(?:WSA)?ENETUNREACH\b|\b10051\b/i },
  { label: 'EHOSTUNREACH', regex: /\b(?:WSA)?EHOSTUNREACH\b|\b10065\b/i },
  { label: 'WSAEACCES', regex: /\bWSAEACCES\b|\b10013\b/i },
  { label: 'socket-permission-denied', regex: /(?:EACCES|EPERM|PermissionError|Operation not permitted|Access is denied|Permission denied)[^\n]{0,120}(?:socket|connect|network|AF_INET|tcp|udp|http|https|dns)/i },
  { label: 'connect-permission-denied', regex: /(?:socket|connect|network|fetch|curl|urllib|requests|npm ERR! network)[^\n]{0,120}(?:EACCES|EPERM|PermissionError|Operation not permitted|Access is denied|Permission denied|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|getaddrinfo)/i },
  { label: 'dns-resolution-failed', regex: /\b(?:EAI_AGAIN|ENOTFOUND|WSAHOST_NOT_FOUND|getaddrinfo)\b|Could not resolve host|Temporary failure in name resolution|Failed to establish a new connection/i },
  { label: 'ECONNREFUSED', regex: /\bECONNREFUSED\b/i },
]

const FS_WRITE_EXPLICIT_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'EROFS', regex: /\bEROFS\b|read-only file system/i },
  { label: 'node-fs-write-denied', regex: /\b(?:EACCES|EPERM)\b[^\n]{0,100}\b(?:mkdir|rmdir|unlink|rename|copyfile|chmod|chown|symlink|link|truncate|utime|write|appendFile|writeFile)\b/i },
  { label: 'write-operation-denied', regex: /(?:cannot create|failed to create|unable to create|cannot write|failed to write|unable to write|could not write|could not lock|unable to create lock|cannot touch|cannot open [^\n]{0,80} for writing|error writing|mkdir:[^\n]{0,80}(?:Permission denied|Access is denied|拒绝访问))[^\n]{0,120}/i },
  { label: 'git-write-denied', regex: /fatal: Unable to create '[^']+\.lock'|error: could not lock config file|unable to write sha1 filename/i },
  { label: 'python-write-denied', regex: /PermissionError:[^\n]{0,120}(?:write|mkdir|unlink|rename|remove)/i },
]

const FS_READ_EXPLICIT_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'node-fs-read-denied', regex: /\b(?:EACCES|EPERM)\b[^\n]{0,100}\b(?:scandir|readdir|stat|lstat|read|readFile|opendir|access)\b/i },
  { label: 'read-operation-denied', regex: /(?:cannot open directory|cannot access|cannot read|failed to read|unable to read|could not read|cannot open [^\n]{0,80} for reading|error reading|ls:[^\n]{0,80}(?:Permission denied|Access is denied|拒绝访问)|cat:[^\n]{0,80}(?:Permission denied|Access is denied|拒绝访问))[^\n]{0,120}/i },
  { label: 'python-read-denied', regex: /PermissionError:[^\n]{0,120}(?:listdir|scandir|stat|read|open)/i },
]

const GENERIC_PERMISSION_DENIED = /\b(?:EACCES|EPERM)\b|Access is denied|Permission denied|Operation not permitted|UnauthorizedAccessException|PermissionError|拒绝访问/i

/**
 * Classify kernel-enforced OS sandbox denials from command exit status and recent stderr.
 * Pure, deterministic, zero I/O; returns undefined when the command succeeded, ran unsandboxed,
 * or failed without recognizable sandbox denial signals.
 */
export function classifySandboxDenial(
  sandbox: CommandSandboxStatus | undefined,
  exitCode: number | null,
  recentStderr: string,
): SandboxDenialClassification | undefined {
  if (!sandbox?.enforced) return undefined
  if (exitCode === 0) return undefined
  const text = (recentStderr ?? '').trim()
  if (!text) return undefined

  const fsMode = sandbox.fsMode ?? sandbox.effectiveMode
  const networkMode = sandbox.networkMode ?? (sandbox.networkIsolated ? 'none' : 'full')

  // 1. Network denial (only classify generic network errors when network is actually restricted)
  const networkRestricted = networkMode !== 'full' || sandbox.networkIsolated === true
  if (networkRestricted) {
    for (const { label, regex } of NETWORK_DENIAL_PATTERNS) {
      // ECONNREFUSED under proxy-only may be an ordinary local server error unless proxy is mentioned;
      // under networkMode === 'none' it is a strong sandbox isolation signal.
      if (label === 'ECONNREFUSED' && networkMode !== 'none' && !/proxy/i.test(text)) {
        continue
      }
      if (regex.test(text)) {
        return buildClassification('network', label, sandbox, fsMode, networkMode)
      }
    }
  } else {
    // Even if networkMode is reported full, an explicit Aether sandbox proxy block is still a network denial.
    if (NETWORK_DENIAL_PATTERNS[0].regex.test(text)) {
      return buildClassification('network', NETWORK_DENIAL_PATTERNS[0].label, sandbox, fsMode, networkMode)
    }
  }

  // 2. Explicit filesystem write denial
  if (fsMode === 'read-only' || fsMode === 'workspace-write' || fsMode === 'restricted') {
    for (const { label, regex } of FS_WRITE_EXPLICIT_PATTERNS) {
      if (regex.test(text)) {
        return buildClassification('fs_write', label, sandbox, fsMode, networkMode)
      }
    }
  }

  // 3. Explicit filesystem read denial
  for (const { label, regex } of FS_READ_EXPLICIT_PATTERNS) {
    if (regex.test(text)) {
      return buildClassification('fs_read', label, sandbox, fsMode, networkMode)
    }
  }

  // 4. Generic EACCES / EPERM / Access is denied fallback disambiguated by sandbox fsMode & open() hints
  const genericMatch = GENERIC_PERMISSION_DENIED.exec(text)
  if (genericMatch) {
    // Node `EACCES: permission denied, open '...'` happens on both read and write;
    // in read-only mode treat generic permission denied as fs_write (most common write attempt blocked),
    // in workspace-write mode check for write hints otherwise treat as fs_read (host path outside workspace).
    const looksLikeWriteHint = /\b(?:write|save|create|output|out|dist|build|cache|lock|install|commit|redirect)\b/i.test(text)
    if (fsMode === 'read-only' || fsMode === 'restricted' || looksLikeWriteHint) {
      return buildClassification('fs_write', genericMatch[0], sandbox, fsMode, networkMode)
    }
    return buildClassification('fs_read', genericMatch[0], sandbox, fsMode, networkMode)
  }

  return undefined
}

function buildClassification(
  category: SandboxDenialCategory,
  matchedSignal: string,
  sandbox: CommandSandboxStatus,
  fsMode: string,
  networkMode: string,
): SandboxDenialClassification {
  let summary: string
  let needDesc: string
  if (category === 'network') {
    summary = `命令在 OS 沙箱内尝试访问网络但被内核阻断（networkMode=${networkMode}）。`
    needDesc = '访问外部网络'
  } else if (category === 'fs_write') {
    summary = `命令在 OS 沙箱内尝试写入受限路径但被内核阻断（fsMode=${fsMode}）。`
    needDesc = '写入当前沙箱允许范围之外的路径'
  } else {
    summary = `命令在 OS 沙箱内尝试读取受限宿主路径但被内核阻断（fsMode=${fsMode}）。`
    needDesc = '读取当前沙箱允许范围之外的路径'
  }

  const notice =
    `[sandbox:blocked category=${category} mechanism=${sandbox.mechanism} fsMode=${fsMode} networkMode=${networkMode}] ` +
    `${summary}如确需${needDesc}，请重新调用 execute_cmd 并设置 unsandboxed=true 及具体的 escalationReason，向用户申请单次宿主执行授权。`

  return { category, matchedSignal, notice }
}

const NAMED_PIPE_SUSPECT_COMMANDS = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'tsx', 'ts-node',
  'playwright', 'electron', 'vitest', 'jest',
])

const CMD_PIPE_HANG_SCRIPT_RE = /(?:^|[&|;]\s*)(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+(?:[^\r\n&|;]*\s)?--test(?:\s|$)|(?:^|[&|;]\s*)(?:(?:npx|npm\s+exec|pnpm\s+(?:exec|dlx)|yarn(?:\s+exec)?)\s+(?:-[^\s]+\s+)*)?(?:playwright|electron)(?:\.cmd|\.exe)?(?:\s|$)/i
const CMD_PIPE_SUSPECT_SCRIPT_RE = /(?:^|[&|;]\s*)(?:(?:"[^"]*(?:node|npm|npx|pnpm|yarn|bun|tsx|ts-node|playwright|electron|vitest|jest)(?:\.cmd|\.exe)?"|(?:node|npm|npx|pnpm|yarn|bun|tsx|ts-node|playwright|electron|vitest|jest)(?:\.cmd|\.exe)?))(?:\s|$)/i

function normalizeCommandBaseName(command: string): string {
  const cleaned = command.trim().replace(/^"(.*)"$/, '$1')
  const parts = cleaned.split(/[\\/]/)
  const base = parts[parts.length - 1] ?? cleaned
  return base.toLowerCase().replace(/\.(?:cmd|bat|exe|com)$/i, '')
}

function cmdScriptPayload(args: readonly string[]): string | undefined {
  const idx = args.findIndex(arg => /^\/c$/i.test(arg))
  if (idx < 0 || idx >= args.length - 1) return undefined
  return args.slice(idx + 1).join(' ').trim().replace(/^"(.*)"$/, '$1')
}

function hasNodeTestFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--' || arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print' || arg === '-c' || arg === '--check') {
      return false
    }
    if (arg === '--test' || arg.startsWith('--test-')) {
      return true
    }
    // Once a positional script path appears, trailing flags belong to that script.
    if (!arg.startsWith('-')) {
      return false
    }
  }
  return false
}

function findRunnerTarget(args: readonly string[], startIndex: number): string | undefined {
  for (let i = startIndex; i < args.length; i++) {
    const token = args[i]
    if (!token || token === '--') continue
    if (token.startsWith('-')) continue
    return normalizeCommandBaseName(token)
  }
  return undefined
}

/**
 * Detect high-confidence commands that spawn child processes with `stdio: 'pipe'`
 * (or Playwright's `--remote-debugging-pipe`) and therefore busy-loop indefinitely
 * inside Windows AppContainer where global `\\.\pipe\uv\*` creation is denied.
 * Pure, deterministic, zero I/O.
 */
export function detectWindowsAppContainerPipeHangCommand(
  command: string,
  args: readonly string[],
): string | undefined {
  const base = normalizeCommandBaseName(command)
  if (base === 'node' && hasNodeTestFlag(args)) return 'node --test'
  if (base === 'playwright') return 'playwright'
  if (base === 'electron') return 'electron'
  if (base === 'npx' || base === 'bunx') {
    const target = findRunnerTarget(args, 0)
    if (target === 'playwright' || target === 'electron') return `${base} ${target}`
  }
  if ((base === 'npm' || base === 'pnpm' || base === 'yarn') && args.length >= 2) {
    const sub = args[0]?.toLowerCase()
    if (sub === 'exec' || sub === 'dlx') {
      const target = findRunnerTarget(args, 1)
      if (target === 'playwright' || target === 'electron') return `${base} ${sub} ${target}`
    }
  }
  if (base === 'cmd') {
    const script = cmdScriptPayload(args)
    if (script && CMD_PIPE_HANG_SCRIPT_RE.test(script)) {
      if (/\bplaywright\b/i.test(script)) return 'cmd /c playwright'
      if (/\belectron\b/i.test(script)) return 'cmd /c electron'
      return 'cmd /c node --test'
    }
  }
  return undefined
}

function isNamedPipeSuspectCommand(command: string, args: readonly string[]): boolean {
  const base = normalizeCommandBaseName(command)
  if (NAMED_PIPE_SUSPECT_COMMANDS.has(base)) return true
  if (base === 'cmd') {
    const script = cmdScriptPayload(args)
    return Boolean(script && CMD_PIPE_SUSPECT_SCRIPT_RE.test(script))
  }
  return false
}

/**
 * Diagnose silent timeouts under Windows AppContainer where Node/libuv child-process
 * piping (`\\.\pipe\uv\*`) can spin synchronously with zero stdout/stderr output.
 * Pure, deterministic, zero I/O.
 */
export function classifySandboxTimeout(
  sandbox: CommandSandboxStatus | undefined,
  status: string,
  command: string,
  args: readonly string[],
  recentOutput: string,
): SandboxDenialClassification | undefined {
  if (!sandbox?.enforced) return undefined
  if (sandbox.mechanism !== 'windows-appcontainer') return undefined
  if (status !== 'timed_out') return undefined
  if ((recentOutput ?? '').trim().length > 0) return undefined
  if (!isNamedPipeSuspectCommand(command, args)) return undefined

  const fsMode = sandbox.fsMode ?? sandbox.effectiveMode
  const networkMode = sandbox.networkMode ?? (sandbox.networkIsolated ? 'none' : 'full')
  return {
    category: 'ipc_pipe',
    matchedSignal: 'appcontainer-timeout-empty-output',
    notice:
      `[sandbox:blocked category=ipc_pipe mechanism=${sandbox.mechanism} fsMode=${fsMode} networkMode=${networkMode}] ` +
      `命令在 Windows AppContainer 内超时且无输出，疑似子进程 stdio: 'pipe' 访问全局命名管道 \\\\.\\pipe\\uv\\* 被拒导致 Node/libuv 忙等（会阻塞事件循环导致内部 timeout 失效）。` +
      `未自动重跑。如确需运行测试、启动浏览器或使用子进程管道，请重新调用 execute_cmd 并设置 unsandboxed=true 及具体的 escalationReason，向用户申请单次宿主执行授权。`,
  }
}
