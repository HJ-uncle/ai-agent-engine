import { randomUUID, createHash } from 'node:crypto'
import type { Client, Transaction } from '@libsql/client'
import { BUILTIN_DEVELOPER_AGENT_ID } from '../../core/builtin-agent-identity.js'
import { getDb } from '../sqlite/db.js'
import { cronJobFromRow, ensureCronJobP1Schema, type CronJob, type CronThinkingMode } from './index.js'
import { CronValidationError, cronMissedWindowMs, shouldNotifyCronRun, type CronConfigurationV2 } from '../../scheduler/cron-schedule.js'
import { emitCronNotificationCreated, emitCronRunUpdated } from '../../scheduler/cron-events.js'
import type { RootRun } from '../root-runs/index.js'
import { throwIfAborted } from '../../core/utils/abort.js'

export type CronRunStatus = 'claimed' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'skipped'
export type CronTriggerKind = 'scheduled' | 'manual'
export type CronWorktreeState = 'active' | 'retained_dirty' | 'cleaned' | 'cleanup_failed'
export type CronReviewState = 'none' | 'pending_review' | 'accepted' | 'archived'
export interface CronRunSnapshot {
  name: string; message: string; configuration: CronConfigurationV2
  agentId?: string; thinkingMode?: CronThinkingMode; timeoutSeconds?: number | null
  effectiveAgentId?: string; effectiveAgentName?: string; effectiveModelId?: string
  heartbeatOutcome?: 'ok' | 'alert'
  coalescedFrom?: number
  worktreeBaseCommit?: string
  worktreeDiffSummary?: string
}
export interface CronAutomationRun {
  id: string; tenantId: string; jobId: string; jobRevision: number; scheduleRevision: number
  scheduledAt: number; triggerKind?: CronTriggerKind; status: CronRunStatus; reason?: string; sessionId: string; rootRunId?: string
  snapshot: CronRunSnapshot; startedAt?: number; finishedAt?: number; deadlineAt?: number; jobDeleted?: boolean
  worktreePath?: string; worktreeBranch?: string; worktreeState?: CronWorktreeState
  archivedAt?: number; archivedReason?: string; reviewState?: CronReviewState
}
export interface CronNotification {
  id: string; tenantId: string; runId: string; eventKey: string
  payload: { jobId: string; jobName: string; status: CronRunStatus; sessionId: string; rootRunId?: string; requestId?: string }
  createdAt: number; readAt?: number
}
export interface CronPage<T> { items: T[]; nextCursor: string | null }
export interface AutomationAdmission { runId: string; effectiveAgentId?: string; effectiveAgentName?: string; dispatchRequest?: Record<string, unknown> }
type Query = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>
const schemas = new WeakMap<Client, Promise<void>>()
const writes = new WeakMap<Client, Promise<unknown>>()
const txPostCommitHooks = new WeakMap<object, Array<() => void>>()
function afterCommit(q: Query, hook: () => void): void {
  const hooks = txPostCommitHooks.get(q as object)
  if (hooks) { hooks.push(hook); return }
  queueMicrotask(() => { try { hook() } catch { /* ignore */ } })
}
function queueRunUpdated(q: Query, run: CronAutomationRun, archivedAt?: number | null): void {
  afterCommit(q, () => emitCronRunUpdated({
    tenantId: run.tenantId,
    runId: run.id,
    jobId: run.jobId,
    jobName: run.snapshot.name,
    status: run.status,
    triggerKind: run.triggerKind ?? 'scheduled',
    sessionId: run.sessionId,
    ...(run.rootRunId ? { rootRunId: run.rootRunId } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : run.archivedAt !== undefined ? { archivedAt: run.archivedAt } : {}),
    updatedAt: Date.now(),
  }))
}
const terminal = (status: CronRunStatus) => !['claimed', 'running', 'waiting'].includes(status)

/** Determine whether a finished run qualifies for automatic archiving without risking user work. */
export function computeAutoArchiveReason(run: CronAutomationRun): string | null {
  if (run.snapshot.configuration.autoArchive !== true) return null
  if (run.snapshot.configuration.target.kind === 'session') return null
  if (run.status !== 'succeeded') return null
  if (run.worktreeState === 'active' || run.worktreeState === 'retained_dirty') return null
  if (run.snapshot.heartbeatOutcome === 'ok') return 'auto_heartbeat_ok'
  return 'auto_clean'
}
function conflict(message: string): never { throw Object.assign(new Error(message), { statusCode: 409 }) }

