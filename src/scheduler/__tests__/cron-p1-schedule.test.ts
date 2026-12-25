import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore, computeCronNextRun } from '../../storage/cron/index.js'
import { CronRunStore, ensureCronRunSchema } from '../../storage/cron/runs.js'
import { CronScheduler } from '../cron-scheduler.js'
import { cronJitterOffsetMs, cronMissedWindowMs } from '../cron-schedule.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'

let db: LocalSqliteProcessClient
let fixture: string
let jobs: CronStore
let runs: CronRunStore

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-p1-schedule-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  vi.stubEnv('AUTH_ENABLED', 'false')
  configureRequestAuthentication()
  db = new LocalSqliteProcessClient({ url: `file:${path.join(fixture, 'agent.db')}` })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  await db.execute(`CREATE TABLE cron_jobs(id TEXT PRIMARY KEY,tenant_id TEXT,name TEXT,description TEXT,cron_expr TEXT,message TEXT,session_id TEXT,agent_id TEXT,thinking_mode TEXT,timeout_seconds INTEGER,enabled INTEGER,last_run_at INTEGER,next_run_at INTEGER,created_at INTEGER,updated_at INTEGER,configuration_json TEXT,revision INTEGER,schedule_revision INTEGER)`)
  await db.execute('CREATE TABLE sessions(session_id TEXT,tenant_id TEXT,agent_id TEXT,metadata TEXT,PRIMARY KEY(session_id,tenant_id))')
  await db.execute('CREATE TABLE agents(id TEXT PRIMARY KEY,tenant_id TEXT)')
  await db.execute('CREATE TABLE root_runs(tenant_id TEXT,run_id TEXT,session_id TEXT,state TEXT,PRIMARY KEY(tenant_id,run_id))')
  await ensureCronRunSchema(db)
  jobs = new CronStore()
  runs = new CronRunStore(db)
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('P1-1: coalesce catch-up, concurrency cap, deterministic jitter, and history pruning', () => {
  it('computes missed windows accurately (24h calendar, bounded interval, unbounded once)', () => {
    expect(cronMissedWindowMs({ kind: 'once', runAt: 60_000, timeZone: 'UTC' })).toBeNull()
    expect(cronMissedWindowMs({ kind: 'calendar', localTime: '09:00', timeZone: 'UTC' })).toBe(24 * 3_600_000)
    expect(cronMissedWindowMs({ kind: 'interval', everyMinutes: 15, anchorAt: 0 })).toBe(3_600_000)
    expect(cronMissedWindowMs({ kind: 'interval', everyMinutes: 180, anchorAt: 0 })).toBe(6 * 3_600_000)
    expect(cronMissedWindowMs({ kind: 'interval', everyMinutes: 1440, anchorAt: 0 })).toBe(24 * 3_600_000)
  })

  it('coalesces a missed calendar occurrence within 24h once, skips beyond 24h, and allows unbounded once catch-up', async () => {
    const now = Math.floor(Date.now() / 60_000) * 60_000
    const threeHoursAgo = now - 3 * 3_600_000
    const twoDaysAgo = now - 48 * 3_600_000

    const daily = await jobs.create('default', {
      name: 'Daily report',
      message: 'Generate report',
      configuration: {
        version: 2,
        schedule: { kind: 'calendar', localTime: '09:00', timeZone: 'UTC' },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        missedRunPolicy: 'coalesce',
        toolProfile: 'general',
      },
    })
    await db.execute({ sql: 'UPDATE cron_jobs SET next_run_at=? WHERE id=?', args: [threeHoursAgo, daily.id] })
    const loadedDaily = (await jobs.getById(daily.id, 'default'))!
    const caughtUp = await runs.claimDue(loadedDaily, threeHoursAgo, now + 86_400_000, now)
    expect(caughtUp?.status).toBe('claimed')
    expect(caughtUp?.snapshot.coalescedFrom).toBe(threeHoursAgo)

    // Beyond 24h -> still skipped as missed_occurrence.
    const stale = await jobs.create('default', {
      name: 'Stale daily',
      message: 'Generate report',
      configuration: {
        version: 2,
        schedule: { kind: 'calendar', localTime: '09:00', timeZone: 'UTC' },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        missedRunPolicy: 'coalesce',
        toolProfile: 'general',
      },
    })
    await db.execute({ sql: 'UPDATE cron_jobs SET next_run_at=? WHERE id=?', args: [twoDaysAgo, stale.id] })
    const loadedStale = (await jobs.getById(stale.id, 'default'))!
    const skippedStale = await runs.claimDue(loadedStale, twoDaysAgo, now + 86_400_000, now)
    expect(skippedStale?.status).toBe('skipped')
    expect(skippedStale?.reason).toBe('missed_occurrence')

    // Once job missed 48h ago with coalesce still catches up once and disables itself.
    const once = await jobs.create('default', {
      name: 'One-off reminder',
      message: 'Send reminder',
      configuration: {
        version: 2,
        schedule: { kind: 'once', runAt: twoDaysAgo, timeZone: 'UTC' },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        missedRunPolicy: 'coalesce',
        toolProfile: 'general',
      },
    })
    await db.execute({ sql: 'UPDATE cron_jobs SET next_run_at=? WHERE id=?', args: [twoDaysAgo, once.id] })
    const loadedOnce = (await jobs.getById(once.id, 'default'))!
    const onceRun = await runs.claimDue(loadedOnce, twoDaysAgo, null, now)
    expect(onceRun?.status).toBe('claimed')
    expect((await jobs.getById(once.id, 'default'))?.enabled).toBe(false)
  })

  it('produces deterministic per-job jitter without drifting nominal occurrences and disables jitter for once/<=2m', () => {
    const salt = 'fixed-test-salt-0123456789abcdef'
    const cal = { kind: 'calendar' as const, localTime: '09:00', timeZone: 'UTC' }
    const a1 = cronJitterOffsetMs('job-a', cal, salt, 45_000)
    const a2 = cronJitterOffsetMs('job-a', cal, salt, 45_000)
    expect(a1).toBe(a2)
    expect(a1).toBeGreaterThanOrEqual(0)
    expect(a1).toBeLessThanOrEqual(45_000)
    expect(cronJitterOffsetMs('job-a', { kind: 'once', runAt: 60_000, timeZone: 'UTC' }, salt, 45_000)).toBe(0)
    expect(cronJitterOffsetMs('job-a', { kind: 'interval', everyMinutes: 2, anchorAt: 0 }, salt, 45_000)).toBe(0)

    const base = Date.UTC(2026, 0, 1, 8, 0, 0)
    const first = computeCronNextRun('job-a', cal, base, { salt, maxJitterMs: 45_000 })
    const second = computeCronNextRun('job-a', cal, first.nominalAt!, { salt, maxJitterMs: 45_000 })
    expect(second.nominalAt! - first.nominalAt!).toBe(24 * 3_600_000)
    expect(second.actualAt! - second.nominalAt!).toBe(first.actualAt! - first.nominalAt!)
  })

  it('enforces maxConcurrency and dispatches deferred due jobs as slots free up', async () => {
    const now = Math.floor(Date.now() / 60_000) * 60_000
    for (let i = 0; i < 4; i++) {
      const job = await jobs.create('default', {
        name: `Job ${i}`,
        message: 'Ping',
        configuration: {
          version: 2,
          schedule: { kind: 'interval', everyMinutes: 60, anchorAt: now },
          target: { kind: 'standalone' },
          notificationPolicy: 'silent',
          toolProfile: 'general',
        },
      })
      await db.execute({ sql: 'UPDATE cron_jobs SET next_run_at=? WHERE id=?', args: [now, job.id] })
    }

    const resolvers: Array<() => void> = []
    let concurrent = 0
    let peak = 0
    const dispatched: string[] = []
    const scheduler = new CronScheduler('http://127.0.0.1:0', {
      store: jobs,
      runs,
      maxConcurrency: 2,
      reconcile: async () => undefined,
      dispatch: async run => {
        dispatched.push(run.jobId)
        concurrent++
        peak = Math.max(peak, concurrent)
        await new Promise<void>(resolve => resolvers.push(() => { concurrent--; resolve() }))
        return null
      },
      stopOwned: async () => null,
    })
    scheduler.start()
    try {
      await scheduler.checkAndRun()
      expect(dispatched).toHaveLength(2)
      expect(peak).toBe(2)

      // Release first two jobs -> deferred jobs should automatically pick up.
      resolvers.splice(0).forEach(fn => fn())
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(dispatched).toHaveLength(4)
      expect(peak).toBe(2)
      resolvers.splice(0).forEach(fn => fn())
    } finally {
      await scheduler.stop()
    }
  })

  it('prunes expired terminal runs and notifications while protecting active runs and dirty worktrees', async () => {
    const now = Date.now()
    const oldTime = now - 40 * 86_400_000
    const recentTime = now - 2 * 86_400_000
    const snap = JSON.stringify({
      name: 'Prune test',
      message: 'msg',
      configuration: { version: 2, schedule: { kind: 'interval', everyMinutes: 60, anchorAt: 0 }, target: { kind: 'standalone' }, notificationPolicy: 'all_runs', toolProfile: 'general' },
    })

    // Old succeeded clean run -> should be pruned.
    await db.execute({ sql: `INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,session_id,snapshot_json,finished_at) VALUES('r-old','default','j1',1,1,?,'scheduled','succeeded','s1',?,?)`, args: [oldTime, snap, oldTime] })
    // Old succeeded dirty worktree run -> must be preserved!
    await db.execute({ sql: `INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,session_id,snapshot_json,finished_at,worktree_state) VALUES('r-dirty','default','j1',1,1,?,'scheduled','succeeded','s2',?,?,'retained_dirty')`, args: [oldTime + 1, snap, oldTime + 1] })
    // Old waiting run -> must be preserved!
    await db.execute({ sql: `INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,session_id,snapshot_json) VALUES('r-wait','default','j1',1,1,?,'scheduled','waiting','s3',?)`, args: [oldTime + 2, snap] })
    // Recent succeeded run -> must be preserved!
    await db.execute({ sql: `INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,session_id,snapshot_json,finished_at) VALUES('r-recent','default','j1',1,1,?,'scheduled','succeeded','s4',?,?)`, args: [recentTime, snap, recentTime] })

    // Notifications: old read (20d) -> prune; recent read (2d) -> keep; old unread (100d) -> prune.
    await db.execute({ sql: `INSERT INTO cron_notifications(id,tenant_id,run_id,event_key,payload_json,created_at,read_at) VALUES('n-old-read','default','r1','terminal','{}',?,?)`, args: [now - 25 * 86_400_000, now - 20 * 86_400_000] })
    await db.execute({ sql: `INSERT INTO cron_notifications(id,tenant_id,run_id,event_key,payload_json,created_at,read_at) VALUES('n-recent-read','default','r2','terminal','{}',?,?)`, args: [recentTime, recentTime] })
    await db.execute({ sql: `INSERT INTO cron_notifications(id,tenant_id,run_id,event_key,payload_json,created_at,read_at) VALUES('n-old-unread','default','r3','terminal','{}',?,NULL)`, args: [now - 100 * 86_400_000] })

    const res = await runs.pruneHistory({ now })
    expect(res.deletedRuns).toBe(1)
    expect(res.deletedNotifications).toBe(2)

    const remainingRuns = (await db.execute('SELECT id FROM cron_runs ORDER BY id')).rows.map(r => String(r.id))
    expect(remainingRuns).toEqual(['r-dirty', 'r-recent', 'r-wait'])
    const remainingNotifs = (await db.execute('SELECT id FROM cron_notifications')).rows.map(r => String(r.id))
    expect(remainingNotifs).toEqual(['n-recent-read'])
  })
})
