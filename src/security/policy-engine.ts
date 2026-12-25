import { isManagedChildTenant } from '../auth/account-scope.js'
import { getDb } from '../storage/sqlite/db.js'
import { auditLogStore } from './audit-log.js'
import { loadProjectPolicyRules, type ProjectPolicyRule } from './project-rules.js'
import type { ProjectConfigMode } from '../core/runtime-profile.js'

export type PolicyAction = 'allow' | 'ask' | 'deny'

// ─── 安全模式 ──────────────────────────────────────────────────────────────
/**
 * 三种安全模式（会话级别）：
 * - safe:        安全模式。白名单 + 策略引擎完整检查，高危命令 deny/ask。
 * - standard:    标准模式（默认）。普通命令直接执行，策略拒绝项仍需确认；硬性边界继续生效。
 * - full-access: 完全访问模式。本会话操作审批自动通过，命令/网络按完全访问策略执行；真实提问、参数校验与硬性边界保留。
 */
export type SecurityMode = 'safe' | 'standard' | 'full-access'

// 会话级安全模式存储（内存 Map；持久化可选）
const sessionSecurityModes = new Map<string, SecurityMode>()

import { canonicalizeCommandPrefix } from './command-canonicalization.js'

// 会话级命令白名单（用户通过 ask 审批后，存入此集合，单次会话有效）
const approvedCommands = new Set<string>()

function sessionKey(tenantId: string, sessionId: string): string {
  // Encode both components unambiguously; delimiter concatenation collides
  // when either component itself contains the delimiter.
  return JSON.stringify([tenantId, sessionId])
}

function commandKey(tenantId: string, sessionId: string, command: string, args: string[]): string {
  return JSON.stringify([tenantId, sessionId, command, args])
}

function commandPrefixKey(tenantId: string, sessionId: string, prefix: string): string {
  return JSON.stringify([tenantId, sessionId, 'canonical-prefix', prefix])
}

export function approveCommand(
  tenantId: string,
  sessionId: string,
  command: string,
  args: string[] = [],
  options?: { policyCategory?: PolicyCategory },
): void {
  // One-shot OS sandbox escalations MUST NEVER be persisted into session-level approvedCommands.
  if (options?.policyCategory === 'sandbox_escalation') return
  approvedCommands.add(commandKey(tenantId, sessionId, command, args))
  const prefix = canonicalizeCommandPrefix(command, args)
  if (prefix) approvedCommands.add(commandPrefixKey(tenantId, sessionId, prefix))
}

export function isCommandApproved(tenantId: string, sessionId: string, command: string, args: string[] = []): boolean {
  if (approvedCommands.has(commandKey(tenantId, sessionId, command, args))) return true
  const prefix = canonicalizeCommandPrefix(command, args)
  return prefix !== null && approvedCommands.has(commandPrefixKey(tenantId, sessionId, prefix))
}

// 合法安全模式集合（校验 DEFAULT_SECURITY_MODE 配置用）
const VALID_SECURITY_MODES: readonly SecurityMode[] = ['safe', 'standard', 'full-access']

/**
 * 解析默认安全模式。
 * 来源：DEFAULT_SECURITY_MODE 环境变量（可由 .aether/aether.json 的
 * defaultSecurityMode 字段在启动时注入）；未设置采用 'standard'。
 * 显式配置但拼写错误时仍回退 'safe'，避免错误配置悄悄放宽策略。
 */
export function getDefaultSecurityMode(): SecurityMode {
  const raw = process.env.DEFAULT_SECURITY_MODE
  if (raw === undefined) return 'standard'
  if (raw && (VALID_SECURITY_MODES as readonly string[]).includes(raw)) {
    return raw as SecurityMode
  }
  return 'safe'
}

export function getSecurityMode(tenantId: string, sessionId: string): SecurityMode {
  // A managed child receives neither a parent's mode nor an operator-wide host access default.
  if (isManagedChildTenant(tenantId)) return 'safe'
  return sessionSecurityModes.get(sessionKey(tenantId, sessionId)) ?? getDefaultSecurityMode()
}

export function getExplicitSecurityMode(tenantId: string, sessionId: string): SecurityMode | undefined {
  if (isManagedChildTenant(tenantId)) return undefined
  return sessionSecurityModes.get(sessionKey(tenantId, sessionId))
}

export function setSecurityMode(tenantId: string, sessionId: string, mode: SecurityMode): void {
  sessionSecurityModes.set(sessionKey(tenantId, sessionId), mode)
}

export function clearSecurityMode(tenantId: string, sessionId: string): void {
  sessionSecurityModes.delete(sessionKey(tenantId, sessionId))
}

export interface PolicyRule {
  id?: number
  name: string
  /** 命令名（basename），大小写不敏感；支持 "*" 通配所有命令 */
  command: string
  /** Project-only command prefix matcher (e.g. `git` or `git.`); database rules ignore it. */
  commandPrefix?: string | null
  /** Project-only exact any-of matcher; useful when one policy applies to several executables. */
  commands?: string[] | null
  /** 可选：匹配"整个参数序列"（以空格 join 后的字符串）的正则 */
  argPattern?: string | null
  /** Human-readable reason shown by policy checks and approval prompts. */
  justification?: string | null
  /** Load-time examples used to validate the rule contract. */
  match?: string[] | null
  notMatch?: string[] | null
  action: PolicyAction
  /** 数字越小越优先命中（默认 100） */
  priority: number
  enabled: boolean
  description?: string | null
  createdAt?: number
  updatedAt?: number
}

