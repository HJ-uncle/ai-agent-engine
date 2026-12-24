import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import {
  HEARTBEAT_OK_TOKEN,
  isHeartbeatOkOutput,
  normalizeCronConfiguration,
  shouldNotifyCronRun,
} from '../cron-schedule.js'
import { cronCapabilities } from '../cron-service.js'
import { CronStore } from '../../storage/cron/index.js'
import { CronRunStore, bindAutomationRoot, ensureCronRunSchema, projectAutomationRoot } from '../../storage/cron/runs.js'
import type { RootRun } from '../../storage/root-runs/index.js'

const fixtures: Array<{ client: LocalSqliteProcessClient; dir: string }> = []

async function createTestDb(): Promise<LocalSqliteProcessClient> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-hb-'))
  const client = new LocalSqliteProcessClient({ url: `file:${path.join(dir, 'agent.db')}` })
  fixtures.push({ client, dir })
  vi.spyOn(database, 'getDb').mockImplementation(() => client)
  await client.execute(`CREATE TABLE IF NOT EXISTS cron_jobs (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    name TEXT NOT NULL,
    description TEXT,
    cron_expr TEXT,
    message TEXT NOT NULL,
    session_id TEXT,
    agent_id TEXT,
    thinking_mode TEXT,
    timeout_seconds INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER,
    next_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    configuration_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    schedule_revision INTEGER NOT NULL DEFAULT 1
  )`)
  await ensureCronRunSchema(client)
  return client
}

function makeRoot(overrides: Partial<RootRun> = {}): RootRun {
  const now = Date.now()
  return {
    schemaVersion: 1,
    runId: randomUUID(),
    sessionId: 'sess-' + randomUUID().slice(0, 8),
    turnId: 'turn-' + randomUUID().slice(0, 8),
    userMessageId: 'u-' + randomUUID().slice(0, 8),
    assistantMessageId: 'a-' + randomUUID().slice(0, 8),
    seq: 1,
    version: 1,
    status: 'running',
    modelId: 'test-model',
    workspacePaths: [],
    createdAt: now,
    updatedAt: now,
    pending: [],
    ...overrides,
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const { client, dir } of fixtures.splice(0)) {
    client.close()
    await client.whenClosed()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
})