export function ensureCronRunSchema(db: Client): Promise<void> {
  let pending = schemas.get(db)
  if (!pending) {
    pending = (async () => {
      await db.execute(`CREATE TABLE IF NOT EXISTS cron_runs (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL,
        job_revision INTEGER NOT NULL, schedule_revision INTEGER NOT NULL, scheduled_at INTEGER NOT NULL,
        trigger_kind TEXT NOT NULL DEFAULT 'scheduled',
        status TEXT NOT NULL, reason TEXT, session_id TEXT NOT NULL, root_run_id TEXT,
        snapshot_json TEXT NOT NULL, started_at INTEGER, finished_at INTEGER, deadline_at INTEGER,
        worktree_path TEXT, worktree_branch TEXT, worktree_state TEXT,
        archived_at INTEGER, archived_reason TEXT, review_state TEXT,
        UNIQUE(tenant_id,root_run_id))`)
      const columns = (await db.execute('PRAGMA table_info(cron_runs)')).rows
      if (!columns.some(column => column.name === 'trigger_kind')) {
        const tx = await db.transaction('write')
        try {
          await tx.execute(`CREATE TABLE cron_runs_manual_v1 (
            id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL,
            job_revision INTEGER NOT NULL, schedule_revision INTEGER NOT NULL, scheduled_at INTEGER NOT NULL,
            trigger_kind TEXT NOT NULL DEFAULT 'scheduled',
            status TEXT NOT NULL, reason TEXT, session_id TEXT NOT NULL, root_run_id TEXT,
            snapshot_json TEXT NOT NULL, started_at INTEGER, finished_at INTEGER, deadline_at INTEGER,
            worktree_path TEXT, worktree_branch TEXT, worktree_state TEXT,
            archived_at INTEGER, archived_reason TEXT, review_state TEXT,
            UNIQUE(tenant_id,root_run_id))`)
          await tx.execute(`INSERT INTO cron_runs_manual_v1(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,reason,session_id,root_run_id,snapshot_json,started_at,finished_at,deadline_at)
            SELECT id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,'scheduled',status,reason,session_id,root_run_id,snapshot_json,started_at,finished_at,deadline_at FROM cron_runs`)
          await tx.execute('DROP TABLE cron_runs')
          await tx.execute('ALTER TABLE cron_runs_manual_v1 RENAME TO cron_runs')
          await tx.commit()
        } catch (error) { await tx.rollback().catch(() => undefined); throw error }
        finally { tx.close() }
      }
      const postColumns = new Set((await db.execute('PRAGMA table_info(cron_runs)')).rows.map(c => String(c.name)))
      const extraColumns: Array<[string, string]> = [
        ['worktree_path', 'TEXT'],
        ['worktree_branch', 'TEXT'],
        ['worktree_state', 'TEXT'],
        ['archived_at', 'INTEGER'],
        ['archived_reason', 'TEXT'],
        ['review_state', 'TEXT'],
      ]
      for (const [name, type] of extraColumns) {
        if (!postColumns.has(name)) {
          await db.execute(`ALTER TABLE cron_runs ADD COLUMN ${name} ${type}`)
        }
      }
      await ensureCronJobP1Schema(db)
      await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS cron_runs_scheduled_unique ON cron_runs(tenant_id,job_id,scheduled_at) WHERE trigger_kind='scheduled'")
      await db.execute('CREATE INDEX IF NOT EXISTS cron_runs_job ON cron_runs(tenant_id,job_id,scheduled_at DESC,id DESC)')
      await db.execute('CREATE INDEX IF NOT EXISTS cron_runs_active ON cron_runs(status,tenant_id,job_id)')
      await db.execute(`CREATE TABLE IF NOT EXISTS cron_notifications (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, event_key TEXT NOT NULL,
        payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER,
        UNIQUE(tenant_id,run_id,event_key))`)
      await db.execute('CREATE INDEX IF NOT EXISTS cron_notifications_feed ON cron_notifications(tenant_id,created_at DESC,id DESC)')
    })().catch(error => { schemas.delete(db); throw error })
    schemas.set(db, pending)
  }
  return pending
}

export async function withCronWrite<T>(db: Client, action: (tx: Transaction) => Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  await ensureCronRunSchema(db)
  const previous = writes.get(db) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(async () => {
    throwIfAborted(signal)
    const tx = await db.transaction('write')
    const hooks: Array<() => void> = []
    txPostCommitHooks.set(tx as object, hooks)
    let committed = false
    try {
      throwIfAborted(signal)
      const result = await action(tx)
      throwIfAborted(signal)
      await tx.commit()
      committed = true
      return result
    }
    catch (error) { await tx.rollback().catch(() => undefined); throw error }
    finally {
      txPostCommitHooks.delete(tx as object)
      tx.close()
      if (committed) {
        for (const hook of hooks) { try { hook() } catch { /* ignore */ } }
      }
    }
  })
  writes.set(db, next.catch(() => undefined))
  return next
}

function runFromRow(row: Record<string, unknown>): CronAutomationRun {
  return { id: String(row.id), tenantId: String(row.tenant_id), jobId: String(row.job_id),
    jobRevision: Number(row.job_revision), scheduleRevision: Number(row.schedule_revision), scheduledAt: Number(row.scheduled_at),
    triggerKind: row.trigger_kind === 'manual' ? 'manual' : 'scheduled',
    status: String(row.status) as CronRunStatus, reason: row.reason == null ? undefined : String(row.reason),
    sessionId: String(row.session_id), rootRunId: row.root_run_id == null ? undefined : String(row.root_run_id),
    snapshot: JSON.parse(String(row.snapshot_json)) as CronRunSnapshot,
    startedAt: row.started_at == null ? undefined : Number(row.started_at), finishedAt: row.finished_at == null ? undefined : Number(row.finished_at),
    deadlineAt: row.deadline_at == null ? undefined : Number(row.deadline_at), ...(row.job_deleted === undefined ? {} : { jobDeleted: Boolean(row.job_deleted) }),
    ...(row.worktree_path == null ? {} : { worktreePath: String(row.worktree_path) }),
    ...(row.worktree_branch == null ? {} : { worktreeBranch: String(row.worktree_branch) }),
    ...(row.worktree_state == null ? {} : { worktreeState: String(row.worktree_state) as CronWorktreeState }),
    ...(row.archived_at == null ? {} : { archivedAt: Number(row.archived_at) }),
    ...(row.archived_reason == null ? {} : { archivedReason: String(row.archived_reason) }),
    ...(row.review_state == null ? {} : { reviewState: String(row.review_state) as CronReviewState }) }
}
function notificationFromRow(row: Record<string, unknown>): CronNotification {
  return { id: String(row.id), tenantId: String(row.tenant_id), runId: String(row.run_id), eventKey: String(row.event_key),
    payload: JSON.parse(String(row.payload_json)) as CronNotification['payload'], createdAt: Number(row.created_at),
    readAt: row.read_at == null ? undefined : Number(row.read_at) }
}
async function getRun(q: Query, tenantId: string, id: string): Promise<CronAutomationRun | null> {
  const rows = await q.execute({ sql: 'SELECT r.*,NOT EXISTS(SELECT 1 FROM cron_jobs j WHERE j.id=r.job_id AND j.tenant_id=r.tenant_id) AS job_deleted FROM cron_runs r WHERE r.tenant_id=? AND r.id=?', args: [tenantId,id] })
  return rows.rows[0] ? runFromRow(rows.rows[0]) : null
}