export interface PolicyDecisionInput {
  command: string
  args?: string[]
  tenantId?: string
  sessionId?: string
  /** Granted by the persisted pending action for this exact tool call. */
  approved?: boolean
  /** Code execution must not inherit a legacy session-wide approval. */
  ignoreSessionApproval?: boolean
  /** Background interpreter launches require an explicit confirmation even when
   * their arguments contain shell metacharacters; foreground invocations deny. */
  background?: boolean
  /** Workspace root used to load trusted, project-local command rules. */
  workspaceRoot?: string
  /** Explicit mode used only by the policy dry-run endpoint; execution uses the session mode. */
  securityMode?: SecurityMode
  projectConfigMode?: ProjectConfigMode
  dryRun?: boolean
  /** Request one-shot execution outside OS sandbox (requires explicit user confirmation). */
  unsandboxed?: boolean
  /** Model/caller justification explaining why host unsandboxed execution is required. */
  escalationReason?: string
}

import type { CommandSandboxConfig } from '../core/command-jobs/types.js'

/** Legacy 6-command read-only whitelist (used when AETHER_COMMAND_SANDBOX_DEFAULT=legacy). */
export const SAFE_COMMANDS: ReadonlySet<string> = new Set(['ls', 'dir', 'cat', 'echo', 'grep', 'find'])

/** Expanded read-only command whitelist classified as `read-only` OS sandbox. */
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  'ls', 'dir', 'cat', 'head', 'tail', 'wc', 'echo', 'pwd', 'which', 'where',
  'grep', 'rg', 'find', 'fd', 'stat', 'file', 'uname', 'env', 'printenv',
])

const FIND_WRITE_OR_EXEC_FLAGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls',
])

const FD_WRITE_OR_EXEC_FLAGS = new Set(['-x', '--exec', '-X', '--exec-batch'])

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files',
])

const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env',
])

const GIT_GLOBAL_BOOL_OPTS = new Set([
  '-P', '--no-pager', '--paginate', '-p', '--bare',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--no-optional-locks', '--no-replace-objects',
])

const GIT_BRANCH_WRITE_FLAGS = new Set([
  '-d', '-D', '--delete',
  '-m', '-M', '--move',
  '-c', '-C', '--copy',
  '-f', '--force',
  '-u', '--set-upstream-to', '--unset-upstream',
  '--edit-description', '--track', '--no-track', '--create-reflog',
])

const GIT_BRANCH_READ_VALUE_OPTS = new Set([
  '--contains', '--no-contains', '--merged', '--no-merged', '--points-at',
  '--format', '--sort', '--color', '--column', '--abbrev',
])

function normalizeSafeCommandName(command: string): string {
  const leaf = command.trim().split(/[/\\]/).pop() ?? command.trim()
  return leaf.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '')
}

function isReadOnlyGitCommand(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length) {
    const token = args[i]
    if (!token) { i++; continue }
    if (token === '--') return false
    if (!token.startsWith('-')) break
    // `-c key=val` can inject arbitrary git hooks/fsmonitor helpers; treat as non-read-only.
    if (token === '-c' || token.startsWith('-c')) return false
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(token)) { i += 2; continue }
    if (
      token.startsWith('--git-dir=') ||
      token.startsWith('--work-tree=') ||
      token.startsWith('--namespace=') ||
      token.startsWith('--super-prefix=')
    ) {
      i++
      continue
    }
    if (GIT_GLOBAL_BOOL_OPTS.has(token)) { i++; continue }
    // Unknown global option -> conservatively treat as non-read-only.
    return false
  }
  if (i >= args.length) return false
  const sub = args[i].toLowerCase()
  const rest = args.slice(i + 1)

  if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
    for (const arg of rest) {
      if (arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') return false
    }
    return true
  }

  if (sub === 'branch') {
    let hasListFlag = false
    let hasReadQueryFlag = false
    let hasPositional = false
    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j]
      if (!arg) continue
      if (arg === '--') {
        if (j + 1 < rest.length) hasPositional = true
        break
      }
      if (GIT_BRANCH_WRITE_FLAGS.has(arg)) return false
      if (arg.startsWith('--set-upstream-to=') || arg.startsWith('--delete=') || arg.startsWith('--move=') || arg.startsWith('--copy=')) {
        return false
      }
      if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
        // Reject combined short flags containing any write/mutate letter (d, D, m, M, c, C, f, u)
        const letters = arg.slice(1)
        if (/[dDmMcCfu]/.test(letters)) return false
        if (letters.includes('l')) hasListFlag = true
        if (/[arv]/.test(letters)) hasReadQueryFlag = true
        continue
      }
      if (arg === '--list' || arg === '-l') {
        hasListFlag = true
        continue
      }
      if (
        arg === '-a' || arg === '--all' ||
        arg === '-r' || arg === '--remotes' ||
        arg === '-v' || arg === '-vv' || arg === '--verbose' ||
        arg === '--show-current' || arg === '--no-color' || arg === '--no-column' ||
        arg === '-i' || arg === '--ignore-case'
      ) {
        hasReadQueryFlag = true
        continue
      }
      if (GIT_BRANCH_READ_VALUE_OPTS.has(arg)) {
        hasReadQueryFlag = true
        j++
        continue
      }
      if (
        arg.startsWith('--contains=') || arg.startsWith('--no-contains=') ||
        arg.startsWith('--merged=') || arg.startsWith('--no-merged=') ||
        arg.startsWith('--points-at=') || arg.startsWith('--format=') ||
        arg.startsWith('--sort=') || arg.startsWith('--color=') ||
        arg.startsWith('--column=') || arg.startsWith('--abbrev=')
      ) {
        hasReadQueryFlag = true
        continue
      }
      if (arg.startsWith('-')) return false
      hasPositional = true
    }
    // `git branch new-branch` creates a branch! Only allow positional args when `--list`/`-l` is set.
    if (hasPositional && !hasListFlag) return false
    return !hasPositional || hasListFlag || hasReadQueryFlag
  }

  return false
}

