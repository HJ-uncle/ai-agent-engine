import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { isPathInside, resolveCanonicalPathSync } from './git-worktree.js'
import type { CronWorktreeState } from '../storage/cron/runs.js'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 30_000
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const AUTO_BRANCH_PREFIX = 'aether/auto/'

function worktreeError(message: string, statusCode: number, code: string): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), { statusCode, code })
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim()
  if (!SAFE_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw worktreeError(`Invalid ${label} for worktree path`, 400, 'CRON_WORKTREE_INVALID_ID')
  }
  return trimmed
}

export function managedWorktreesRoot(): string {
  const dataDir = process.env.DATA_DIR?.trim()
  if (dataDir) {
    const base = dataDir.endsWith('.db') ? path.dirname(dataDir) : dataDir
    return path.join(base, 'worktrees')
  }
  return path.join(process.cwd(), 'data', 'worktrees')
}

export function isManagedWorktreePath(targetPath: string): boolean {
  const root = resolveCanonicalPathSync(managedWorktreesRoot())
  const resolved = resolveCanonicalPathSync(path.resolve(targetPath))
  return isPathInside(root, resolved) && resolved !== root
}

async function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
}

/** Verify that `directory` belongs to a valid Git repository and return its canonical top-level path. */
export async function probeGitRepoRoot(directory: string): Promise<string> {
  try {
    const { stdout } = await runGit(directory, ['rev-parse', '--show-toplevel'], 10_000)
    const top = stdout.trim()
    if (!top) throw new Error('empty git top-level')
    return fs.realpathSync(top)
  } catch {
    throw worktreeError(
      '开启 Git Worktree 隔离要求所选项目目录位于有效的 Git 仓库内。',
      400,
      'CRON_WORKTREE_NOT_GIT_REPO',
    )
  }
}