/** A claim is not an authorization token: recheck the live job and the exact dispatch body. */
export async function validateAutomationAdmission(q: Query, tenantId: string, sessionId: string, request: Record<string, unknown>, admission: AutomationAdmission): Promise<CronAutomationRun> {
  const run = await getRun(q,tenantId,admission.runId)
  if (!run || run.status !== 'claimed' || run.rootRunId) conflict('Automation claim is unavailable or already admitted')
  const rows = await q.execute({ sql: 'SELECT * FROM cron_jobs WHERE tenant_id=? AND id=?', args: [tenantId,run.jobId] })
  const job = rows.rows[0] ? cronJobFromRow(rows.rows[0]) : null
  if (run.triggerKind === 'manual') {
    if (!job || job.configuration.toolProfile === 'code' || job.revision !== run.jobRevision) conflict('Automation configuration changed before admission')
  } else {
    if (!job || !job.enabled || job.revision !== run.jobRevision || job.scheduleRevision !== run.scheduleRevision) conflict('Automation configuration changed before admission')
  }
  const snapshot = run.snapshot
  if (request.automationRunId !== run.id || request.cronJobId !== run.jobId || sessionId !== run.sessionId || request.sessionId !== run.sessionId ||
    request.message !== snapshot.message || request.toolProfile !== snapshot.configuration.toolProfile ||
    (request.thinkingMode ?? null) !== (snapshot.thinkingMode ?? null) || (request.cronTimeoutSeconds ?? null) !== (snapshot.timeoutSeconds ?? null)) {
    conflict('Automation request does not match its persisted claim')
  }
  // A reuse target inherits its existing binding; new targets use the saved Agent selection.
  if (snapshot.configuration.target.kind !== 'session' && (request.agentId ?? null) !== (snapshot.agentId ?? null)) conflict('Automation Agent selection changed')
  if (snapshot.configuration.target.kind === 'session') {
    const binding = await q.execute({ sql: 'SELECT agent_id FROM sessions WHERE tenant_id=? AND session_id=?', args: [tenantId,sessionId] })
    const expected = binding.rows[0] ? binding.rows[0].agent_id : snapshot.agentId
    if ((request.agentId ?? null) !== (expected ?? null)) conflict('Automation must use the session Agent binding')
  }
  if(request.agentId !== undefined) {
    if(typeof request.agentId !== 'string' || !request.agentId.trim())conflict('Automation Agent selection is invalid')
    // The built-in Agent is resolved by the engine; only custom Agents have tenant rows.
    if (request.agentId !== BUILTIN_DEVELOPER_AGENT_ID) {
      const agent=await q.execute({sql:'SELECT 1 FROM agents WHERE tenant_id=? AND id=?',args:[tenantId,request.agentId]})
      if(!agent.rows.length)conflict('Automation Agent is no longer available in this tenant')
    }
  }
  for (const key of ['model','modelBaseUrl','modelApiKey','modelProvider','systemPrompt','inlineAgent','inlineAgents','inlineSkills','inlineKnowledgeBases','skills','mcpServers','knowledgeBases','allowedTools','memoryScope','metadata','workspacePaths','utilityModel','subagentModel','inheritContext','maxAskUserCount','ragTopK','capabilities']) {
    if (Object.hasOwn(request,key)) conflict('Automation request cannot override ' + key)
  }
  const dispatchKeys=new Set(['message','sessionId','cronJobId','automationRunId','agentId','thinkingMode','cronTimeoutSeconds','toolProfile'])
  if(Object.keys(request).some(key=>!dispatchKeys.has(key)))conflict('Automation request contains unsupported dispatch fields')
  return run
}

export async function bindAutomationRoot(tx: Transaction, run: CronAutomationRun, root: RootRun, admission: AutomationAdmission): Promise<void> {
  const now = root.createdAt
  const timeout = run.snapshot.timeoutSeconds
  const deadline = timeout && timeout > 0 ? now + timeout * 1000 : null
  if (deadline !== null && !Number.isSafeInteger(deadline)) conflict('Automation deadline exceeds the supported timestamp range')
  run.snapshot = { ...run.snapshot, effectiveAgentId: admission.effectiveAgentId, effectiveAgentName: admission.effectiveAgentName, effectiveModelId: root.modelId }
  await tx.execute({ sql: "UPDATE cron_runs SET root_run_id=?,status='running',started_at=?,deadline_at=?,snapshot_json=? WHERE tenant_id=? AND id=? AND status='claimed' AND root_run_id IS NULL", args: [root.runId,now,deadline,JSON.stringify(run.snapshot),run.tenantId,run.id] })
  queueRunUpdated(tx, { ...run, rootRunId: root.runId, status: 'running', startedAt: now, deadlineAt: deadline ?? undefined })
}