/**
 * Pure classifier determining whether a command invocation is strictly read-only
 * and therefore eligible for a `read-only` OS sandbox (vs. `workspace-write`).
 */
export function isReadOnlyCommand(command: string, args: readonly string[] = []): boolean {
  const name = normalizeSafeCommandName(command)
  if (!name) return false
  if (name === 'find') {
    for (const arg of args) {
      const lower = arg.toLowerCase()
      if (FIND_WRITE_OR_EXEC_FLAGS.has(lower)) return false
    }
    return true
  }
  if (name === 'fd') {
    for (const arg of args) {
      if (FD_WRITE_OR_EXEC_FLAGS.has(arg) || arg.startsWith('--exec=') || arg.startsWith('--exec-batch=')) {
        return false
      }
    }
    return true
  }
  if (READ_ONLY_COMMANDS.has(name)) return true
  if (name === 'git') return isReadOnlyGitCommand(args)
  return false
}

export interface ResolveCommandSandboxOptions {
  legacyDefault?: boolean
  strict?: boolean
}

export function resolveCommandSandbox(
  command: string,
  args: readonly string[],
  mode: SecurityMode,
  action: PolicyAction,
  options?: ResolveCommandSandboxOptions,
): CommandSandboxConfig | undefined {
  if (action !== 'allow') return undefined
  if (mode === 'full-access') return undefined

  const legacy = options?.legacyDefault ?? (process.env.AETHER_COMMAND_SANDBOX_DEFAULT === 'legacy')
  if (legacy) {
    if (!SAFE_COMMANDS.has(normalizeSafeCommandName(command))) return undefined
    if (mode === 'safe') return { mode: 'read-only', allowFallback: false }
    if (mode === 'standard') return { mode: 'read-only', allowFallback: true }
    return undefined
  }

  const strict = options?.strict ?? (process.env.AETHER_SANDBOX_STRICT === '1')
  const sandboxMode: 'read-only' | 'workspace-write' = isReadOnlyCommand(command, args)
    ? 'read-only'
    : 'workspace-write'
  if (mode === 'safe') return { mode: sandboxMode, allowFallback: false }
  if (mode === 'standard') return { mode: sandboxMode, allowFallback: !strict }
  return undefined
}

export type PolicyCategory =
  | 'hard_delete'
  | 'injection'
  | 'explicit_deny'
  | 'host_interpreter'
  | 'path_traversal'
  | 'fallback_ask'
  | 'explicit_ask'
  | 'sandbox_escalation'

export interface PolicyDecision {
  action: PolicyAction
  ruleId?: number
  ruleName?: string
  reason: string
  /** 触发了参数注入检测时，给出具体匹配片段 */
  injectionMatches?: string[]
  /** Optional OS sandbox requirement/preference derived from security mode & whitelist policy. */
  sandbox?: CommandSandboxConfig
  rawRuleAction?: PolicyAction
  policyCategory?: PolicyCategory
  guardianEligible: boolean
}

export type PolicyResult = PolicyDecision

export interface PolicyRuleMatch {
  source: 'project' | 'database'
  name: string
  command: string
  commandPrefix?: string | null
  commands?: string[] | null
  argPattern?: string | null
  justification?: string | null
  match?: string[] | null
  notMatch?: string[] | null
  action: PolicyAction
  /** Action after the session security mode transform (raw `action` is kept for auditability). */
  effectiveAction: PolicyAction
  priority: number
  enabled: boolean
  id?: number
  sourceFile?: string
}

export interface PolicyCheckResult {
  command: string
  args: string[]
  securityMode: SecurityMode
  decision: PolicyDecision
  matchedRules: PolicyRuleMatch[]
  hardBoundary?: 'delete-command' | 'inline-delete' | 'shell-injection' | 'safe-interpreter' | 'path-traversal'
}

// ─── 内置规则（落库前作为默认策略，用户可覆盖） ───────────────────────────
/**
 * 规则语义说明（各模式下的最终行为）：
 *
 *  action  │ safe          │ standard              │ full-access
 * ─────────┼───────────────┼───────────────────────┼─────────────
 *  allow   │ 直接放行      │ 直接放行              │ 直接放行
 *  ask     │ 弹出确认对话框 │ 自动升为 allow（放行）│ 直接放行
 *  deny    │ 硬拒绝报错    │ 降级为 ask（用户确认）│ 直接放行
 *
 * 结论：
 *  - standard 模式：能放行就放行，无法确定的统统交用户点击确认，不会出现硬报错。
 *  - safe 模式：白名单严格检查，高危命令 deny。
 *  - full-access 模式：跳过所有策略，全部放行。
 */
type PolicyAuditEntry = Parameters<typeof auditLogStore.append>[0]

async function appendPolicyAudit(input: PolicyDecisionInput, entry: PolicyAuditEntry): Promise<void> {
  if (input.dryRun) return
  await auditLogStore.append(entry)
}

