import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore } from '../../storage/cron/index.js'
import { ensureCronRunSchema } from '../../storage/cron/runs.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { cronRoutes } from '../../api/http/routes/cron.js'
import {
  CRON_MEMORY_MAX_BYTES,
  buildCronMemorySystemPrompt,
  createCronMemoryWriteTool,
  cronMemoryFilePath,
  readCronMemory,
  writeCronMemory,
} from '../cron-memory.js'

let db: LocalSqliteProcessClient
let fixture: string
let jobs: CronStore

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-p1-memory-'))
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
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('P1-2: per-job cross-run memory (memory.md)', () => {
  it('writes, reads, enforces the 32KB guardrail, truncates oversized files cleanly, and builds system prompt', async () => {
    const jobId = 'job-memory-1'
    expect(readCronMemory('default', jobId).exists).toBe(false)
    expect(buildCronMemorySystemPrompt('default', jobId)).toContain('status="empty"')

    const tool = createCronMemoryWriteTool('default', jobId)
    const ok = await tool.execute({ content: '# Known Alerts\n- PR #42 already reported' }, {} as any)
    expect(ok.success).toBe(true)

    const loaded = readCronMemory('default', jobId)
    expect(loaded.exists).toBe(true)
    expect(loaded.content).toContain('PR #42')
    expect(loaded.truncated).toBe(false)
    expect(buildCronMemorySystemPrompt('default', jobId)).toContain('PR #42 already reported')

    // Reject writes exceeding 32KB UTF-8 guardrail.
    const huge = '中'.repeat(Math.ceil(CRON_MEMORY_MAX_BYTES / 3) + 10)
    const rejected = await tool.execute({ content: huge }, {} as any)
    expect(rejected.success).toBe(false)
    expect(rejected.output).toContain(String(CRON_MEMORY_MAX_BYTES))

    // If an external edit made the file >32KB, readCronMemory safely truncates without splitting UTF-8 characters.
    fs.writeFileSync(cronMemoryFilePath('default', jobId), huge, 'utf8')
    const truncated = readCronMemory('default', jobId)
    expect(truncated.truncated).toBe(true)
    expect(Buffer.byteLength(truncated.content, 'utf8')).toBeLessThanOrEqual(CRON_MEMORY_MAX_BYTES)
    expect(truncated.content.includes('\uFFFD')).toBe(false)
  })

  it('cleans up memory.md automatically when a job is deleted and serves GET/DELETE /cron/:id/memory', async () => {
    const job = await jobs.create('default', {
      name: 'Digest',
      message: 'Check updates',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 60, anchorAt: 60_000 },
        target: { kind: 'standalone' },
        notificationPolicy: 'on_alert',
        toolProfile: 'general',
      },
    })
    writeCronMemory('default', job.id, '- cursor: 2026-12-25')
    expect(fs.existsSync(cronMemoryFilePath('default', job.id))).toBe(true)

    const app = Fastify()
    await app.register(cronRoutes)
    const getRes = await app.inject({ method: 'GET', url: `/cron/${job.id}/memory` })
    expect(getRes.statusCode).toBe(200)
    expect(getRes.json().data.content).toContain('cursor: 2026-12-25')

    const delMemRes = await app.inject({ method: 'DELETE', url: `/cron/${job.id}/memory` })
    expect(delMemRes.statusCode).toBe(200)
    expect(delMemRes.json().data.cleared).toBe(true)
    expect(fs.existsSync(cronMemoryFilePath('default', job.id))).toBe(false)

    // Recreate memory and verify deleting the job removes memory.md automatically.
    writeCronMemory('default', job.id, '- second run')
    expect(await jobs.delete(job.id, 'default')).toBe(true)
    expect(fs.existsSync(cronMemoryFilePath('default', job.id))).toBe(false)
    await app.close()
  })
})
