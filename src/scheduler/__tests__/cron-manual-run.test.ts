import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore } from '../../storage/cron/index.js'
import { CronRunStore, ensureCronRunSchema, validateAutomationAdmission } from '../../storage/cron/runs.js'
import { RootRunStore } from '../../storage/root-runs/index.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { cronRoutes } from '../../api/http/routes/cron.js'
import { CronScheduler, cronScheduler } from '../cron-scheduler.js'
import { cronDispatchBody } from '../cron-dispatch.js'

let db: LocalSqliteProcessClient
let fixture: string
let jobs: CronStore
let runs: CronRunStore
let roots: RootRunStore
let scheduledAt: number

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-manual-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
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
  roots = new RootRunStore()
  await roots.initialize()
  scheduledAt = Math.floor(Date.now() / 60000) * 60000
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  if (path.dirname(fixture) !== path.resolve(os.tmpdir()) || !path.basename(fixture).startsWith('aether-cron-manual-')) {
    throw new Error('Unsafe test cleanup')
  }
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('Cron manual Run Now', () => {
  it('allows manual test run on a paused job without changing enabled or nextRunAt', async () => {
    const paused = await jobs.create('default', {
      name: 'Paused draft',
      message: 'Check status',
      enabled: false,
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 15, anchorAt: scheduledAt },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    const run = await runs.claimManual(paused, scheduledAt)
    expect(run).toMatchObject({ jobId: paused.id, triggerKind: 'manual', status: 'claimed' })
    const dispatch = { ...(await cronDispatchBody(run!)), toolProfile: 'general' }
    await expect(validateAutomationAdmission(db, 'default', run!.sessionId, dispatch, { runId: run!.id })).resolves.toMatchObject({
      id: run!.id,
      triggerKind: 'manual',
    })
    const after = await jobs.getById(paused.id, 'default')
    expect(after?.enabled).toBe(false)
    expect(after?.nextRunAt).toBeUndefined()
    expect(after?.lastRunAt).toBe(scheduledAt)
  })

  it('keeps a once job enabled and preserves its nextRunAt after a manual run, and coexists with same-timestamp scheduled run', async () => {
    const future = scheduledAt + 30 * 60_000
    const once = await jobs.create('default', {
      name: 'Once reminder',
      message: 'Remind me',
      enabled: true,
      configuration: {
        version: 2,
        schedule: { kind: 'once', runAt: future, timeZone: 'UTC' },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    const manual = await runs.claimManual(once, future)
    expect(manual?.triggerKind).toBe('manual')
    await runs.finishUnadmitted('default', manual!.id, 'cancelled', 'test complete')
    const afterManual = await jobs.getById(once.id, 'default')
    expect(afterManual?.enabled).toBe(true)
    expect(afterManual?.nextRunAt).toBe(future)

    // Scheduled run at the exact same timestamp must still succeed because unique index is scoped to trigger_kind='scheduled'.
    const scheduled = await runs.claimDue(afterManual!, future, null, future + 1)
    expect(scheduled).toMatchObject({ triggerKind: 'scheduled', status: 'claimed', scheduledAt: future })
  })

  it('rejects overlapping manual run with 409 and rejects legacy toolProfile=code', async () => {
    const job = await jobs.create('default', {
      name: 'Active job',
      message: 'Run check',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 10, anchorAt: scheduledAt },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    const first = await runs.claimManual(job, scheduledAt)
    expect(first?.status).toBe('claimed')
    await expect(runs.claimManual(job, scheduledAt + 1000)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CRON_RUN_OVERLAP',
    })

    await db.execute({
      sql: 'UPDATE cron_jobs SET configuration_json=? WHERE id=?',
      args: [JSON.stringify({ ...job.configuration, toolProfile: 'code' }), job.id],
    })
    const legacy = (await jobs.getById(job.id, 'default'))!
    await expect(runs.claimManual(legacy, scheduledAt + 2000)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CRON_TOOL_MIGRATION_REQUIRED',
    })
  })

  it('migrates legacy cron_runs table without trigger_kind column losslessly', async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-manual-mig-'))
    const legacyDb = new LocalSqliteProcessClient({ url: `file:${path.join(legacyDir, 'legacy.db')}` })
    try {
      await legacyDb.execute(`CREATE TABLE cron_runs (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL,
        job_revision INTEGER NOT NULL, schedule_revision INTEGER NOT NULL, scheduled_at INTEGER NOT NULL,
        status TEXT NOT NULL, reason TEXT, session_id TEXT NOT NULL, root_run_id TEXT,
        snapshot_json TEXT NOT NULL, started_at INTEGER, finished_at INTEGER, deadline_at INTEGER,
        UNIQUE(tenant_id,job_id,scheduled_at), UNIQUE(tenant_id,root_run_id))`)
      await legacyDb.execute({
        sql: `INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,status,session_id,snapshot_json)
              VALUES('r1','default','j1',1,1,1000,'succeeded','s1','{}')`,
        args: [],
      })
      await ensureCronRunSchema(legacyDb)
      const cols = (await legacyDb.execute('PRAGMA table_info(cron_runs)')).rows
      expect(cols.some(c => c.name === 'trigger_kind')).toBe(true)
      const rows = (await legacyDb.execute('SELECT id, trigger_kind FROM cron_runs')).rows
      expect(rows).toEqual([expect.objectContaining({ id: 'r1', trigger_kind: 'scheduled' })])
    } finally {
      legacyDb.close()
      await legacyDb.whenClosed()
      fs.rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  it('triggers manual run via HTTP POST /cron/:id/run and hands off to scheduler dispatch', async () => {
    const job = await jobs.create('default', {
      name: 'HTTP Run Now',
      message: 'Execute immediately',
      enabled: false,
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 30, anchorAt: scheduledAt },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    const dispatched: string[] = []
    const localScheduler = new CronScheduler('http://127.0.0.1:9999', {
      store: jobs,
      runs,
      dispatch: async run => {
        dispatched.push(run.id)
        return run
      },
    })
    const spy = vi.spyOn(cronScheduler, 'triggerManual').mockImplementation((t, id) => localScheduler.triggerManual(t, id))
    const app = Fastify()
    await app.register(cronRoutes)
    const response = await app.inject({ method: 'POST', url: `/cron/${job.id}/run` })
    expect(response.statusCode).toBe(200)
    const envelope = response.json() as { code: number; data: { id: string; triggerKind: string; jobId: string } }
    expect(envelope.code).toBe(200)
    expect(envelope.data).toMatchObject({ jobId: job.id, triggerKind: 'manual' })
    await Promise.resolve()
    expect(dispatched).toEqual([envelope.data.id])
    spy.mockRestore()
    await app.close()
  })
})