async function notify(q: Query, run: CronAutomationRun, eventKey: string, requestId?: string): Promise<void> {
  if (!shouldNotifyCronRun(run.snapshot.configuration.notificationPolicy, run.status, {
    heartbeatSilent: run.snapshot.heartbeatOutcome === 'ok',
  })) return
  const id = randomUUID()
  const createdAt = Date.now()
  const payload: CronNotification['payload'] = { jobId:run.jobId,jobName:run.snapshot.name,status:run.status,sessionId:run.sessionId,rootRunId:run.rootRunId,requestId }
  const inserted = await q.execute({ sql:'INSERT OR IGNORE INTO cron_notifications(id,tenant_id,run_id,event_key,payload_json,created_at) VALUES(?,?,?,?,?,?)', args:[id,run.tenantId,run.id,eventKey,JSON.stringify(payload),createdAt] })
  if ((inserted.rowsAffected ?? 0) > 0) {
    const countRows = await q.execute({ sql:'SELECT count(*) AS count FROM cron_notifications WHERE tenant_id=? AND read_at IS NULL', args:[run.tenantId] })
    const unreadCount = Number(countRows.rows[0]?.count ?? 0)
    const notification: CronNotification = { id, tenantId: run.tenantId, runId: run.id, eventKey, payload, createdAt }
    afterCommit(q, () => emitCronNotificationCreated({ tenantId: run.tenantId, notification, unreadCount }))
  }
}

/** Root state and the durable inbox are committed together, including resumed waiting turns. */
export async function projectAutomationRoot(q: Query, tenantId: string, root: RootRun): Promise<void> {
  const rows = await q.execute({ sql:'SELECT * FROM cron_runs WHERE tenant_id=? AND root_run_id=?',args:[tenantId,root.runId] })
  if (!rows.rows[0]) return
  const run = runFromRow(rows.rows[0])
  if (run.sessionId !== root.sessionId) return
  if (terminal(run.status)) {if(run.status===root.status)await notify(q,run,'terminal');return}
  run.status = root.status; run.reason = root.stopReason ?? root.error?.message
  run.finishedAt = root.finishedAt
  const heartbeatOutcome = run.snapshot.configuration.notificationPolicy === 'on_alert' && terminal(run.status)
    ? (run.status === 'succeeded' && root.heartbeatSilent === true ? 'ok' as const : 'alert' as const)
    : run.snapshot.heartbeatOutcome
  run.snapshot={...run.snapshot,effectiveModelId:root.actualModelId ?? root.modelId,...(heartbeatOutcome ? { heartbeatOutcome } : {})}
  await q.execute({ sql:'UPDATE cron_runs SET status=?,reason=?,finished_at=?,snapshot_json=? WHERE tenant_id=? AND id=?',args:[run.status,run.reason ?? null,run.finishedAt ?? null,JSON.stringify(run.snapshot),tenantId,run.id] })
  // Non-worktree runs can auto-archive immediately upon projection; worktree runs wait for post-settlement.
  const isWorktree = run.snapshot.configuration.target.kind === 'workspace' && run.snapshot.configuration.target.isolation === 'worktree'
  if (!isWorktree && !run.archivedAt) {
    const autoReason = computeAutoArchiveReason(run)
    if (autoReason) {
      const archivedAt = Date.now()
      run.archivedAt = archivedAt
      run.archivedReason = autoReason
      run.reviewState = 'archived'
      await q.execute({ sql:'UPDATE cron_runs SET archived_at=?,archived_reason=?,review_state=? WHERE tenant_id=? AND id=?', args:[archivedAt, autoReason, 'archived', tenantId, run.id] })
    }
  }
  queueRunUpdated(q, run)
  if (terminal(run.status)) await notify(q,run,'terminal')
  else if (run.status === 'waiting') for (const pending of root.pending.filter(value => value.status === 'pending')) await notify(q,run,'pending:'+pending.requestId,pending.requestId)
}

const scopeOf = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
function limitOf(value=30): number { if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new RangeError('Invalid automation page size'); return value }
function decodeCursor(cursor: string | undefined, scope: string): {time:number;id:string} | undefined {
  if (cursor === undefined) return undefined
  if (!cursor || cursor.length > 1024 || !/^[\w-]+$/.test(cursor)) throw new RangeError('Invalid automation cursor')
  let value: {scope?:string;time?:number;id?:string}
  try { value=JSON.parse(Buffer.from(cursor,'base64url').toString()) } catch { throw new RangeError('Invalid automation cursor') }
  if (!value || value.scope !== scope || !Number.isSafeInteger(value.time) || typeof value.id !== 'string' || !value.id) throw new RangeError('Automation cursor scope mismatch')
  return {time:value.time!,id:value.id}
}
const encodeCursor = (scope:string,time:number,id:string) => Buffer.from(JSON.stringify({scope,time,id})).toString('base64url')

export class CronRunStore {
  constructor(private readonly client?: Client) {}
  private get db(): Client { return this.client ?? getDb() }
  async get(tenantId:string,id:string):Promise<CronAutomationRun|null> { await ensureCronRunSchema(this.db); return getRun(this.db,tenantId,id) }

