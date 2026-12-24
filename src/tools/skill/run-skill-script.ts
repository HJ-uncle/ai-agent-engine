/**
 * run_skill_script 工具
 *
 * 专为外部 Skill 脚本设计：
 *  - 自动注入 SKILLS_ROOT 环境变量
 *  - 支持 shell 展开（$SKILLS_ROOT、管道、重定向等）
 *  - cwd 设置为 SKILLS_ROOT，而非受限的 workspace 沙箱
 *  - 继承宿主机完整 PATH（Playwright、Node、Python 等）
 *
 * 与 execute_cmd 的区别：
 *  - execute_cmd 面向通用沙箱命令（白名单保护）
 *  - run_skill_script 面向可信技能脚本（SKILLS_ROOT 内的脚本）
 *
 *  - Windows 下声明 PYTHONUTF8=1 / PYTHONIOENCODING=utf-8 / LANG=C.UTF-8
 *    让 bash 拉起的 python 子进程默认按 UTF-8 编解码，避免 GBK 乱码
 *    fromfile_prefix_chars='@'，但多数 skill 脚本，
 *    会把 @path 当成普通参数导致解析错误
 */

import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { AgentContext, Tool, ToolResult } from '../../core/agent-context/index.js'
import { directWindowsScript, invocationTokens } from './script-invocation.js'
import { extensionPolicy } from '../../security/tool-policy.js'
import { getSecurityMode } from '../../security/policy-engine.js'
import {
  buildSandboxedExtensionEnv,
  defaultSensitiveDenyReadPaths,
  isForbiddenSandboxEnvKey,
  resolveExtensionFsMode,
  resolveExtensionNetworkPolicy,
  resolveWorkspaceSandboxCache,
} from '../../core/sandbox/extension-policy.js'
import { resolveActiveSandboxAdapter } from '../../core/sandbox/registry.js'
import type { ExtensionSandboxConfig, SandboxedProcessHandle } from '../../core/sandbox/types.js'
import { globalSkillsRoot } from '../../skills/import-pipeline.js'
import { projectSkillRoots } from '../../skills/project-skills.js'
import { projectDataPath } from '../../core/project-storage.js'
import { stopCommandProcessTree } from '../../core/command-jobs/process-tree.js'
import { MAX_OPERATION_TIMEOUT_MS, validateOperationTimeout } from '../../core/utils/operation-timeout.js'


/** Resolve the layer containing the skill named in a `$SKILLS_ROOT/...` path. */
export function resolveSkillRoot(command: string, projectRoot?: string): string {
  const candidates = [
    ...projectSkillRoots(projectRoot ?? process.cwd()),
    process.env.SKILLS_ROOT ? path.resolve(process.cwd(), process.env.SKILLS_ROOT) : '',
    globalSkillsRoot(),
  ].filter((candidate, index, all): candidate is string => Boolean(candidate) && all.indexOf(candidate) === index)
  const skillMatch = command.match(/\$SKILLS_ROOT[\\/]([^\s/\\"']+)/)
  const matchingRoot = skillMatch
    ? candidates.find((candidate) => fs.existsSync(path.join(candidate, skillMatch[1])))
    : undefined
  return matchingRoot ?? candidates.find((candidate) => fs.existsSync(candidate)) ?? projectDataPath(projectRoot ?? process.cwd(), 'skills')
}

export const runSkillScriptTool: Tool & { source: string } = {
  name: 'run_skill_script',
  displayName: '运行技能脚本',
  description:
    '执行技能目录中的 Node.js、Python 或 shell 脚本。' +
    '当 SKILL.md 指示运行 bash 命令（如 `bash "$SKILLS_ROOT/web-search/scripts/search.sh" "query"`）时使用。' +
    '工具会自动注入 SKILLS_ROOT 环境变量。',
  source: 'skill',
  preflight: async (_args, ctx) => extensionPolicy(ctx),
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description:
          '要执行的完整 Shell 命令，必须与 SKILL.md 中展示的格式完全一致。' +
          '示例：`bash "$SKILLS_ROOT/web-search/scripts/search.sh" "TypeScript 5 features" 10`',
      },
      timeoutMs: {
        type: 'integer', minimum: 0, maximum: MAX_OPERATION_TIMEOUT_MS,
        description: '可选执行超时时间（毫秒；省略或 0 表示不限时）。用户停止会话时仍会取消脚本。',
      },
    },
    required: ['command'],
  },

  execute: runSkillScript,
}

