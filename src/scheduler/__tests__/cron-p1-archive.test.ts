import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore } from '../../storage/cron/index.js'
import { CronRunStore, computeAutoArchiveReason, ensureCronRunSchema } from '../../storage/cron/runs.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { cronRoutes } from '../../api/http/routes/cron.js'
import { onCronRunUpdated } from '../cron-events.js'

let db: LocalSqliteProcessClient
let fixture: string
let jobs: CronStore
let runs: CronRunStore

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-p1-archive-'))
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
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('P1-4: auto-archive guardrails, manual archive/unarchive, and human intervention unarchive', () => {
  it('enforces auto-archive guardrails across status, heartbeat, dirty worktree, and reused session', () => {
    const baseRun = {
      id: 'r1',
      tenantId: 'default',
      jobId: 'j1',
      jobRevision: 1,
      scheduleRevision: 1,
      scheduledAt: 60_000,
      status: 'succeeded' as const,
      sessionId: 's1',
      snapshot: {
        name: 'Check',
        message: 'Check',
        configuration: {
          version: 2 as const,
          schedule: { kind: 'interval' as const, everyMinutes: 60, anchorAt: 60_000 },
          target: { kind: 'standalone' as const },
          notificationPolicy: 'on_alert' as const,
          autoArchive: true,
          toolProfile: 'general' as const,
        },
        heartbeatOutcome: 'ok' as const,
      },
    }

    expect(computeAutoArchiveReason(baseRun)).toBe('auto_heartbeat_ok')
    expect(computeAutoArchiveReason({ ...baseRun, snapshot: { ...baseRun.snapshot, heartbeatOutcome: undefined } })).toBe('auto_clean')
    // Never auto-archive failed/waiting runs.
    expect(computeAutoArchiveReason({ ...baseRun, status: 'failed' })).toBeNull()
    expect(computeAutoArchiveReason({ ...baseRun, status: 'waiting' })).toBeNull()
    // Never auto-archive retained dirty worktrees.
    expect(computeAutoArchiveReason({ ...baseRun, worktreeState: 'retained_dirty' })).toBeNull()
    expect(computeAutoArchiveReason({ ...baseRun, worktreeState: 'cleaned' })).toBe('auto_heartbeat_ok')
    // Never auto-archive reused main session target.
    expect(computeAutoArchiveReason({
      ...baseRun,
      snapshot: {
        ...baseRun.snapshot,
        configuration: { ...baseRun.snapshot.configuration, target: { kind: 'session', sessionId: 'main-chat' } },
      },
    })).toBeNull()
  })

  it('supports manual archive/unarchive, includeArchived=false filtering, and unarchiving on human intervention', async () => {
    const job = await jobs.create('default', {
      name: 'Auto archive job',
      message: 'Check status',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 60, anchorAt: 60_000 },
        target: { kind: 'standalone' },
        notificationPolicy: 'all_runs',
        autoArchive: true,
        toolProfile: 'general',
      },
    })
    const run = (await runs.claimManual(job))!
    // Mark run succeeded directly to simulate projection completion.
    await db.execute({ sql: "UPDATE cron_runs SET status='succeeded',finished_at=? WHERE id=?", args: [Date.now(), run.id] })

    const events: Array<{ runId: string; archivedAt?: number | null }> = []
    const off = onCronRunUpdated(e => events.push({ runId: e.runId, archivedAt: e.archivedAt }))
    try {
      const autoArchived = await runs.applyAutoArchiveIfEligible('default', run.id)
      expect(autoArchived?.archivedAt).toBeTypeOf('number')
      expect(autoArchived?.archivedReason).toBe('auto_clean')
      expect(events.some(e => e.runId === run.id && typeof e.archivedAt === 'number')).toBe(true)

      const app = Fastify()
      await app.register(cronRoutes)

      // Filtering archived runs out works via includeArchived=false.
      const filteredRes = await app.inject({ method: 'GET', url: `/cron/${job.id}/runs?includeArchived=false` })
      expect(filteredRes.statusCode).toBe(200)
      expect(filteredRes.json().data.items).toHaveLength(0)

      // Human intervention immediately unarchives auto-archived runs for the session.
      const restoredCount = await runs.unarchiveAutoArchivedBySession('default', run.sessionId)
      expect(restoredCount).toBe(1)
      expect((await runs.get('default', run.id))?.archivedAt).toBeUndefined()
      expect(events.some(e => e.runId === run.id && e.archivedAt === null)).toBe(true)

      // Manual archive via HTTP route works, and human intervention does not undo explicit manual archive.
      const manualRes = await app.inject({ method: 'POST', url: `/cron/runs/${run.id}/archive`, payload: {} })
      expect(manualRes.statusCode).toBe(200)
      expect(manualRes.json().data.archivedReason).toBe('manual')
      expect(await runs.unarchiveAutoArchivedBySession('default', run.sessionId)).toBe(0)

      // Explicit unarchive route restores it.
      const unarchiveRes = await app.inject({ method: 'POST', url: `/cron/runs/${run.id}/unarchive`, payload: {} })
      expect(unarchiveRes.statusCode).toBe(200)
      expect(unarchiveRes.json().data.archivedAt).toBeUndefined()

      await app.close()
    } finally {
      off()
    }
  })
})