  async claimDue(
    job:CronJob,
    scheduledAt:number,
    nextRunAt:number|null,
    now=Date.now(),
    options?: { nextRunNominalAt?: number | null; queuedGraceMs?: number },
  ):Promise<CronAutomationRun|null> {
    return withCronWrite(this.db,async tx => {
      const rows=await tx.execute({sql:'SELECT * FROM cron_jobs WHERE tenant_id=? AND id=?',args:[job.tenantId,job.id]})
      const current=rows.rows[0] ? cronJobFromRow(rows.rows[0]) : null
      if (!current || !current.enabled || current.revision !== job.revision || current.scheduleRevision !== job.scheduleRevision || current.nextRunAt !== scheduledAt || scheduledAt > now) return null
      const nextEnabled=current.configuration.schedule.kind==='once' ? 0 : 1
      const nextNominal=options?.nextRunNominalAt !== undefined ? options.nextRunNominalAt : nextRunAt
      const existing=await tx.execute({sql:"SELECT 1 FROM cron_runs WHERE tenant_id=? AND job_id=? AND scheduled_at=? AND trigger_kind='scheduled'",args:[job.tenantId,job.id,scheduledAt]})
      if (existing.rows.length) {
        await tx.execute({sql:'UPDATE cron_jobs SET next_run_at=?,next_run_nominal_at=?,enabled=? WHERE tenant_id=? AND id=?',args:[nextRunAt,nextNominal,nextEnabled,job.tenantId,job.id]})
        return null
      }
      const target=current.configuration.target
      const sessionId=target.kind === 'session' ? target.sessionId : randomUUID()
      const busy=await tx.execute({sql:"SELECT 1 FROM cron_runs WHERE tenant_id=? AND job_id=? AND status IN ('claimed','running','waiting') LIMIT 1",args:[job.tenantId,job.id]})
      const sessionBusy=target.kind !== 'session' ? false : (await tx.execute({sql:"SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND json_extract(state,'$.status') IN ('running','waiting') LIMIT 1",args:[job.tenantId,sessionId]})).rows.length > 0
      const graceMs=Math.max(0, options?.queuedGraceMs ?? 0)
      const isPast=scheduledAt < Math.floor(now/60000)*60000 - graceMs
      let missed=isPast
      let coalescedFrom:number|undefined
      if (isPast && (current.configuration.missedRunPolicy ?? 'skip') === 'coalesce') {
        const windowMs=cronMissedWindowMs(current.configuration.schedule)
        const withinWindow=windowMs === null || (now - scheduledAt) <= windowMs
        if (withinWindow) {
          // 60s cooldown avoids double-firing immediately after a recent manual or scheduled run.
          if (current.lastRunAt != null && now - current.lastRunAt < 60_000) {
            await tx.execute({sql:'UPDATE cron_jobs SET next_run_at=?,next_run_nominal_at=?,enabled=? WHERE tenant_id=? AND id=?',args:[nextRunAt,nextNominal,nextEnabled,job.tenantId,job.id]})
            return null
          }
          missed=false
          coalescedFrom=scheduledAt
        }
      }
      const reason=missed ? 'missed_occurrence' : busy.rows.length || sessionBusy ? 'overlap_skipped' : undefined
      const run:CronAutomationRun={id:randomUUID(),tenantId:job.tenantId,jobId:job.id,jobRevision:current.revision,scheduleRevision:current.scheduleRevision,scheduledAt,triggerKind:'scheduled',status:reason ? 'skipped' : 'claimed',reason,sessionId,
        snapshot:{name:current.name,message:current.message,configuration:current.configuration,agentId:current.agentId,thinkingMode:current.thinkingMode,timeoutSeconds:current.timeoutSeconds,...(coalescedFrom!==undefined?{coalescedFrom}:{})},finishedAt:reason ? now : undefined}
      await tx.execute({sql:'INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,reason,session_id,snapshot_json,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',args:[run.id,run.tenantId,run.jobId,run.jobRevision,run.scheduleRevision,scheduledAt,'scheduled',run.status,reason ?? null,sessionId,JSON.stringify(run.snapshot),run.finishedAt ?? null]})
      await tx.execute({sql:'UPDATE cron_jobs SET last_run_at=?,next_run_at=?,next_run_nominal_at=?,enabled=? WHERE tenant_id=? AND id=?',args:[coalescedFrom!==undefined?now:scheduledAt,nextRunAt,nextNominal,nextEnabled,job.tenantId,job.id]})
      queueRunUpdated(tx, run)
      return run
    })
  }

  async claimManual(job:CronJob,now=Date.now()):Promise<CronAutomationRun|null> {
    return withCronWrite(this.db,async tx => {
      const rows=await tx.execute({sql:'SELECT * FROM cron_jobs WHERE tenant_id=? AND id=?',args:[job.tenantId,job.id]})
      const current=rows.rows[0] ? cronJobFromRow(rows.rows[0]) : null
      if (!current) return null
      if (current.configuration.toolProfile === 'code') {
        throw new CronValidationError('请在自动化编辑器确认旧版工具范围变更后再试跑。', 409, 'CRON_TOOL_MIGRATION_REQUIRED')
      }
      const target=current.configuration.target
      const sessionId=target.kind === 'session' ? target.sessionId : randomUUID()
      const busy=await tx.execute({sql:"SELECT 1 FROM cron_runs WHERE tenant_id=? AND job_id=? AND status IN ('claimed','running','waiting') LIMIT 1",args:[job.tenantId,job.id]})
      const sessionBusy=target.kind !== 'session' ? false : (await tx.execute({sql:"SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND json_extract(state,'$.status') IN ('running','waiting') LIMIT 1",args:[job.tenantId,sessionId]})).rows.length > 0
      if (busy.rows.length || sessionBusy) {
        throw new CronValidationError('该计划当前已有正在运行或等待回复的实例，请等待完成后再试跑。', 409, 'CRON_RUN_OVERLAP')
      }
      const run:CronAutomationRun={id:randomUUID(),tenantId:job.tenantId,jobId:job.id,jobRevision:current.revision,scheduleRevision:current.scheduleRevision,scheduledAt:now,triggerKind:'manual',status:'claimed',sessionId,
        snapshot:{name:current.name,message:current.message,configuration:current.configuration,agentId:current.agentId,thinkingMode:current.thinkingMode,timeoutSeconds:current.timeoutSeconds}}
      await tx.execute({sql:'INSERT INTO cron_runs(id,tenant_id,job_id,job_revision,schedule_revision,scheduled_at,trigger_kind,status,reason,session_id,snapshot_json,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',args:[run.id,run.tenantId,run.jobId,run.jobRevision,run.scheduleRevision,now,'manual',run.status,null,sessionId,JSON.stringify(run.snapshot),null]})
      await tx.execute({sql:'UPDATE cron_jobs SET last_run_at=? WHERE tenant_id=? AND id=?',args:[now,job.tenantId,job.id]})
      queueRunUpdated(tx, run)
      return run
    })
  }

