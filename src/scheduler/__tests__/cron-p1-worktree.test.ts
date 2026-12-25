import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore } from '../../storage/cron/index.js'
import { CronRunStore, ensureCronRunSchema } from '../../storage/cron/runs.js'
import { CronService } from '../cron-service.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { createRunWorktree, removeRunWorktree, settleRunWorktree } from '../../workspace/worktree-lifecycle.js'

let db: LocalSqliteProcessClient
let fixture: string
let repoDir: string
let plainDir: string
let jobs: CronStore
let runs: CronRunStore
let service: CronService

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Aether Test',
      GIT_AUTHOR_EMAIL: 'test@aether.local',
      GIT_COMMITTER_NAME: 'Aether Test',
      GIT_COMMITTER_EMAIL: 'test@aether.local',
    },
  }).trim()
}

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-p1-worktree-'))
  repoDir = path.join(fixture, 'repo')
  plainDir = path.join(fixture, 'plain')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(plainDir, { recursive: true })
  git(repoDir, ['init'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8')
  git(repoDir, ['add', 'README.md'])
  git(repoDir, ['commit', '-m', 'init'])

  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
  vi.stubEnv('AUTH_ENABLED', 'false')
  configureRequestAuthentication()
  db = new LocalSqliteProcessClient({ url: `file:${path.join(fixture, 'agent.db')}` })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  await db.execute(`CREATE TABLE cron_jobs(id TEXT PRIMARY KEY,tenant_id TEXT,name TEXT,description TEXT,cron_expr TEXT,message TEXT,session_id TEXT,agent_id TEXT,thinking_mode TEXT,timeout_seconds INTEGER,enabled INTEGER,last_run_at INTEGER,next_run_at INTEGER,created_at INTEGER,updated_at INTEGER,configuration_json TEXT,revision INTEGER,schedule_revision INTEGER)`)
  await db.execute('CREATE TABLE sessions(session_id TEXT,tenant_id TEXT,agent_id TEXT,metadata TEXT,PRIMARY KEY(session_id,tenant_id))')
  await db.execute('CREATE TABLE agents(id TEXT PRIMARY KEY,tenant_id TEXT)')
  await ensureCronRunSchema(db)
  jobs = new CronStore()
  runs = new CronRunStore(db)
  service = new CronService(jobs)
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('P1-3: Git Worktree isolation (--detach + branch on dirty/commit + cleanup)', () => {
  it('rejects non-Git directories when isolation=worktree and accepts valid Git repositories', async () => {
    await expect(service.create('default', {
      name: 'Non-git worktree',
      message: 'Run lint',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 60, anchorAt: 60_000 },
        target: { kind: 'workspace', workspacePath: plainDir, isolation: 'worktree' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })).rejects.toMatchObject({ statusCode: 400, code: 'CRON_WORKTREE_NOT_GIT_REPO' })

    const created = await service.create('default', {
      name: 'Git worktree job',
      message: 'Run lint',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 60, anchorAt: 60_000 },
        target: { kind: 'workspace', workspacePath: repoDir, isolation: 'worktree' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    expect(created.configuration.target).toMatchObject({ kind: 'workspace', isolation: 'worktree' })
  })

  it('creates detached worktree with zero branch pollution and auto-cleans when run makes no changes', async () => {
    const branchesBefore = git(repoDir, ['branch', '--list'])
    const wt = await createRunWorktree({ tenantId: 'default', jobId: 'jobclean1', runId: 'runclean1', repoDir })
    expect(fs.existsSync(wt.worktreePath)).toBe(true)
    // Detached HEAD: current branch name is empty and main repo branches are untouched.
    expect(git(wt.worktreePath, ['branch', '--show-current'])).toBe('')
    expect(git(repoDir, ['branch', '--list'])).toBe(branchesBefore)

    const settled = await settleRunWorktree({
      worktreePath: wt.worktreePath,
      jobId: 'jobclean1',
      runId: 'runclean1',
      baseCommit: wt.baseCommit,
    })
    expect(settled.state).toBe('cleaned')
    expect(settled.branch).toBeUndefined()
    expect(fs.existsSync(wt.worktreePath)).toBe(false)
    expect(git(repoDir, ['branch', '--list'])).toBe(branchesBefore)
  })

  it('retains worktree and materializes aether/auto/<job>-<run> branch when uncommitted changes exist, then cleans up with branch deletion', async () => {
    const wt = await createRunWorktree({ tenantId: 'default', jobId: 'jobdirty1', runId: 'rundirty1', repoDir })
    fs.writeFileSync(path.join(wt.worktreePath, 'fix.txt'), 'patched\n', 'utf8')
    // Main repo remains completely clean!
    expect(git(repoDir, ['status', '--porcelain'])).toBe('')

    const settled = await settleRunWorktree({
      worktreePath: wt.worktreePath,
      jobId: 'jobdirty1',
      runId: 'rundirty1',
      baseCommit: wt.baseCommit,
    })
    expect(settled.state).toBe('retained_dirty')
    expect(settled.branch).toMatch(/^aether\/auto\/jobdirty-rundirty/)
    expect(settled.diffSummary).toContain('1 个文件有未提交变更')
    expect(fs.existsSync(wt.worktreePath)).toBe(true)

    const removed = await removeRunWorktree(wt.worktreePath, { branch: settled.branch, deleteBranch: true })
    expect(removed.removed).toBe(true)
    expect(fs.existsSync(wt.worktreePath)).toBe(false)
    expect(git(repoDir, ['branch', '--list', settled.branch!])).toBe('')
  })
})