const DEFAULT_RULES: PolicyRule[] = [
  // ── 高危操作：safe 下 deny，standard 下降为 ask 让用户自决 ──
  { name: 'ask-sudo',     command: 'sudo',     action: 'deny', priority: 5,  enabled: true, description: 'sudo 提权（safe:拒绝 / standard:需确认）' },
  { name: 'ask-shutdown', command: 'shutdown', action: 'deny', priority: 5,  enabled: true, description: '关机命令（safe:拒绝 / standard:需确认）' },
  { name: 'ask-reboot',   command: 'reboot',   action: 'deny', priority: 5,  enabled: true, description: '重启命令（safe:拒绝 / standard:需确认）' },
  { name: 'ask-format',   command: 'format',   action: 'deny', priority: 5,  enabled: true, description: '格式化磁盘（safe:拒绝 / standard:需确认）' },
  { name: 'ask-mkfs',     command: 'mkfs',     action: 'deny', priority: 5,  enabled: true, description: '格式化磁盘（safe:拒绝 / standard:需确认）' },

  // ── 危险但可逆：safe 下 ask，standard 下自动放行 ──
  // 注意：rm/del/erase/rmdir/Remove-Item/git clean 在 evaluate() 顶部被硬拒绝
  // （删除必须走 delete_file 工具），不会走到这里的规则匹配；保留规则仅作文档。
  { name: 'ask-rm',       command: 'rm',       action: 'ask',  priority: 10, enabled: true, description: '删除文件（已被硬拦截取代：删除必须走 delete_file 工具）' },
  { name: 'ask-del',      command: 'del',      action: 'ask',  priority: 10, enabled: true, description: '删除文件 Windows（已被硬拦截取代：删除必须走 delete_file 工具）' },
  { name: 'ask-kill',     command: 'kill',     action: 'ask',  priority: 20, enabled: true, description: '终止进程（safe:需确认 / standard:自动放行）' },
  { name: 'ask-taskkill', command: 'taskkill', action: 'ask',  priority: 20, enabled: true, description: '终止进程 Windows（safe:需确认 / standard:自动放行）' },
  { name: 'ask-chmod',    command: 'chmod',    action: 'ask',  priority: 30, enabled: true, description: '修改权限（safe:需确认 / standard:自动放行）' },
  { name: 'ask-chown',    command: 'chown',    action: 'ask',  priority: 30, enabled: true, description: '修改属主（safe:需确认 / standard:自动放行）' },

  // ── 常用命令：所有模式直接放行 ──
  { name: 'allow-ls',    command: 'ls',    action: 'allow', priority: 200, enabled: true },
  { name: 'allow-dir',   command: 'dir',   action: 'allow', priority: 200, enabled: true },
  { name: 'allow-cat',   command: 'cat',   action: 'allow', priority: 200, enabled: true },
  { name: 'allow-echo',  command: 'echo',  action: 'allow', priority: 200, enabled: true },
  { name: 'allow-grep',  command: 'grep',  action: 'allow', priority: 200, enabled: true },
  { name: 'allow-find',  command: 'find',  action: 'allow', priority: 200, enabled: true },
  // Interpreters can access arbitrary files and sockets from a host process;
  // a working directory is not an operating-system sandbox. Require explicit
  // approval in safe mode before they execute.
  { name: 'confirm-node', command: 'node', action: 'ask', priority: 40, enabled: true, description: '解释器需显式确认' },
  { name: 'confirm-npm',  command: 'npm',  action: 'ask', priority: 40, enabled: true, description: '包管理器需显式确认' },
  { name: 'confirm-npx',  command: 'npx',  action: 'ask', priority: 40, enabled: true, description: '包执行器需显式确认' },

  // ── 兜底：safe 下 ask 确认，standard 下自动升为 allow（陌生命令直接跑） ──
  { name: 'default-ask', command: '*', action: 'ask', priority: 999, enabled: true, description: '兜底：safe=询问用户 / standard=自动放行' },
]

// ─── 命令注入 / 路径穿越 静态检测 ─────────────────────────────────────────
/**
 * 静态扫描参数中是否存在命令注入特征。
 * 由于 cmd-tool 已经使用 shell:false，这些字符只是字面量而不会被 shell 解释，
 * 但很多命令（如 sh -c、bash -c、npm run ... -- "cmd"）会再开一层子 shell，
 * 所以我们在最底层也做一次检测，并记录审计日志。
 */