  async active():Promise<CronAutomationRun[]> {
    await ensureCronRunSchema(this.db)
    const rows=await this.db.execute("SELECT * FROM cron_runs WHERE status IN ('claimed','running','waiting')")
    return rows.rows.map(runFromRow)
  }
  async project(tenantId:string,root:RootRun):Promise<CronAutomationRun|null> {
    await withCronWrite(this.db,tx=>projectAutomationRoot(tx,tenantId,root))
    const rows=await this.db.execute({sql:'SELECT id FROM cron_runs WHERE tenant_id=? AND root_run_id=?',args:[tenantId,root.runId]})
    return rows.rows[0] ? this.get(tenantId,String(rows.rows[0].id)) : null
  }
  async finishUnadmitted(tenantId:string,id:string,status:'failed'|'interrupted'|'cancelled',reason:string):Promise<CronAutomationRun|null> {
    return withCronWrite(this.db,async tx=>{
      const run=await getRun(tx,tenantId,id)
      if (!run || run.status !== 'claimed' || run.rootRunId) return run
      run.status=status;run.reason=reason;run.finishedAt=Date.now()
      await tx.execute({sql:'UPDATE cron_runs SET status=?,reason=?,finished_at=? WHERE tenant_id=? AND id=? AND root_run_id IS NULL',args:[status,reason,run.finishedAt,tenantId,id]})
      queueRunUpdated(tx, run)
      await notify(tx,run,'terminal');return run
    })
  }
  async interruptMissingRoot(tenantId:string,id:string):Promise<CronAutomationRun|null> {
    return withCronWrite(this.db,async tx=>{
      const run=await getRun(tx,tenantId,id)
      if (!run || terminal(run.status)) return run
      const root=run.rootRunId ? await tx.execute({sql:'SELECT 1 FROM root_runs WHERE tenant_id=? AND run_id=?',args:[tenantId,run.rootRunId]}) : null
      if (root?.rows.length) return run
      run.status='interrupted';run.reason='Execution identity is no longer available';run.finishedAt=Date.now()
      await tx.execute({sql:"UPDATE cron_runs SET status='interrupted',reason=?,finished_at=? WHERE tenant_id=? AND id=?",args:[run.reason,run.finishedAt,tenantId,id]})
      queueRunUpdated(tx, run)
      await notify(tx,run,'terminal');return run
    })
  }
  async listByJob(tenantId:string,jobId:string,options:{cursor?:string;limit?:number;includeArchived?:boolean}={}):Promise<CronPage<CronAutomationRun>> {
    await ensureCronRunSchema(this.db)
    const includeArchived=options.includeArchived !== false
    const limit=limitOf(options.limit);const scope=scopeOf('runs',tenantId,jobId,includeArchived);const after=decodeCursor(options.cursor,scope)
    const rows=await this.db.execute({sql:`SELECT r.*,NOT EXISTS(SELECT 1 FROM cron_jobs j WHERE j.id=r.job_id AND j.tenant_id=r.tenant_id) AS job_deleted FROM cron_runs r WHERE tenant_id=? AND job_id=? ${includeArchived ? '' : 'AND archived_at IS NULL'} ${after ? 'AND (scheduled_at<? OR (scheduled_at=? AND id<?))' : ''} ORDER BY scheduled_at DESC,id DESC LIMIT ?`,args:[tenantId,jobId,...(after ? [after.time,after.time,after.id] : []),limit+1]})
    const items=rows.rows.slice(0,limit).map(runFromRow);const last=items.at(-1)
    return {items,nextCursor:rows.rows.length>limit && last ? encodeCursor(scope,last.scheduledAt,last.id) : null}
  }
  async listNotifications(tenantId:string,options:{cursor?:string;limit?:number;unreadOnly?:boolean}={}):Promise<CronPage<CronNotification>&{unreadCount:number}> {
    await ensureCronRunSchema(this.db)
    const limit=limitOf(options.limit);const scope=scopeOf('notifications',tenantId,!!options.unreadOnly);const after=decodeCursor(options.cursor,scope)
    const rows=await this.db.execute({sql:`SELECT * FROM cron_notifications WHERE tenant_id=? ${options.unreadOnly ? 'AND read_at IS NULL' : ''} ${after ? 'AND (created_at<? OR (created_at=? AND id<?))' : ''} ORDER BY created_at DESC,id DESC LIMIT ?`,args:[tenantId,...(after ? [after.time,after.time,after.id] : []),limit+1]})
    const items=rows.rows.slice(0,limit).map(notificationFromRow);const last=items.at(-1)
    const count=await this.db.execute({sql:'SELECT count(*) AS count FROM cron_notifications WHERE tenant_id=? AND read_at IS NULL',args:[tenantId]})
    return {items,nextCursor:rows.rows.length>limit && last ? encodeCursor(scope,last.createdAt,last.id) : null,unreadCount:Number(count.rows[0].count)}
  }
  async readNotification(tenantId:string,id:string):Promise<CronNotification|null> {
    return withCronWrite(this.db,async tx=>{
      await tx.execute({sql:'UPDATE cron_notifications SET read_at=COALESCE(read_at,?) WHERE tenant_id=? AND id=?',args:[Date.now(),tenantId,id]})
      const rows=await tx.execute({sql:'SELECT * FROM cron_notifications WHERE tenant_id=? AND id=?',args:[tenantId,id]})
      return rows.rows[0] ? notificationFromRow(rows.rows[0]) : null
    })
  }
  async getRuntimeStatus(tenantId:string):Promise<{enabledJobCount:number;activeRunCount:number;waitingRunCount:number;unreadNotificationCount:number}> {
    await ensureCronRunSchema(this.db)
    const [jobRows, runRows, unreadRows] = await Promise.all([
      this.db.execute({sql:'SELECT * FROM cron_jobs WHERE tenant_id=? AND enabled=1',args:[tenantId]}),
      this.db.execute({sql:"SELECT status, count(*) AS count FROM cron_runs WHERE tenant_id=? AND status IN ('claimed','running','waiting') GROUP BY status",args:[tenantId]}),
      this.db.execute({sql:'SELECT count(*) AS count FROM cron_notifications WHERE tenant_id=? AND read_at IS NULL',args:[tenantId]}),
    ])
    const enabledJobCount = jobRows.rows.map(cronJobFromRow).filter(job => job.enabled).length
    let activeRunCount = 0
    let waitingRunCount = 0
    for (const row of runRows.rows) {
      const s = String(row.status)
      const count = Number(row.count ?? 0)
      if (s === 'waiting') waitingRunCount += count
      else activeRunCount += count
    }
    return {
      enabledJobCount,
      activeRunCount,
      waitingRunCount,
      unreadNotificationCount: Number(unreadRows.rows[0]?.count ?? 0),
    }
  }
  async pruneHistory(options: {
    runRetentionDays?: number
    maxRunsPerJob?: number
    readNotificationDays?: number
    unreadNotificationDays?: number
    maxNotificationsPerTenant?: number
    batchSize?: number
    now?: number
  } = {}): Promise<{ deletedRuns: number; deletedNotifications: number }> {
    const now = options.now ?? Date.now()
    const runRetentionDays = options.runRetentionDays ?? (Number(process.env.AETHER_CRON_RUN_RETENTION_DAYS) || 30)
    const maxRunsPerJob = options.maxRunsPerJob ?? (Number(process.env.AETHER_CRON_MAX_RUNS_PER_JOB) || 500)
    const readNotifDays = options.readNotificationDays ?? 14
    const unreadNotifDays = options.unreadNotificationDays ?? 90
    const maxNotifsPerTenant = options.maxNotificationsPerTenant ?? 1000
    const batchSize = Math.max(10, Math.min(1000, options.batchSize ?? 200))
    const runCutoff = now - runRetentionDays * 86_400_000
    const readCutoff = now - readNotifDays * 86_400_000
    const unreadCutoff = now - unreadNotifDays * 86_400_000

    let deletedRuns = 0
    let deletedNotifications = 0

    // 1. Delete expired terminal runs that do not retain a dirty worktree (batched).
    while (true) {
      const removed = await withCronWrite(this.db, async tx => {
        const res = await tx.execute({
          sql: `DELETE FROM cron_runs WHERE id IN (
            SELECT id FROM cron_runs
            WHERE status NOT IN ('claimed','running','waiting')
              AND (worktree_state IS NULL OR worktree_state != 'retained_dirty')
              AND COALESCE(finished_at, scheduled_at) < ?
            LIMIT ?
          )`,
          args: [runCutoff, batchSize],
        })
        return Number(res.rowsAffected ?? 0)
      })
      deletedRuns += removed
      if (removed < batchSize) break
    }

    // 2. Cap terminal non-dirty runs per job.
    const jobGroups = await this.db.execute(
      `SELECT tenant_id, job_id FROM cron_runs
       WHERE status NOT IN ('claimed','running','waiting')
         AND (worktree_state IS NULL OR worktree_state != 'retained_dirty')
       GROUP BY tenant_id, job_id HAVING count(*) > ?`,
      [maxRunsPerJob],
    )
    for (const row of jobGroups.rows) {
      const tenantId = String(row.tenant_id)
      const jobId = String(row.job_id)
      while (true) {
        const removed = await withCronWrite(this.db, async tx => {
          const res = await tx.execute({
            sql: `DELETE FROM cron_runs WHERE id IN (
              SELECT id FROM cron_runs
              WHERE tenant_id=? AND job_id=?
                AND status NOT IN ('claimed','running','waiting')
                AND (worktree_state IS NULL OR worktree_state != 'retained_dirty')
              ORDER BY scheduled_at DESC, id DESC
              LIMIT ? OFFSET ?
            )`,
            args: [tenantId, jobId, batchSize, maxRunsPerJob],
          })
          return Number(res.rowsAffected ?? 0)
        })
        deletedRuns += removed
        if (removed < batchSize) break
      }
    }

    // 3. Delete expired read & unread notifications (batched).
    while (true) {
      const removed = await withCronWrite(this.db, async tx => {
        const res = await tx.execute({
          sql: `DELETE FROM cron_notifications WHERE id IN (
            SELECT id FROM cron_notifications
            WHERE (read_at IS NOT NULL AND read_at < ?)
               OR (read_at IS NULL AND created_at < ?)
            LIMIT ?
          )`,
          args: [readCutoff, unreadCutoff, batchSize],
        })
        return Number(res.rowsAffected ?? 0)
      })
      deletedNotifications += removed
      if (removed < batchSize) break
    }

    // 4. Cap notifications per tenant.
    const notifTenants = await this.db.execute(
      `SELECT tenant_id FROM cron_notifications GROUP BY tenant_id HAVING count(*) > ?`,
      [maxNotifsPerTenant],
    )
    for (const row of notifTenants.rows) {
      const tenantId = String(row.tenant_id)
      while (true) {
        const removed = await withCronWrite(this.db, async tx => {
          const res = await tx.execute({
            sql: `DELETE FROM cron_notifications WHERE id IN (
              SELECT id FROM cron_notifications WHERE tenant_id=?
              ORDER BY created_at DESC, id DESC
              LIMIT ? OFFSET ?
            )`,
            args: [tenantId, batchSize, maxNotifsPerTenant],
          })
          return Number(res.rowsAffected ?? 0)
        })
        deletedNotifications += removed
        if (removed < batchSize) break
      }
    }

    return { deletedRuns, deletedNotifications }
  }
  async updateWorktree(
    tenantId: string,
    id: string,
    patch: {
      worktreePath?: string
      worktreeBranch?: string
      worktreeState?: CronWorktreeState
      worktreeBaseCommit?: string
      worktreeDiffSummary?: string
    },
  ): Promise<CronAutomationRun | null> {
    return withCronWrite(this.db, async tx => {
      const run = await getRun(tx, tenantId, id)
      if (!run) return null
      const nextPath = patch.worktreePath !== undefined ? patch.worktreePath : run.worktreePath
      const nextBranch = patch.worktreeBranch !== undefined ? patch.worktreeBranch : run.worktreeBranch
      const nextState = patch.worktreeState !== undefined ? patch.worktreeState : run.worktreeState
      const nextSnapshot: CronRunSnapshot = {
        ...run.snapshot,
        ...(patch.worktreeBaseCommit !== undefined ? { worktreeBaseCommit: patch.worktreeBaseCommit } : {}),
        ...(patch.worktreeDiffSummary !== undefined ? { worktreeDiffSummary: patch.worktreeDiffSummary } : {}),
      }
      await tx.execute({
        sql: 'UPDATE cron_runs SET worktree_path=?,worktree_branch=?,worktree_state=?,snapshot_json=? WHERE tenant_id=? AND id=?',
        args: [nextPath ?? null, nextBranch ?? null, nextState ?? null, JSON.stringify(nextSnapshot), tenantId, id],
      })
      const updated: CronAutomationRun = {
        ...run,
        snapshot: nextSnapshot,
        ...(nextPath ? { worktreePath: nextPath } : {}),
        ...(nextBranch ? { worktreeBranch: nextBranch } : {}),
        ...(nextState ? { worktreeState: nextState } : {}),
      }
      queueRunUpdated(tx, updated)
      return updated
    })
  }
  async listPendingWorktreeCleanup(limit = 20): Promise<CronAutomationRun[]> {
    await ensureCronRunSchema(this.db)
    const rows = await this.db.execute({
      sql: `SELECT * FROM cron_runs
            WHERE worktree_path IS NOT NULL
              AND (
                worktree_state = 'cleanup_failed'
                OR (worktree_state = 'active' AND status NOT IN ('claimed','running','waiting'))
              )
            ORDER BY scheduled_at ASC
            LIMIT ?`,
      args: [limit],
    })
    return rows.rows.map(runFromRow)
  }
  async archiveRun(tenantId: string, id: string, reason = 'manual'): Promise<CronAutomationRun | null> {
    return withCronWrite(this.db, async tx => {
      const run = await getRun(tx, tenantId, id)
      if (!run) return null
      if (!terminal(run.status)) {
        throw new CronValidationError('运行尚未结束，无法归档。', 409, 'CRON_RUN_ACTIVE')
      }
      const archivedAt = run.archivedAt ?? Date.now()
      const archivedReason = run.archivedReason ?? reason
      await tx.execute({
        sql: 'UPDATE cron_runs SET archived_at=?,archived_reason=?,review_state=? WHERE tenant_id=? AND id=?',
        args: [archivedAt, archivedReason, 'archived', tenantId, id],
      })
      const updated: CronAutomationRun = { ...run, archivedAt, archivedReason, reviewState: 'archived' }
      queueRunUpdated(tx, updated, archivedAt)
      return updated
    })
  }
  async unarchiveRun(tenantId: string, id: string): Promise<CronAutomationRun | null> {
    return withCronWrite(this.db, async tx => {
      const run = await getRun(tx, tenantId, id)
      if (!run) return null
      await tx.execute({
        sql: "UPDATE cron_runs SET archived_at=NULL,archived_reason=NULL,review_state='none' WHERE tenant_id=? AND id=?",
        args: [tenantId, id],
      })
      const updated: CronAutomationRun = { ...run, archivedAt: undefined, archivedReason: undefined, reviewState: 'none' }
      queueRunUpdated(tx, updated, null)
      return updated
    })
  }
  async applyAutoArchiveIfEligible(tenantId: string, id: string): Promise<CronAutomationRun | null> {
    const current = await this.get(tenantId, id)
    if (!current || current.archivedAt) return current
    const reason = computeAutoArchiveReason(current)
    if (!reason) return current
    return this.archiveRun(tenantId, id, reason)
  }
  /** When a human posts a follow-up turn in an auto-archived automation session, unarchive immediately. */
  async unarchiveAutoArchivedBySession(tenantId: string, sessionId: string): Promise<number> {
    await ensureCronRunSchema(this.db)
    const found = await this.db.execute({
      sql: "SELECT id FROM cron_runs WHERE tenant_id=? AND session_id=? AND archived_at IS NOT NULL AND archived_reason LIKE 'auto_%'",
      args: [tenantId, sessionId],
    })
    if (!found.rows.length) return 0
    let count = 0
    for (const row of found.rows) {
      const updated = await this.unarchiveRun(tenantId, String(row.id))
      if (updated) count++
    }
    return count
  }
}