/** Verify a base ref (or HEAD) resolves to an actual commit SHA in `repoRoot`. */
export async function verifyGitBaseRef(repoRoot: string, baseRef = 'HEAD'): Promise<string> {
  const ref = baseRef.trim() || 'HEAD'
  if (ref.startsWith('-') || /[\u0000-\u001f\u007f\s]/.test(ref)) {
    throw worktreeError('Worktree 基线引用（baseRef）包含非法字符。', 400, 'CRON_WORKTREE_INVALID_REF')
  }
  try {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`], 10_000)
    const sha = stdout.trim()
    if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error('not a commit')
    return sha
  } catch {
    throw worktreeError(
      `无法在目标 Git 仓库中解析基线提交或分支「${ref}」（空仓库请先完成首次 commit）。`,
      400,
      'CRON_WORKTREE_INVALID_REF',
    )
  }
}

export interface CreatedRunWorktree {
  repoRoot: string
  worktreePath: string
  baseCommit: string
}

/**
 * Create an isolated detached-HEAD linked worktree under the engine's managed worktrees root.
 * Zero branch refs are created until settlement confirms actual commits or dirty changes.
 */
export async function createRunWorktree(options: {
  tenantId: string
  jobId: string
  runId: string
  repoDir: string
  baseRef?: string
}): Promise<CreatedRunWorktree> {
  const repoRoot = await probeGitRepoRoot(options.repoDir)
  const baseCommit = await verifyGitBaseRef(repoRoot, options.baseRef)
  const safeTenant = assertSafeSegment(options.tenantId, 'tenantId')
  const safeJob = assertSafeSegment(options.jobId, 'jobId').slice(0, 16)
  const safeRun = assertSafeSegment(options.runId, 'runId')
  const parentDir = path.join(managedWorktreesRoot(), safeTenant, safeJob)
  fs.mkdirSync(parentDir, { recursive: true })
  const worktreePath = path.join(parentDir, safeRun)
  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true })
  }
  try {
    await runGit(repoRoot, ['worktree', 'add', '--detach', worktreePath, baseCommit])
  } catch (error) {
    try { fs.rmSync(worktreePath, { recursive: true, force: true }) } catch { /* ignore */ }
    const detail = error instanceof Error ? error.message : String(error)
    throw worktreeError(`创建独立 Git Worktree 失败：${detail}`, 500, 'CRON_WORKTREE_CREATE_FAILED')
  }
  return {
    repoRoot,
    worktreePath: fs.realpathSync(worktreePath),
    baseCommit,
  }
}

function shortSlug(value: string, len: number): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, len)
  return cleaned || 'run'
}

export interface SettledRunWorktree {
  state: CronWorktreeState
  branch?: string
  diffSummary?: string
}

/**
 * Settle a finished automation run's worktree:
 * - Clean (no uncommitted changes and HEAD === baseCommit): remove automatically, leaving zero branches.
 * - Dirty or new commits: materialize a lightweight `aether/auto/<job>-<run>` branch and retain for review.
 */
export async function settleRunWorktree(options: {
  worktreePath: string
  jobId: string
  runId: string
  baseCommit?: string
  existingBranch?: string
}): Promise<SettledRunWorktree> {
  if (!fs.existsSync(options.worktreePath)) {
    return { state: 'cleaned' }
  }
  let dirtyFiles = 0
  let aheadCommits = 0
  try {
    const status = await runGit(options.worktreePath, ['status', '--porcelain'], 10_000)
    const lines = status.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    dirtyFiles = lines.length
    if (options.baseCommit) {
      const count = await runGit(options.worktreePath, ['rev-list', '--count', `${options.baseCommit}..HEAD`], 10_000)
      aheadCommits = Number(count.stdout.trim()) || 0
    }
  } catch {
    // If git inspection fails on a broken worktree, attempt cleanup rather than leaking indefinitely.
    const removed = await removeRunWorktree(options.worktreePath)
    return { state: removed.removed ? 'cleaned' : 'cleanup_failed' }
  }

  if (dirtyFiles === 0 && aheadCommits === 0) {
    const removed = await removeRunWorktree(options.worktreePath)
    return { state: removed.removed ? 'cleaned' : 'cleanup_failed' }
  }

  // Materialize a named branch only when the run produced real commits or uncommitted changes.
  let branch = options.existingBranch
  if (!branch) {
    const baseName = `${AUTO_BRANCH_PREFIX}${shortSlug(options.jobId, 8)}-${shortSlug(options.runId, 8)}`
    let candidate = baseName
    try {
      await runGit(options.worktreePath, ['switch', '-c', candidate], 10_000)
      branch = candidate
    } catch {
      // Retry once with short random suffix if branch name collided.
      candidate = `${baseName}-${randomBytes(2).toString('hex')}`
      try {
        await runGit(options.worktreePath, ['switch', '-c', candidate], 10_000)
        branch = candidate
      } catch {
        // Stay detached if switching branch failed; still retain worktree so user work is never lost.
      }
    }
  }

  const parts: string[] = []
  if (aheadCommits > 0) parts.push(`新增 ${aheadCommits} 个提交`)
  if (dirtyFiles > 0) parts.push(`${dirtyFiles} 个文件有未提交变更`)
  return {
    state: 'retained_dirty',
    ...(branch ? { branch } : {}),
    diffSummary: parts.join('，'),
  }
}

export async function removeRunWorktree(
  worktreePath: string,
  options: { branch?: string; deleteBranch?: boolean } = {},
): Promise<{ removed: boolean; error?: string }> {
  if (!isManagedWorktreePath(worktreePath)) {
    return { removed: false, error: 'Refusing to remove a directory outside the managed worktrees root' }
  }

  let repoRoot: string | null = null
  if (fs.existsSync(worktreePath)) {
    try {
      const { stdout } = await runGit(worktreePath, ['rev-parse', '--git-common-dir'], 10_000)
      const commonDir = stdout.trim()
      if (commonDir) {
        const resolvedCommon = path.resolve(worktreePath, commonDir)
        repoRoot = path.dirname(resolvedCommon)
      }
    } catch { /* fall through to filesystem removal */ }
  }

  try {
    if (repoRoot && fs.existsSync(repoRoot)) {
      try {
        await runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], 15_000)
      } catch {
        // Fall back to direct fs removal + git worktree prune if git refuses due to metadata drift.
        if (fs.existsSync(worktreePath)) {
          fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
        }
      }
      await runGit(repoRoot, ['worktree', 'prune'], 10_000).catch(() => undefined)
      if (options.deleteBranch && options.branch && options.branch.startsWith(AUTO_BRANCH_PREFIX)) {
        await runGit(repoRoot, ['branch', '-D', options.branch], 10_000).catch(() => undefined)
      }
    } else if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    }
    return { removed: !fs.existsSync(worktreePath) }
  } catch (error) {
    return { removed: false, error: error instanceof Error ? error.message : String(error) }
  }
}