export async function runSkillScript(rawArgs: unknown, ctx: AgentContext, boundArgv?: string[]): Promise<ToolResult> {
  const { command, timeoutMs, sandbox: sandboxConfig, networkApproved } = rawArgs as {
    command: string
    timeoutMs?: number
    sandbox?: ExtensionSandboxConfig
    networkApproved?: boolean
  }
  const securityMode = getSecurityMode(ctx.tenantId, ctx.sessionId)
  const resolvedSandbox = (securityMode === 'safe' || sandboxConfig)
    ? await resolveActiveSandboxAdapter()
    : undefined
  const canContainInOsSandbox = Boolean(resolvedSandbox?.adapter)
  const blocked = extensionPolicy(ctx, {
    kind: 'skill',
    containedInOsSandbox: canContainInOsSandbox,
    config: sandboxConfig,
    networkApproved,
  })
  if (blocked) return blocked
  try { validateOperationTimeout(timeoutMs) } catch (error) {
    return { success: false, status: 'failed', output: String(error instanceof Error ? error.message : error) }
  }
  if (typeof command !== 'string' || !command.trim()) return { success: false, status: 'failed', output: 'command must be a non-empty string' }
  if (ctx.signal?.aborted) return { success: false, status: 'cancelled', output: 'Skill script cancelled before start', error: 'Cancelled' }

  // Resolve the skill layer that actually contains the requested script. A
  // process may have deployment built-ins in SKILLS_ROOT plus project/global
  // user skills; always using env SKILLS_ROOT made imported skills invisible
  // to run_skill_script.
  const skillsRoot = resolveSkillRoot(command, ctx.projectRoot)

  if (!fs.existsSync(skillsRoot)) {
    return {
      success: false,
      output: `SKILLS_ROOT directory not found: ${skillsRoot}`,
    }
  }

  const startTime = Date.now()
  const normalizedRoot = skillsRoot.replace(/\\/g, '/')
  const isWindows = process.platform === 'win32'
  const bashPath = process.env.BASH_PATH ?? (isWindows ? 'bash' : '/bin/bash')

  // 替换 $SKILLS_ROOT → 绝对路径（Git Bash 支持正斜杠路径）
  // 不转义空格：命令里的 $SKILLS_ROOT 通常在引号内（"$SKILLS_ROOT/..."），
  // bash 引号会正确处理空格，\ 转义反而会被当成字面量导致路径错误
  const windowsArgv = isWindows ? boundArgv ?? invocationTokens(command, true)?.map(arg => arg.replace(/\$SKILLS_ROOT\b/g, () => normalizedRoot)) : undefined
  const native = isWindows ? directWindowsScript(windowsArgv) : undefined
  // Keep bound arguments literal even when the interpreter needs Bash. They are positional parameters, never shell source.
  const launch = native ?? { command: bashPath, args: boundArgv
    ? ['-c', 'exec "$@"', 'aether-skill', ...boundArgv]
    : ['-c', command.replace(/\$SKILLS_ROOT/g, () => normalizedRoot)] }

  const workspaceRoot = ctx.projectRoot ?? ctx.cwd
  const shouldUseOsSandbox = (securityMode === 'safe' || Boolean(sandboxConfig && sandboxConfig.fsMode !== 'none'))
    && Boolean(resolvedSandbox?.adapter)
  const fsMode = resolveExtensionFsMode('skill', securityMode, sandboxConfig)
  const { ensureDefaultSandboxPolicyProxy, shouldAutoEnableSandboxProxy } = await import('../../core/sandbox/policy-proxy.js')
  const autoProxyEnabled = shouldUseOsSandbox && !sandboxConfig?.networkMode && securityMode === 'safe'
    ? await shouldAutoEnableSandboxProxy()
    : false
  const effectiveSandboxConfig = autoProxyEnabled
    ? { ...(sandboxConfig ?? {}), networkMode: 'proxy-only' as const }
    : sandboxConfig
  const proxyLease = shouldUseOsSandbox && effectiveSandboxConfig?.networkMode === 'proxy-only'
    ? await ensureDefaultSandboxPolicyProxy()
    : undefined
  const networkDecision = resolveExtensionNetworkPolicy({
    kind: 'skill',
    securityMode,
    config: effectiveSandboxConfig,
    networkApproved,
    proxyEndpoint: proxyLease?.endpoint,
  })
  const cacheLayout = (shouldUseOsSandbox && sandboxConfig?.reuseWorkspaceCache !== false)
    ? resolveWorkspaceSandboxCache({
        kind: 'skill',
        workspaceRoot,
        readOnly: fsMode === 'read-only',
      })
    : undefined

  const skillEnvOverrides: Record<string, string> = {
    SKILLS_ROOT: normalizedRoot,
    BASH_PATH: bashPath,
    ...(sandboxConfig?.envOverrides ?? {}),
    ...(networkDecision.effectiveNetworkMode === 'proxy-only' && proxyLease ? proxyLease.env : {}),
  }

  let childEnv: NodeJS.ProcessEnv
  if (securityMode === 'safe' || sandboxConfig) {
    const built = buildSandboxedExtensionEnv({
      kind: 'skill',
      mode: securityMode,
      scratchDir: cacheLayout?.tmpDir,
      cacheLayout,
      envAllowlist: sandboxConfig?.envAllowlist,
      envOverrides: skillEnvOverrides,
    })
    childEnv = built.env
  } else {
    // Standard / full-access: preserve user toolchain PATH & env for backward compatibility,
    // while still stripping internal engine secrets & tokens so they never leak to skill scripts.
    childEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || isForbiddenSandboxEnvKey(key)) continue
      childEnv[key] = value
    }
    Object.assign(childEnv, skillEnvOverrides, isWindows
      ? {
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          LANG: process.env.LANG ?? 'C.UTF-8',
          LC_ALL: process.env.LC_ALL ?? 'C.UTF-8',
        }
      : {})
  }

  let sandboxHandle: SandboxedProcessHandle | undefined
  let child: ChildProcess
  if (shouldUseOsSandbox && resolvedSandbox?.adapter) {
    sandboxHandle = await resolvedSandbox.adapter.spawn({
      command: launch.command,
      args: launch.args,
      originalCommand: command,
      cwd: skillsRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      spec: {
        fsMode,
        networkMode: networkDecision.effectiveNetworkMode,
        writableRoots: fsMode === 'workspace-write'
          ? [workspaceRoot, ...(ctx.workspacePaths ?? [])].filter((p): p is string => Boolean(p))
          : [],
        readableRoots: [skillsRoot, workspaceRoot, ...(ctx.workspacePaths ?? [])].filter((p): p is string => Boolean(p)),
        denyReadPaths: defaultSensitiveDenyReadPaths(),
        cacheDir: cacheLayout?.rootDir,
        scratchDir: cacheLayout?.tmpDir,
        proxyEndpoint: networkDecision.proxyEndpoint,
        allowFallback: false,
      },
    })
    child = sandboxHandle.child
  } else {
    // A dedicated process group lets cancellation terminate only this
    // invocation, including scripts that launch their own child processes.
    child = spawn(launch.command, launch.args, {
      cwd: skillsRoot,
      detached: !isWindows,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    })
  }

  return new Promise((resolve) => {
    const stdoutStream = child.stdout!
    const stderrStream = child.stderr!
    // Drain both streams continuously. A verbose script must not die from
    // exec's maxBuffer; keep a bounded preview and disclose any truncation.
    const outputLimit = 10 * 1024 * 1024
    const chunks: string[] = []
    let outputBytes = 0
    let outputTruncated = false
    let archive: fs.WriteStream | undefined
    let outputArchivePath: string | undefined
    let outputArchiveError: string | undefined
    try {
      outputArchivePath = projectDataPath(ctx.projectRoot ?? process.cwd(), 'skill-runs', `${randomUUID()}.log`)
      fs.mkdirSync(path.dirname(outputArchivePath), { recursive: true })
      archive = fs.createWriteStream(outputArchivePath, { flags: 'wx' })
      archive.on('drain', () => { stdoutStream.resume(); stderrStream.resume() })
      archive.on('error', error => {
        outputArchiveError = error.message
        stdoutStream.resume(); stderrStream.resume()
      })
    } catch (error) { outputArchiveError = error instanceof Error ? error.message : String(error) }
    const capture = (text: string) => {
      if (archive && !archive.destroyed && !archive.write(text)) { stdoutStream.pause(); stderrStream.pause() }
      chunks.push(text); outputBytes += Buffer.byteLength(text)
      while (outputBytes > outputLimit && chunks.length) {
        outputBytes -= Buffer.byteLength(chunks.shift()!)
        outputTruncated = true
      }
    }
    stdoutStream.setEncoding('utf8'); stderrStream.setEncoding('utf8')
    stdoutStream.on('data', capture); stderrStream.on('data', capture)
    let settled = false
    let reason: 'cancelled' | 'timeout' | undefined
    let cleanupError: string | undefined
    let stopping: Promise<void> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const abort = () => stop('cancelled')
    const finish = async (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      ctx.signal?.removeEventListener('abort', abort)
      await stopping
      sandboxHandle?.dispose()
      if (archive && !archive.destroyed) await new Promise<void>(done => {
        archive!.once('error', () => done())
        archive!.end(() => done())
      })
      const status = cleanupError ? 'interrupted' : reason === 'cancelled' ? 'cancelled' : reason === 'timeout' || error || code !== 0 ? 'failed' : 'succeeded'
      const diagnostic = cleanupError ? `Skill process cleanup failed: ${cleanupError}`
        : reason === 'cancelled' ? 'Skill script cancelled by user'
          : reason === 'timeout' ? `Command timed out after ${timeoutMs}ms`
            : error ? `Error: ${error.message}` : code !== 0 ? `Command exited with ${signal ?? code}` : ''
      resolve({ success: status === 'succeeded', status,
        output: [diagnostic,
          outputTruncated ? outputArchiveError ? 'Output preview truncated; full output archive unavailable.' : `Output preview truncated; full output: ${outputArchivePath}` : '',
          outputArchiveError ? `Output archive error: ${outputArchiveError}` : '',
          chunks.join('').trim()].filter(Boolean).join('\n') || 'Command completed with no output',
        ...(reason === 'cancelled' ? { error: 'Cancelled' } : reason === 'timeout' ? { error: 'TimedOut' } : {}),
        durationMs: Date.now() - startTime,
        metadata: { exitCode: code, signal, timeoutMs, outputTruncated,
          ...(!outputArchiveError ? { outputArchivePath } : { outputArchiveError }),
          ...(cleanupError ? { processCleanupError: cleanupError } : {}) },
      })
    }
    const stop = (value: 'cancelled' | 'timeout') => {
      if (settled || stopping) return
      reason = value
      stopping = (sandboxHandle ? sandboxHandle.terminate() : stopCommandProcessTree(child, startTime)).catch(error => {
        cleanupError = error instanceof Error ? error.message : String(error)
        // Preserve an honest interrupted outcome when tree cleanup could not
        // be established; never report a successful cancellation here.
        child.kill()
      })
    }
    child.once('error', error => { void finish(null, null, error) })
    child.once('close', (code, signal) => { void finish(code, signal) })
    if (timeoutMs !== undefined && timeoutMs > 0) timer = setTimeout(() => stop('timeout'), timeoutMs)
    ctx.signal?.addEventListener('abort', abort, { once: true })
    if (ctx.signal?.aborted) abort()
  })
}