describe('P2-1 Heartbeat conditional silent mode (on_alert)', () => {
  it('recognizes exact HEARTBEAT_OK acknowledgements and never swallows real alerts', () => {
    expect(isHeartbeatOkOutput(HEARTBEAT_OK_TOKEN)).toBe(true)
    expect(isHeartbeatOkOutput('  heartbeat_ok. \n')).toBe(true)
    expect(isHeartbeatOkOutput('`HEARTBEAT_OK`')).toBe(true)
    expect(isHeartbeatOkOutput('**HEARTBEAT_OK**')).toBe(true)
    expect(isHeartbeatOkOutput('```\nHEARTBEAT_OK\n```')).toBe(true)

    expect(isHeartbeatOkOutput('')).toBe(false)
    expect(isHeartbeatOkOutput(undefined)).toBe(false)
    expect(isHeartbeatOkOutput('HEARTBEAT_OK 但发现 2 个失败任务')).toBe(false)
    expect(isHeartbeatOkOutput('磁盘使用率已达 92%，请尽快清理')).toBe(false)
  })

  it('evaluates notification matrix accurately across all_runs / on_alert / silent', () => {
    expect(shouldNotifyCronRun('all_runs', 'succeeded', { heartbeatSilent: true })).toBe(true)
    expect(shouldNotifyCronRun('all_runs', 'skipped')).toBe(false)
    expect(shouldNotifyCronRun('silent', 'failed')).toBe(false)

    expect(shouldNotifyCronRun('on_alert', 'succeeded', { heartbeatSilent: true })).toBe(false)
    expect(shouldNotifyCronRun('on_alert', 'succeeded', { heartbeatSilent: false })).toBe(true)
    expect(shouldNotifyCronRun('on_alert', 'failed', { heartbeatSilent: true })).toBe(true)
    expect(shouldNotifyCronRun('on_alert', 'waiting')).toBe(true)
    expect(shouldNotifyCronRun('on_alert', 'interrupted')).toBe(true)
    expect(shouldNotifyCronRun('on_alert', 'skipped')).toBe(false)
  })

  it('exposes on_alert in cronCapabilities and accepts it in normalizeCronConfiguration', () => {
    expect(cronCapabilities().notificationPolicies).toContain('on_alert')
    const cfg = normalizeCronConfiguration({
      version: 2,
      schedule: { kind: 'interval', everyMinutes: 30, anchorAt: 1_700_000_000_000 },
      target: { kind: 'standalone' },
      notificationPolicy: 'on_alert',
      toolProfile: 'general',
    })
    expect(cfg.notificationPolicy).toBe('on_alert')
  })

  it('persists silent heartbeatOutcome=ok without notification, and notifies on alert or failure', async () => {
    const db = await createTestDb()
    const store = new CronStore()
    const runStore = new CronRunStore(db)
    const now = Date.now()

    const job = await store.create('default', {
      name: '服务巡检',
      message: '检查服务健康状态',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 5, anchorAt: now - 60_000 },
        target: { kind: 'standalone' },
        notificationPolicy: 'on_alert',
        toolProfile: 'general',
      },
    })

    // 1. Silent HEARTBEAT_OK succeeded run -> no notification
    const okRun = await runStore.claimDue(job, job.nextRunAt!, job.nextRunAt! + 300_000, job.nextRunAt! + 1000)
    expect(okRun).not.toBeNull()
    const okRoot = makeRoot({ sessionId: okRun!.sessionId })
    const tx1 = await db.transaction('write')
    await bindAutomationRoot(tx1, okRun!, okRoot, { runId: okRun!.id })
    await projectAutomationRoot(tx1, 'default', { ...okRoot, status: 'succeeded', heartbeatSilent: true, finishedAt: now + 500 })
    await tx1.commit()
    tx1.close()

    const updatedOk = await runStore.get('default', okRun!.id)
    expect(updatedOk?.status).toBe('succeeded')
    expect(updatedOk?.snapshot.heartbeatOutcome).toBe('ok')
    const inboxAfterOk = await runStore.listNotifications('default', {})
    expect(inboxAfterOk.items).toHaveLength(0)

    // 2. Alert run (succeeded with real report, heartbeatSilent omitted/false) -> creates notification
    const reloaded = (await store.getById(job.id, 'default'))!
    const alertRun = await runStore.claimDue(reloaded, reloaded.nextRunAt!, reloaded.nextRunAt! + 300_000, reloaded.nextRunAt! + 1000)
    expect(alertRun).not.toBeNull()
    const alertRoot = makeRoot({ sessionId: alertRun!.sessionId })
    const tx2 = await db.transaction('write')
    await bindAutomationRoot(tx2, alertRun!, alertRoot, { runId: alertRun!.id })
    await projectAutomationRoot(tx2, 'default', { ...alertRoot, status: 'succeeded', finishedAt: now + 1500 })
    await tx2.commit()
    tx2.close()

    const updatedAlert = await runStore.get('default', alertRun!.id)
    expect(updatedAlert?.snapshot.heartbeatOutcome).toBe('alert')
    const inboxAfterAlert = await runStore.listNotifications('default', {})
    expect(inboxAfterAlert.items).toHaveLength(1)
    expect(inboxAfterAlert.items[0].runId).toBe(alertRun!.id)

    // 3. Failed run -> always notifies even in on_alert
    const reloaded2 = (await store.getById(job.id, 'default'))!
    const failRun = await runStore.claimDue(reloaded2, reloaded2.nextRunAt!, reloaded2.nextRunAt! + 300_000, reloaded2.nextRunAt! + 1000)
    expect(failRun).not.toBeNull()
    const failRoot = makeRoot({ sessionId: failRun!.sessionId })
    const tx3 = await db.transaction('write')
    await bindAutomationRoot(tx3, failRun!, failRoot, { runId: failRun!.id })
    await projectAutomationRoot(tx3, 'default', {
      ...failRoot,
      status: 'failed',
      error: { code: 'ERR', message: 'connection refused', retryable: false },
      finishedAt: now + 2500,
    })
    await tx3.commit()
    tx3.close()

    const inboxAfterFail = await runStore.listNotifications('default', {})
    expect(inboxAfterFail.items).toHaveLength(2)
  })
})
