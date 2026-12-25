import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore } from '../../storage/cron/index.js'
import { CronRunStore, ensureCronRunSchema, withCronWrite } from '../../storage/cron/runs.js'
import { RootRunStore } from '../../storage/root-runs/index.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { cronRoutes } from '../../api/http/routes/cron.js'
import { onCronNotificationCreated, onCronRunUpdated } from '../cron-events.js'

let db: LocalSqliteProcessClient
let fixture: string
let jobs: CronStore
let runs: CronRunStore
let roots: RootRunStore

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-events-'))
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
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('Cron runtime status and post-commit events', () => {
  it('emits cron.run.updated and cron.notification.created after commit and reports runtime status', async () => {
    const runEvents: Array<{ runId: string; status: string }> = []
    const notifEvents: Array<{ runId: string; unreadCount: number; status: string }> = []
    const offRun = onCronRunUpdated(e => runEvents.push({ runId: e.runId, status: e.status }))
    const offNotif = onCronNotificationCreated(e => notifEvents.push({
      runId: e.notification.runId,
      unreadCount: e.unreadCount,
      status: e.notification.payload.status,
    }))
    try {
      const now = Math.floor(Date.now() / 60000) * 60000
      const job = await jobs.create('default', {
        name: 'Event test job',
        message: 'Check alerts',
        configuration: {
          version: 2,
          schedule: { kind: 'interval', everyMinutes: 10, anchorAt: now },
          target: { kind: 'standalone' },
          notificationPolicy: 'all_runs',
          toolProfile: 'general',
        },
      })
      const run = await runs.claimManual(job, now)
      expect(run).not.toBeNull()
      expect(runEvents).toContainEqual({ runId: run!.id, status: 'claimed' })

      const app = Fastify()
      await app.register(cronRoutes)
      const statusRes = await app.inject({ method: 'GET', url: '/cron/runtime/status' })
      expect(statusRes.statusCode).toBe(200)
      expect(statusRes.json().data).toMatchObject({
        enabledJobCount: 1,
        activeRunCount: 1,
        waitingRunCount: 0,
        unreadNotificationCount: 0,
      })

      await runs.finishUnadmitted('default', run!.id, 'failed', 'simulated failure')
      expect(runEvents).toContainEqual({ runId: run!.id, status: 'failed' })
      expect(notifEvents).toContainEqual({ runId: run!.id, unreadCount: 1, status: 'failed' })

      const afterRes = await app.inject({ method: 'GET', url: '/cron/runtime/status' })
      expect(afterRes.json().data).toMatchObject({
        enabledJobCount: 1,
        activeRunCount: 0,
        waitingRunCount: 0,
        unreadNotificationCount: 1,
      })
      await app.close()
    } finally {
      offRun()
      offNotif()
    }
  })

  it('does not emit events when a write transaction rolls back', async () => {
    const runEvents: string[] = []
    const offRun = onCronRunUpdated(e => runEvents.push(e.runId))
    try {
      await expect(withCronWrite(db, async () => {
        throw new Error('forced rollback')
      })).rejects.toThrow('forced rollback')
      expect(runEvents).toEqual([])
    } finally {
      offRun()
    }
  })
})