export function detectInjection(args: string[]): string[] {
  const hits: string[] = []
  // 典型 shell metacharacter（只要出现在单个 arg 里就高度可疑）
  const SHELL_METAS = [
    /[\;\&\|]/,           // ; & |
    /`/,                  // backtick
    /\$\(/,               // $(
    /\$\{/,               // ${
    />\s*[^\s]/,          // > redirect
    /<\s*[^\s]/,          // < redirect
    /\|\|/,               // ||
    /\n|\r/,              // newline injection
  ]
  for (const a of args) {
    if (typeof a !== 'string') continue
    for (const re of SHELL_METAS) {
      if (re.test(a)) { hits.push(a); break }
    }
  }
  return hits
}

// ─── 文件删除硬拦截 ─────────────────────────────────────────────────────────
/**
 * 删除文件/目录必须走记录式删除工具（delete_file）：它写入文件改动记录并
 * 进入用户确认队列，可撤回。通过 shell/脚本删除（rm/del/Remove-Item/
 * fs.rmSync/os.remove 等）完全绕过该管线——删除不可撤回，改动面板里还会
 * 留下断链的 ⚠ 记录。因此删除类命令在所有安全模式下（含 full-access 与
 * 已审批命令）一律硬拒绝，并引导到 delete_file。
 */
const DELETE_COMMANDS = new Set([
  'rm', 'unlink', 'rmdir', 'shred',                                    // POSIX
  'del', 'erase', 'rd',                                                // cmd
  'remove-item', 'remove-itemproperty', 'ri',                          // PowerShell
])

/** node/python 等解释器参数里内联执行的删除调用（fs.rmSync / os.remove 等） */
const INLINE_DELETE_PATTERNS = [
  /\bfs\s*\.\s*(?:rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync)\s*\(/,
  /\b(?:rmSync|rmdirSync|unlinkSync)\s*\(/,
  /\bos\s*\.\s*(?:remove|unlink|rmdir|removedirs)\s*\(/,
  /\bshutil\s*\.\s*rmtree\s*\(/,
  /\bRemove-Item(?:Property)?\b/i,
]

function inlineDeleteHits(args: string[]): string[] {
  const hits: string[] = []
  for (const a of args) {
    if (typeof a !== 'string' || a.length < 8) continue
    if (INLINE_DELETE_PATTERNS.some(re => re.test(a))) hits.push(a.slice(0, 120))
  }
  return hits
}

export const DELETE_COMMAND_REDIRECT =
  '删除文件必须通过 delete_file 工具完成（它会记录改动并交给用户确认，可撤回）；不允许通过命令行或脚本删除文件。请改用 delete_file。'

/** 路径穿越：.. 或 绝对路径到敏感目录 */
export function detectPathTraversal(args: string[]): string[] {
  const hits: string[] = []
  const SENSITIVE = [
    /(^|[\\\/])\.\.([\\\/]|$)/,     // ../ 或 /..
    /^\/etc\//i,
    /^\/root\//i,
    /C:\\Windows\\System32/i,
  ]
  for (const a of args) {
    if (typeof a !== 'string') continue
    for (const re of SENSITIVE) {
      if (re.test(a)) { hits.push(a); break }
    }
  }
  return hits
}

// ─── 规则存储 ─────────────────────────────────────────────────────────────

let defaultsSeeded = false

async function seedDefaultsIfEmpty(): Promise<void> {
  if (defaultsSeeded) return
  defaultsSeeded = true
  const db = getDb()
  const cnt = await db.execute('SELECT COUNT(*) AS c FROM security_policies')
  if (Number(cnt.rows[0]?.c ?? 0) > 0) return
  for (const r of DEFAULT_RULES) {
    await db.execute({
      sql: `INSERT INTO security_policies (name, command, arg_pattern, action, priority, enabled, description)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [r.name, r.command.toLowerCase(), r.argPattern ?? null, r.action, r.priority, r.enabled ? 1 : 0, r.description ?? null],
    })
  }
}

export class PolicyEngine {
  async listRules(): Promise<PolicyRule[]> {
    await seedDefaultsIfEmpty()
    const db = getDb()
    const res = await db.execute(
      `SELECT * FROM security_policies ORDER BY priority ASC, id ASC`,
    )
    return res.rows.map(rowToRule)
  }

