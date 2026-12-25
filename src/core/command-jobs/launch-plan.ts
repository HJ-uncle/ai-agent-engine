import fs from 'node:fs'
import path from 'node:path'

export interface CommandLaunchPlan {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

const WINDOWS_BUILTINS = new Set(['dir', 'type', 'copy', 'move', 'del', 'rd', 'md', 'mkdir', 'rmdir', 'ren', 'rename',
  'cls', 'echo', 'set', 'cd', 'pushd', 'popd', 'title', 'ver', 'vol', 'path', 'assoc', 'ftype', 'mklink'])
const WINDOWS_EXECUTABLE = /\.(?:com|exe|cmd|bat)$/i

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  // Windows passes the first case-insensitive key after sorting to its child.
  const key = Object.keys(env).sort().find(key => key.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile() } catch { return false }
}

/** Resolve exactly the Windows executable search space; do not infer a shell for unknown commands. */
export function resolveWindowsExecutable(command: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const directories = /[\\/]/.test(command) || path.win32.isAbsolute(command)
    ? ['']
    : [cwd, ...(environmentValue(env, 'PATH') ?? '').split(';').map(value => value.replace(/^"|"$/g, ''))]
  const extensions = WINDOWS_EXECUTABLE.test(command) ? ['']
    : (environmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.(?:com|exe|cmd|bat)$/i.test(ext))
  for (const directory of directories) {
    const base = path.win32.resolve(cwd, directory, command)
    for (const extension of extensions) {
      const candidate = base + extension
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

/** Guard an argv API against a whole shell line without rejecting real paths containing spaces. */
export function commandLooksLikeShellLine(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!/\s/.test(command)) return false
  const directories = /[\\/]/.test(command) || path.isAbsolute(command) ? [''] : ['', ...(env.PATH ?? '').split(path.delimiter)]
  if (directories.some(directory => isFile(path.resolve(cwd, directory, command)))) return false
  if (process.platform === 'win32' && resolveWindowsExecutable(command, cwd, env)) return false
  // A missing explicit executable is still a valid argv request. Let spawn report ENOENT.
  if (/[\\/]/.test(command) && /\.(?:exe|com|cmd|bat)$/i.test(command) && !/["\r\n]/.test(command)) return false
  return true
}

const escapeCmdMeta = (value: string): string => value.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1')

function quoteCmdArgument(value: string, doubleEscape: boolean): string {
  // Encode the C-runtime argv first, then protect it from cmd's metacharacter pass.
  let quoted = '"'
  let slashes = 0
  for (const character of value) {
    if (character === '\\') { slashes++; continue }
    quoted += '\\'.repeat(character === '"' ? slashes * 2 + 1 : slashes) + character
    slashes = 0
  }
  quoted += '\\'.repeat(slashes * 2) + '"'
  const escaped = escapeCmdMeta(quoted)
  // Batch entrypoints expand their argument vector through a second cmd parser pass.
  return doubleEscape ? escapeCmdMeta(escaped) : escaped
}

export interface WindowsCommandLineSpec {
  applicationName: string | null
  commandLine: string
}

/** Quote one argv item using Microsoft C-runtime / CommandLineToArgvW rules. */
export function quoteWindowsArg(value: string): string {
  if (value.length === 0) return '""'
  if (!/[\s"]/.test(value)) return value
  let quoted = '"'
  let slashes = 0
  for (const character of value) {
    if (character === '\\') { slashes++; continue }
    quoted += '\\'.repeat(character === '"' ? slashes * 2 + 1 : slashes) + character
    slashes = 0
  }
  return quoted + '\\'.repeat(slashes * 2) + '"'
}

/**
 * Construct raw Win32 CreateProcessW arguments from a resolved launch plan.
 * Preserves verbatim arguments (e.g. `cmd.exe /d /s /c "..."`) without
 * re-escaping inner quotes.
 */
export function buildWindowsCommandLine(plan: CommandLaunchPlan): WindowsCommandLineSpec {
  const applicationName = path.win32.isAbsolute(plan.command) && isFile(plan.command) ? plan.command : null
  if (plan.windowsVerbatimArguments) {
    const argv0 = /^".*"$/.test(plan.command) || !/[ \t]/.test(plan.command) ? plan.command : quoteWindowsArg(plan.command)
    return {
      applicationName,
      commandLine: plan.args.length ? `${argv0} ${plan.args.join(' ')}` : argv0,
    }
  }
  return {
    applicationName,
    commandLine: [quoteWindowsArg(plan.command), ...plan.args.map(quoteWindowsArg)].join(' '),
  }
}

/**
 * Build arguments compatible with `node-pty` spawn from a resolved launch plan.
 * On Windows, passing a verbatim string avoids `node-pty`'s `argsToCommandLine`
 * re-escaping inner quotes for `cmd.exe /d /s /c "..."` and `.cmd`/`.bat` wrappers.
 */
export function buildPtySpawnArgs(plan: CommandLaunchPlan, platform: NodeJS.Platform = process.platform): string | string[] {
  if (platform !== 'win32' || plan.args.length === 0) return [...plan.args]
  if (plan.windowsVerbatimArguments) return plan.args.join(' ')
  return plan.args.map(quoteWindowsArg).join(' ')
}

export function createCommandLaunchPlan(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform): CommandLaunchPlan {
  if (platform !== 'win32') return { command, args: [...args] }
  const resolved = resolveWindowsExecutable(command, cwd, env)
  // cmd parses a /c script itself, not with the native executable argv grammar.
  // Preserve that one script verbatim; quoting its inner quotes as \" corrupts JS and paths.
  const scriptIndex = args.findIndex(arg => /^\/c$/i.test(arg))
  if (/^(?:cmd|cmd\.exe)$/i.test(path.win32.basename(resolved ?? command)) && scriptIndex === args.length - 2 && scriptIndex >= 0 &&
    args.slice(0, scriptIndex).every(arg => /^\/(?:d|s|q|a|u|[evf]:(?:on|off))$/i.test(arg))) {
    return { command: resolved ?? command,
      args: ['/d', '/s', ...args.slice(0, scriptIndex).filter(arg => !/^\/[ds]$/i.test(arg)), '/c', '"' + args[scriptIndex + 1] + '"'],
      windowsVerbatimArguments: true }
  }
  const builtin = WINDOWS_BUILTINS.has(command.toLowerCase())
  const batch = /\.(?:cmd|bat)$/i.test(resolved ?? command)
  if (!builtin && !batch) return { command: resolved ?? command, args: [...args] }
  // cmd silently cuts an argument at CR/LF even when it is quoted. Never launch a
  // truncated command; multiline interpreter source can use direct node/python argv.
  if (args.some(arg => /[\r\n]/.test(arg))) {
    throw Object.assign(new Error('Windows .cmd/.bat 或内置命令不能可靠传递含换行的单个参数。请直接调用 node/python 并将源码作为 args 的一项，或保存脚本文件后运行；未执行此命令。'),
      { code: 'COMMAND_INVALID_ARGUMENTS' })
  }
  const executable = path.win32.normalize(builtin ? command : resolved ?? command)
  // cmd probes ancestors of an unquoted batch path, which AppContainer can deny
  // even for an accessible file. Quote the resolved path inside /s /c's outer
  // quotes, but keep escaping paths with variable expansion or control syntax.
  const program = batch && resolved && !/["%!\r\n]/.test(executable) ? `"${executable}"` : escapeCmdMeta(executable)
  const shellLine = [program, ...args.map(arg => quoteCmdArgument(arg, batch))].join(' ')
  return { command: environmentValue(env, 'COMSPEC') || 'cmd.exe',
    args: ['/d', '/s', '/c', '"' + shellLine + '"'], windowsVerbatimArguments: true }
}

export interface SandboxRunnerArgsOptions {
  protocolVersion?: 1 | 2
  backend?: 'auto' | 'low-il' | 'appcontainer'
  mode: 'read-only' | 'restricted' | 'workspace-write'
  fsMode?: 'read-only' | 'workspace-write'
  networkMode?: 'none' | 'proxy-only' | 'full'
  profileName?: string
  cleanupAcls?: boolean
  allowRoPaths?: string[]
  allowRwPaths?: string[]
  allowPipePaths?: string[]
  cwd: string
  interactive: boolean
  pty?: { cols: number; rows: number }
  controlChannel?: string
  maxProcesses?: number
  maxMemoryMb?: number
  sandboxTempDir?: string
  cpuSpinPollMs?: number
  cpuSpinWindows?: number
}

/**
 * Construct CLI argv for `aether-sandbox-runner.exe` from a resolved launch plan.
 * Supports Protocol v1 (Low IL Restricted Token) and Protocol v2 (Windows AppContainer).
 * Preserves `windowsVerbatimArguments` via `--verbatim-args` without double-escaping.
 */
export function buildSandboxRunnerArgs(plan: CommandLaunchPlan, options: SandboxRunnerArgsOptions): string[] {
  const protocolVersion = options.protocolVersion ?? 1
  const runnerArgs: string[] = [
    '--protocol-version', String(protocolVersion),
    '--mode', options.mode,
    '--cwd', options.cwd,
    '--stdin-mode', options.interactive ? 'pipe' : 'null',
  ]
  if (options.backend) {
    runnerArgs.push('--backend', options.backend)
  }
  if (options.fsMode) {
    runnerArgs.push('--fs-mode', options.fsMode)
  }
  if (options.networkMode) {
    runnerArgs.push('--network-mode', options.networkMode)
  }
  if (options.profileName) {
    runnerArgs.push('--profile-name', options.profileName)
  }
  if (options.cleanupAcls) {
    runnerArgs.push('--cleanup-acls')
  }
  if (options.allowRoPaths) {
    for (const dir of options.allowRoPaths) {
      if (dir) runnerArgs.push('--allow-ro', dir)
    }
  }
  if (options.allowRwPaths) {
    for (const dir of options.allowRwPaths) {
      if (dir) runnerArgs.push('--allow-rw', dir)
    }
  }
  if (options.allowPipePaths) {
    for (const pipePath of options.allowPipePaths) {
      if (pipePath) runnerArgs.push('--allow-pipe', pipePath)
    }
  }
  if (options.controlChannel) {
    runnerArgs.push('--control-channel', options.controlChannel)
  }
  if (options.sandboxTempDir) {
    runnerArgs.push('--sandbox-temp-dir', options.sandboxTempDir)
  }
  if (typeof options.maxProcesses === 'number' && Number.isFinite(options.maxProcesses) && options.maxProcesses > 0) {
    runnerArgs.push('--max-processes', String(Math.floor(options.maxProcesses)))
  }
  if (typeof options.maxMemoryMb === 'number' && Number.isFinite(options.maxMemoryMb) && options.maxMemoryMb > 0) {
    runnerArgs.push('--max-memory-mb', String(Math.floor(options.maxMemoryMb)))
  }
  if (typeof options.cpuSpinPollMs === 'number' && Number.isFinite(options.cpuSpinPollMs) && options.cpuSpinPollMs >= 0) {
    runnerArgs.push('--cpu-spin-poll-ms', String(Math.floor(options.cpuSpinPollMs)))
  }
  if (typeof options.cpuSpinWindows === 'number' && Number.isFinite(options.cpuSpinWindows) && options.cpuSpinWindows >= 0) {
    runnerArgs.push('--cpu-spin-windows', String(Math.floor(options.cpuSpinWindows)))
  }
  if (options.pty) {
    runnerArgs.push('--pty', '--cols', String(Math.floor(options.pty.cols)), '--rows', String(Math.floor(options.pty.rows)))
  }
  if (plan.windowsVerbatimArguments) {
    runnerArgs.push('--verbatim-args')
  }
  runnerArgs.push('--cmd', plan.command)
  for (const arg of plan.args) {
    runnerArgs.push('--arg', arg)
  }
  return runnerArgs
}