  async upsertRule(rule: PolicyRule): Promise<PolicyRule> {
    const db = getDb()
    if (rule.id) {
      await db.execute({
        sql: `UPDATE security_policies
              SET name=?, command=?, arg_pattern=?, action=?, priority=?, enabled=?, description=?, updated_at=unixepoch()
              WHERE id=?`,
        args: [
          rule.name, rule.command.toLowerCase(), rule.argPattern ?? null, rule.action,
          rule.priority, rule.enabled ? 1 : 0, rule.description ?? null, rule.id,
        ],
      })
      return { ...rule }
    }
    const res = await db.execute({
      sql: `INSERT INTO security_policies (name, command, arg_pattern, action, priority, enabled, description)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        rule.name, rule.command.toLowerCase(), rule.argPattern ?? null, rule.action,
        rule.priority, rule.enabled ? 1 : 0, rule.description ?? null,
      ],
    })
    return { ...rule, id: Number((res as any).lastInsertRowid ?? 0) }
  }

  async deleteRule(id: number): Promise<void> {
    const db = getDb()
    await db.execute({ sql: 'DELETE FROM security_policies WHERE id = ?', args: [id] })
  }

  async resetDefaults(): Promise<void> {
    const db = getDb()
    await db.execute('DELETE FROM security_policies')
    defaultsSeeded = false
    await seedDefaultsIfEmpty()
  }

  /**
   * 核心：评估一次命令调用，返回 allow/ask/deny。
   *
   * 各模式最终行为：
   *  - safe:        完整策略 + 注入检测 deny；高危命令 deny；未知命令 ask。
   *  - standard:    注入检测降为 ask（让用户自决）；deny 规则降为 ask；ask 规则升为 allow。
   *                 效果：能放行的全放行，不确定的弹确认框，零硬报错。
   *  - full-access: 跳过所有检查，全部放行，仅写审计日志。
   */
  async evaluate(input: PolicyDecisionInput): Promise<PolicyDecision> {
    await seedDefaultsIfEmpty()
    const cmd  = baseName(input.command).toLowerCase()
    const args = input.args ?? []
    const mode = input.securityMode ?? getSecurityMode(input.tenantId ?? 'default', input.sessionId ?? '')

    // -1) 删除类操作硬拦截：所有模式（含 full-access / 已审批命令）一律拒绝。
    //     删除必须走 delete_file 工具进入改动记录与用户确认管线，可撤回。
    //     a) 命令本身即删除命令（剥掉 .exe/.cmd/.bat/.ps1 扩展名后匹配）；
    //     b) git clean 子命令；c) 解释器参数内联删除。
    const cmdBare = cmd.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '')
    const inlineHits = inlineDeleteHits(args)
    const isGitClean = cmdBare === 'git' && args.some(a => /^clean$/i.test(a))
    if (DELETE_COMMANDS.has(cmdBare) || isGitClean || inlineHits.length > 0) {
      const target = isGitClean ? 'git clean' : inlineHits.length > 0 ? `内联删除调用: ${inlineHits.join(' | ')}` : cmd
      const decision: PolicyDecision = {
        action: 'deny',
        reason: DELETE_COMMAND_REDIRECT,
        rawRuleAction: 'deny',
        policyCategory: 'hard_delete',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target,
        decision: 'deny',
        reason: decision.reason,
        details: { securityMode: mode, deleteBlocked: true },
      })
      return decision
    }

    // 0) 如果用户已经审批过该命令，直接放行（注意：unsandboxed 提权请求跳过会话级白名单，须逐次单次审批且先过硬拦截）
    if (!input.unsandboxed && (input.approved || (!input.ignoreSessionApproval && isCommandApproved(input.tenantId ?? 'default', input.sessionId ?? '', input.command, input.args)))) {
      const sandbox = resolveCommandSandbox(cmd, args, mode, 'allow')
      const decision: PolicyDecision = {
        action: 'allow',
        reason: input.approved ? '用户已审批通过当前工具调用' : '用户已在当前会话中审批通过该命令',
        ...(sandbox ? { sandbox } : {}),
        rawRuleAction: 'allow',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target: [cmd, ...args].join(' '),
        decision: 'allow',
        reason: decision.reason,
        details: { securityMode: mode, approvedByAsk: true },
      })
      return decision
    }

    // ── full-access 模式：全部放行，仅记审计 ──
    if (mode === 'full-access') {
      const decision: PolicyDecision = {
        action: 'allow',
        reason: '安全模式: full-access，跳过策略检查',
        rawRuleAction: 'allow',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target: [cmd, ...args].join(' '),
        decision: 'allow',
        reason: decision.reason,
        details: { securityMode: 'full-access' },
      })
      return decision
    }

    // 1) 注入检测
    //    safe 模式：直接 deny（硬拒绝）
    //    standard 模式：降级为 ask，让用户自行判断是否继续（unsandboxed 获批前同样不能绕过）
    const injections = detectInjection(args)
    if (injections.length > 0 && !(input.unsandboxed && input.approved === true && mode === 'standard')) {
      const action: PolicyAction = mode === 'standard' || (input.background === true && isHostInterpreter(cmd)) ? 'ask' : 'deny'
      const decision: PolicyDecision = {
        action,
        reason: `检测到 shell 元字符/命令注入: ${injections.join(' | ')}`,
        injectionMatches: injections,
        rawRuleAction: 'deny',
        policyCategory: 'injection',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target: [cmd, ...args].join(' '),
        decision: action,
        reason: decision.reason,
        details: { injections, securityMode: mode },
      })
      return decision
    }

    // Trusted project rules may tighten the command policy before the generic
    // interpreter guard. A project rule with allow never weakens that guard.
    const projectRules = input.workspaceRoot ? loadProjectPolicyRules({ workspaceRoot: input.workspaceRoot, projectConfigMode: input.projectConfigMode }).rules : []
    const argStr = args.join(' ')
    const matchesRule = (rule: PolicyRule | ProjectPolicyRule): boolean => {
      if (!rule.enabled || !matchesPolicyCommand(rule, cmd)) return false
      if (!rule.argPattern) return true
      try { return new RegExp(rule.argPattern).test(argStr) } catch { return false }
    }
    const decideRule = async (rule: PolicyRule | ProjectPolicyRule, projectRule: boolean): Promise<PolicyDecision> => {
      const finalAction = effectivePolicyAction(rule.action, mode)
      const reasonSuffix = mode === 'standard' && rule.action !== finalAction ? ' (standard: ' + rule.action + '→' + finalAction + ')' : ''
      const ruleName = projectRule ? 'project:' + rule.name : rule.name
      const sandbox = resolveCommandSandbox(cmd, args, mode, finalAction)
      let policyCategory: PolicyCategory | undefined
      let guardianEligible = false
      if (rule.action === 'deny') {
        policyCategory = 'explicit_deny'
        guardianEligible = false
      } else if (finalAction === 'ask') {
        if (mode === 'safe' && isHostInterpreter(cmd)) {
          policyCategory = 'host_interpreter'
          guardianEligible = false
        } else if (mode === 'safe' && detectPathTraversal(args).length > 0) {
          policyCategory = 'path_traversal'
          guardianEligible = false
        } else if (rule.command === '*') {
          policyCategory = 'fallback_ask'
          guardianEligible = true
        } else {
          policyCategory = 'explicit_ask'
          guardianEligible = true
        }
      }
      const decision: PolicyDecision = {
        action: finalAction,
        ...(rule.id !== undefined ? { ruleId: rule.id } : {}),
        ruleName,
        reason: '命中' + (projectRule ? '项目' : '') + '规则' + (rule.id !== undefined ? ' #' + rule.id : '') + ' ' + ruleName + reasonSuffix + (rule.justification ? '：' + rule.justification : ''),
        ...(sandbox ? { sandbox } : {}),
        rawRuleAction: rule.action,
        ...(policyCategory ? { policyCategory } : {}),
        guardianEligible,
      }
      const sourceFile = projectRule && 'sourceFile' in rule ? rule.sourceFile : undefined
      await appendPolicyAudit(input, { tenantId: input.tenantId, sessionId: input.sessionId, category: 'cmd',
        target: [cmd, ...args].join(' '), decision: finalAction, ruleId: rule.id ?? null, reason: decision.reason,
        details: { securityMode: mode, ...(rule.justification ? { justification: rule.justification } : {}), ...(projectRule ? { source: 'project', ...(sourceFile ? { sourceFile } : {}) } : { source: 'database' }) } })
      return decision
    }
    const databaseRules = await this.listRules()
    // A rule's priority orders rules within the same action. It must not allow
    // a lower-priority `allow` to beat a matching `ask`/`deny` from another
    // source. Aggregate every match first, then apply the most restrictive
    // action (`deny` > `ask` > `allow`) just like the dry-run explanation.
    const matchedRules = [
      ...projectRules.filter(matchesRule).map(rule => ({ rule, projectRule: true })),
      ...databaseRules.filter(matchesRule).map(rule => ({ rule, projectRule: false })),
    ].sort(comparePolicyMatches)
    const selected = matchedRules[0]

    // 1.5) 显式请求脱离 OS 沙箱执行（unsandboxed: true）：
    //      已通过顶部硬删除与注入拦截；此处再确保绝不绕过 explicit deny 规则。
    //      未审批时强制 ask（跳过 isCommandApproved 会话白名单，禁止 Guardian 自动放行）；
    //      仅当当前工具调用获用户单次确认（input.approved === true）才返回 sandbox: { mode: 'none' }。
    if (input.unsandboxed === true) {
      if (selected && selected.rule.action === 'deny' && !(mode === 'standard' && input.approved === true)) {
        return decideRule(selected.rule, selected.projectRule)
      }
      const justification = input.escalationReason?.trim() || ''
      if (input.approved === true) {
        const decision: PolicyDecision = {
          action: 'allow',
          reason: justification
            ? `用户已单次授权脱离 OS 沙箱在宿主执行：${justification}`
            : '用户已单次授权脱离 OS 沙箱在宿主执行',
          sandbox: { mode: 'none' },
          rawRuleAction: 'allow',
          policyCategory: 'sandbox_escalation',
          guardianEligible: false,
        }
        await appendPolicyAudit(input, {
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          category: 'cmd',
          target: [cmd, ...args].join(' '),
          decision: 'allow',
          reason: decision.reason,
          details: { securityMode: mode, unsandboxed: true, escalationReason: justification, approvedByAsk: true },
        })
        return decision
      }
      const decision: PolicyDecision = {
        action: 'ask',
        reason: `[脱离 OS 沙箱在宿主执行] ${justification || '未提供具体原因'}`,
        rawRuleAction: 'ask',
        policyCategory: 'sandbox_escalation',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target: [cmd, ...args].join(' '),
        decision: 'ask',
        reason: decision.reason,
        details: { securityMode: mode, unsandboxed: true, escalationReason: justification },
      })
      return decision
    }

    if (selected) {
      // Safe mode cannot make an arbitrary interpreter safe through an allow
      // rule; keep the generic interpreter confirmation below in that case.
      if (!(selected.rule.action === 'allow' && mode === 'safe' && isHostInterpreter(cmd))) {
        return decideRule(selected.rule, selected.projectRule)
      }
    }
    // Safe mode cannot make an arbitrary interpreter safe through a command
    // name allow-list. Keep the command available behind the normal approval
    // flow (handled above) and require confirmation for every new invocation.
    // This runs after injection detection so `node -e '...;...'` is denied,
    // rather than downgraded to a mere confirmation request.
    if (mode === 'safe' && isHostInterpreter(cmd)) {
      const decision: PolicyDecision = {
        action: 'ask',
        reason: '解释器/包执行器可访问工作区外文件和网络，安全模式需要逐次确认',
        rawRuleAction: 'ask',
        policyCategory: 'host_interpreter',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target: [cmd, ...args].join(' '),
        decision: 'ask',
        reason: decision.reason,
        details: { securityMode: mode, hostInterpreter: true },
      })
      return decision
    }

    // 2) 路径穿越检测
    //    safe 模式：ask 确认
    //    standard 模式：直接放行（用户自己承担风险）
    const traversal = detectPathTraversal(args)
    if (traversal.length > 0) {
      const action: PolicyAction = mode === 'standard' ? 'allow' : 'ask'
      const sandbox = resolveCommandSandbox(cmd, args, mode, action)
      const decision: PolicyDecision = {
        action,
        reason: `参数疑似路径穿越: ${traversal.join(' | ')}`,
        ...(sandbox ? { sandbox } : {}),
        rawRuleAction: action,
        policyCategory: 'path_traversal',
        guardianEligible: false,
      }
      await appendPolicyAudit(input, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        category: 'cmd',
        target: [cmd, ...args].join(' '),
        decision: action,
        reason: decision.reason,
        details: { traversal, securityMode: mode },
      })
      return decision
    }

    // 3) 按 priority 升序匹配数据库规则；项目规则已在通用解释器保护前处理。
    for (const rule of databaseRules) {
      if (matchesRule(rule)) return decideRule(rule, false)
    }
    // 4) 无规则兜底（DEFAULT_RULES 已注入 default-ask，正常不会到达）
    //    standard 下直接放行，safe 下 ask
    const fallbackAction: PolicyAction = mode === 'standard' ? 'allow' : 'ask'
    const fallbackSandbox = resolveCommandSandbox(cmd, args, mode, fallbackAction)
    const decision: PolicyDecision = {
      action: fallbackAction,
      reason: `未命中任何策略，${mode === 'standard' ? '自动放行' : '默认询问'}`,
      ...(fallbackSandbox ? { sandbox: fallbackSandbox } : {}),
      rawRuleAction: fallbackAction,
      ...(fallbackAction === 'ask' ? { policyCategory: 'fallback_ask' as const } : {}),
      guardianEligible: fallbackAction === 'ask',
    }
    await appendPolicyAudit(input, {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      category: 'cmd',
      target: [cmd, ...args].join(' '),
      decision: fallbackAction,
      reason: decision.reason,
    })
    return decision
  }

  /**
   * Explain the same policy path used for command execution without writing an
   * audit event. This is intentionally a dry-run, not a second policy engine.
   */
  async check(input: Omit<PolicyDecisionInput, 'dryRun'>): Promise<PolicyCheckResult> {
    const command = baseName(input.command).toLowerCase()
    const args = input.args ?? []
    const mode = input.securityMode ?? getSecurityMode(input.tenantId ?? 'default', input.sessionId ?? '')
    const projectRules = input.workspaceRoot
      ? loadProjectPolicyRules({ workspaceRoot: input.workspaceRoot, projectConfigMode: input.projectConfigMode }).rules
      : []
    const databaseRules = await this.listRules()
    const matches = (rule: PolicyRule | ProjectPolicyRule): boolean => {
      if (!rule.enabled || !matchesPolicyCommand(rule, command)) return false
      if (!rule.argPattern) return true
      try { return new RegExp(rule.argPattern).test(args.join(' ')) } catch { return false }
    }
    const toMatch = (rule: PolicyRule | ProjectPolicyRule, source: 'project' | 'database'): PolicyRuleMatch => ({
      source,
      name: rule.name,
      command: rule.command,
      ...(rule.commandPrefix ? { commandPrefix: rule.commandPrefix } : {}),
      ...(rule.commands?.length ? { commands: rule.commands } : {}),
      argPattern: rule.argPattern ?? null,
      ...(rule.justification ? { justification: rule.justification } : {}),
      ...(rule.match?.length ? { match: rule.match } : {}),
      ...(rule.notMatch?.length ? { notMatch: rule.notMatch } : {}),
      action: rule.action,
      effectiveAction: effectivePolicyAction(rule.action, mode),
      priority: rule.priority,
      enabled: rule.enabled,
      ...(rule.id === undefined ? {} : { id: rule.id }),
      ...(source === 'project' && 'sourceFile' in rule ? { sourceFile: rule.sourceFile } : {}),
    })
    const matchedRules = [
      ...projectRules.filter(matches).map(rule => ({ rule, projectRule: true, match: toMatch(rule, 'project') })),
      ...databaseRules.filter(matches).map(rule => ({ rule, projectRule: false, match: toMatch(rule, 'database') })),
    ].sort(comparePolicyMatches).map(item => item.match)
    const decision = await this.evaluate({ ...input, args, dryRun: true })
    const cmdBare = command.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '')
    const inlineHits = inlineDeleteHits(args)
    const isDelete = DELETE_COMMANDS.has(cmdBare) || cmdBare === 'git' && args.some(value => /^clean$/i.test(value))
    const hardBoundary = isDelete
      ? 'delete-command' as const
      : inlineHits.length > 0 && decision.action === 'deny'
        ? 'inline-delete' as const
        : detectInjection(args).length > 0 && decision.action === 'deny'
          ? 'shell-injection' as const
          : undefined
    return { command, args: [...args], securityMode: mode, decision, matchedRules, ...(hardBoundary ? { hardBoundary } : {}) }
  }
}

type PolicyCandidate = {
  rule: PolicyRule | ProjectPolicyRule
  projectRule: boolean
}

function isBuiltInCatchAllRule(candidate: PolicyCandidate): boolean {
  return !candidate.projectRule && candidate.rule.name === 'default-ask' && candidate.rule.command === '*'
}

/** Keep dry-run explanations in the exact order used by execution. */
function comparePolicyMatches(left: PolicyCandidate, right: PolicyCandidate): number {
  const catchAllDelta = Number(isBuiltInCatchAllRule(left)) - Number(isBuiltInCatchAllRule(right))
  if (catchAllDelta !== 0) return catchAllDelta
  const actionDelta = policyActionRank(right.rule.action) - policyActionRank(left.rule.action)
  return actionDelta
    || left.rule.priority - right.rule.priority
    // Database rules are the stable tie-breaker. A project rule can tighten a
    // decision, but a same-action/same-priority match must not win by load order.
    || Number(left.projectRule) - Number(right.projectRule)
    || left.rule.name.localeCompare(right.rule.name)
    || ('sourceFile' in left.rule ? left.rule.sourceFile.localeCompare('sourceFile' in right.rule ? right.rule.sourceFile : '') : 0)
    || ('sourceIndex' in left.rule ? left.rule.sourceIndex : 0) - ('sourceIndex' in right.rule ? right.rule.sourceIndex : 0)
}

function effectivePolicyAction(action: PolicyAction, mode: SecurityMode): PolicyAction {
  if (mode !== 'standard') return action
  if (action === 'deny') return 'ask'
  if (action === 'ask') return 'allow'
  return 'allow'
}

function matchesPolicyCommand(rule: Pick<PolicyRule, 'command' | 'commandPrefix' | 'commands'>, command: string): boolean {
  if (rule.commands?.length) return rule.commands.some(candidate => candidate === '*' || candidate.toLowerCase() === command)
  if (rule.commandPrefix) {
    const prefix = rule.commandPrefix.toLowerCase()
    return command === prefix || command.startsWith(`${prefix}.`)
  }
  return rule.command === '*' || rule.command === command
}

function policyActionRank(action: PolicyAction): number {
  return action === 'deny' ? 2 : action === 'ask' ? 1 : 0
}

function baseName(cmd: string): string {
  return cmd.split(/[/\\]/).pop() ?? cmd
}

function isHostInterpreter(command: string): boolean {
  return new Set([
    'node', 'node.exe', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'python', 'python.exe',
    'python3', 'python3.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
    'cmd', 'cmd.exe', 'bash', 'bash.exe', 'sh', 'zsh', 'wsl', 'wsl.exe',
    'ruby', 'perl', 'java', 'dotnet', 'deno', 'bun', 'go'
  ]).has(command.toLowerCase())
}

function rowToRule(r: any): PolicyRule {
  return {
    id: Number(r.id),
    name: r.name as string,
    command: r.command as string,
    argPattern: (r.arg_pattern as string) ?? null,
    action: r.action as PolicyAction,
    priority: Number(r.priority),
    enabled: Boolean(r.enabled),
    description: (r.description as string) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

export const policyEngine = new PolicyEngine()
