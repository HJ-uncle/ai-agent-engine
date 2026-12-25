import { createHash, randomUUID } from 'node:crypto'
import { removeDeletedGovernance } from '../../core/agent-loop/governance-lifecycle.js'
import type { ConfirmedImageInput, ImageBatchProgress, ImageFramePlan, ImageFrameState } from '../../core/image-generation/batch-plan.js'

import type { Client } from '@libsql/client'
import { getDb, getDbEpoch } from '../sqlite/db.js'
import { withHistoryLock, isSessionHistoryMutating, isSessionHistoryCompressing, preemptSessionPostTurnCompression, waitForSessionHistoryCompression } from '../conversation/serialization.js'
import type { CompactionState } from '../../core/subagent/types.js'
import type { PendingAction, DeferredToolCall, Message } from '../../core/agent-context/types.js'
import { createConversationHistory } from '../conversation/factory.js'
import { normalizeReasoningEffort } from '../../core/model-capabilities/overrides.js'
import { ensureCronRunSchema, withCronWrite, validateAutomationAdmission, bindAutomationRoot, projectAutomationRoot, type AutomationAdmission } from '../cron/runs.js'
import { getExecutionOwners, serviceForOwner, type DrainEvidence, type ExecutionOwner } from '../../core/collaboration/execution-owner.js'
import type { CollaborationBinding } from '../../core/collaboration/types.js'
import { ensureUserAdmissionSchema, readDatabaseNamespace, lookupUserAdmission, assertAdmissionPredecessor, bindUserAdmission, type PreparedUserAdmission, type UserAdmissionReceipt, type UserAdmissionSelector } from '../root-admission/index.js'
import { bindServerAdmissionSeed, ensureServerAdmissionSchema, prepareServerAdmissionInput, readServerAdmissionSeed, type ServerAdmissionReceipt } from '../root-admission/server-seed.js'
import { canonicalAdmissionBody } from '../root-admission/index.js'
import { ensureSessionToolkitsSchema, persistSessionToolkits } from '../session/toolkits.js'
import { publicPending, publicPermissionText } from '../../core/stream-pipeline/public-pending.js'
import { SOURCE_CHANGE_CHOICES, SOURCE_WRITE_CHANGE_CHOICES } from '../../runtime/source-change-protocol.js'
import { APPROVE_NPM_BUILD, offersNpmBuildApproval } from '../../runtime/npm-build-approval.js'
import { markedPluginRootProvenance } from '../root-admission/plugin-owner.js'
import { ensureRootContinuationSchema, bindRootAdmissionSubject, assertRootContinuationSubject, lookupRootContinuation, prepareContinuationAttempt, validateContinuationTarget,
  type PreparedRootContinuation, type RootContinuationReceipt, type RootContinuationSelector } from '../root-admission/continuation.js'
import { attachmentHistoryMetadata, type ChatAttachmentInput } from '../../core/attachment-input.js'
import { storedImageEditBase } from '../../core/model-kind.js'
import type { ControllerSubject } from '../../core/collaboration/controller-origin.js'
import { readDirectMedia, type DirectMediaRequest } from '../../shared/direct-media-contract.js'
import { readMediaTurnOverrides, type MediaTurnOverrides } from '../../shared/media-turn-overrides-contract.js'

export type { CompactionState } from '../../core/subagent/types.js'

export type RootRunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface RootRunActivity {
  phase: 'executing' | 'waiting_children'
  groups: Array<{ id: string; label: string; state: 'waiting' | 'ready' | 'consumed' | 'blocked'; total: number; settled: number; failed: number }>
}

/** Only bounded progress belongs in public run snapshots; dependency bodies stay in the scheduler. */
function checkedActivity(value: RootRunActivity): RootRunActivity {
  if (!value || !['executing', 'waiting_children'].includes(value.phase) || !Array.isArray(value.groups) || value.groups.length > 32)
    throw new Error('ROOT_ACTIVITY_INVALID')
  const ids = new Set<string>()
  const groups = value.groups.map(group => {
    if (!group || typeof group.id !== 'string' || !group.id.trim() || group.id.length > 240 || ids.has(group.id)
      || typeof group.label !== 'string' || !group.label.trim() || group.label.length > 240
      || !['waiting', 'ready', 'consumed', 'blocked'].includes(group.state)
      || ![group.total, group.settled, group.failed].every(count => Number.isSafeInteger(count) && count >= 0)
      || group.total < 1 || group.settled > group.total || group.failed > group.settled) throw new Error('ROOT_ACTIVITY_INVALID')
    ids.add(group.id)
    return { id: group.id, label: group.label, state: group.state, total: group.total, settled: group.settled, failed: group.failed }
  })
  if (value.phase === 'waiting_children' && !groups.length) throw new Error('ROOT_ACTIVITY_INVALID')
  return { phase: value.phase, groups }
}
export interface RootPending {
  requestId: string
  kind: 'ask' | 'permission'
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  messageId?: string
  pendingAction?: PendingAction
  question?: string
  description?: string
  options?: unknown[]
  status: 'pending' | 'answered'
  output?: string
  /** Private attempt tag grouping items parked together in one tool batch; stripped by publicPending(). */
  parkedAttemptId?: string
}
/** Public composer settings only; inline definitions and connection secrets stay private. */
export interface RootRunRequestConfig {
  /** A standalone generation has no resumable tool loop, even if the model is later reconfigured. */
  modelKind?: 'image'
  directMedia?: DirectMediaRequest
  mediaTurnOverrides?: MediaTurnOverrides
  automationRunId?: string
  cronJobId?: string
  cronTimeoutSeconds?: number
  agentId?: string
  thinkingMode?: boolean | string
  subagentModel?: string
  utilityModel?: string
  imageGenerationModelRef?: string
  videoGenerationModelRef?: string
  audioTtsModelRef?: string
  audioTranscriptionModelRef?: string
  audioMusicModelRef?: string
  skills?: string[]
  mcpServers?: string[]
  knowledgeBases?: string[]
  memoryScope?: 'off' | 'global' | 'session'
  toolkits?: string[]
}
export interface RootRun {
  schemaVersion: 1
  runId: string
  sessionId: string
  turnId: string
  userMessageId: string
  assistantMessageId: string
  seq: number
  version: number
  /** Physical execution identity; logical run/turn identities survive explicit continuation. */
  attemptId?: string
  status: RootRunStatus
  /** Only invocation identities are public; parked arguments and attempt tags stay private. */
  deferredToolCallIds?: string[]
  imageBatch?: ImageBatchProgress
  activity?: RootRunActivity
  modelId: string
  /** Last model that actually delivered output; modelId remains the requested resume configuration. */
  actualModelId?: string
  compaction?: CompactionState
  /** Presence matters: omitted resources inherit from the agent, [] explicitly disables them. */
  requestConfig?: RootRunRequestConfig
  workspacePaths: string[]
  createdAt: number
  /** First execution boundary; admission alone does not mean work has started. */
  startedAt?: number
  updatedAt: number
  finishedAt?: number
  stopReason?: string
  /** True when a heartbeat (on_alert) automation succeeded with a silent HEARTBEAT_OK acknowledgement. */
  heartbeatSilent?: boolean
  error?: { code: string; message: string; retryable: boolean }
  pending: RootPending[]
  admissionReceipt?: UserAdmissionReceipt
  serverAdmissionReceipt?: ServerAdmissionReceipt
  continuationReceipt?: RootContinuationReceipt
}
export interface StoredRun extends RootRun {
  request: Record<string, unknown>
  attemptId: string
  /** Private original invocations used to resume after the matching pending batch. */
  deferredToolCalls?: DeferredToolCall[]
  delegatedImageClaimed?: boolean
  imageClaims?: Array<{ call: string; plan: string; attempt: string }>
}
const schemas = new WeakMap<Client, Promise<void>>()
const recovered = new WeakMap<Client, Promise<void>>()

/** Deliberately omit credentials; resume resolves the same model's stored connection. */
export function resumableRequest(request: Record<string, unknown>): Record<string, unknown> {
  const allowed = ['automationRunId', 'cronJobId', 'cronTimeoutSeconds', 'agentId', 'systemPrompt', 'maxAskUserCount', 'thinkingMode', 'inheritContext', 'workspacePaths',
    'model', 'modelRef', 'imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef', 'subagentModel', 'utilityModel', 'modelBaseUrl', 'modelProvider', 'capabilities', 'skills', 'mcpServers',
    'knowledgeBases', 'memoryScope', 'allowedTools', 'toolkits', 'inlineSkills', 'inlineAgents', 'inlineAgent', 'inlineKnowledgeBases', 'ragTopK', 'metadata', 'toolProfile']
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) =>
      !/api.?key|secret|password|authorization|token|headers|^env$/i.test(key)).map(([key, entry]) => [key, clean(entry)]))
    return value
  }
  const owner = markedPluginRootProvenance(request)
  // A parked edit/media turn must keep its original attachments: losing them would silently turn it into a fresh generation.
  // Persist only workspace locators/display metadata; an inline-only input stays ineligible after resuming.
  const hasDelegatedMediaRef =
    typeof request.imageGenerationModelRef === 'string'
    || typeof request.videoGenerationModelRef === 'string'
    || typeof request.audioTtsModelRef === 'string'
    || typeof request.audioTranscriptionModelRef === 'string'
    || typeof request.audioMusicModelRef === 'string'
  const imageFiles = hasDelegatedMediaRef && request.modelKind !== 'image' && Array.isArray(request.attachments)
    ? request.attachments.filter((file): file is ChatAttachmentInput => Boolean(file && typeof file === 'object' && typeof file.name === 'string'))
      .map(file => ({ ...attachmentHistoryMetadata(file), ...(file.content !== undefined || file.encoding !== undefined ? { encoding: 'base64' as const } : {}) })) : []
  const explicitBase = storedImageEditBase(request.imageEditBase)
  const imageEditBase = explicitBase && imageFiles.filter(file => file.attachmentId === explicitBase.attachmentId).length === 1
    ? explicitBase : undefined
  return { ...Object.fromEntries(allowed.filter(key => request[key] !== undefined).map(key => [key, clean(request[key])])),
    ...(imageFiles.length ? { attachments: imageFiles } : {}),
    ...(imageEditBase ? { imageEditBase } : {}),
    ...(request.modelKind === 'image' ? { modelKind: 'image' } : {}),
    ...(request.directMedia !== undefined ? { directMedia: clean(request.directMedia) } : {}),
    ...(request.mediaTurnOverrides !== undefined ? { mediaTurnOverrides: clean(request.mediaTurnOverrides) } : {}),
    ...(owner ? { pluginAgentOwner: { ...owner } } : {}) }
}

export function publicRequestConfig(request: Record<string, unknown>): RootRunRequestConfig {
  const config: RootRunRequestConfig = {}
  if (request.modelKind === 'image') config.modelKind = 'image'
  if (request.directMedia !== undefined) config.directMedia = readDirectMedia(request.directMedia)
  if (request.mediaTurnOverrides !== undefined) config.mediaTurnOverrides = readMediaTurnOverrides(request.mediaTurnOverrides)
  for (const key of ['automationRunId', 'cronJobId', 'agentId', 'subagentModel', 'utilityModel', 'imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef'] as const) {
    if (typeof request[key] === 'string') config[key] = request[key]
  }
  for (const key of ['skills', 'mcpServers', 'knowledgeBases', 'toolkits'] as const) {
    const value = request[key]
    if (Array.isArray(value) && value.every(id => typeof id === 'string')) config[key] = [...value]
  }
  const timeout = request.cronTimeoutSeconds
  if (typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout > 0) config.cronTimeoutSeconds = timeout
  const thinking = request.thinkingMode
  if (typeof thinking === 'boolean') config.thinkingMode = thinking
  else {
    const normalizedThinking = normalizeReasoningEffort(thinking)
    if (normalizedThinking) config.thinkingMode = normalizedThinking
  }
  const scope = request.memoryScope
  if (scope === 'off' || scope === 'global' || scope === 'session') config.memoryScope = scope
  return config
}

export class RootRunStore {
  constructor(private readonly database?: () => Client) {}
  async initialize(): Promise<void> {
    const db = await this.ready()
    let recovery = recovered.get(db)
    if (!recovery) {
      recovery = this.recoverAtStartup(db)
      recovered.set(db, recovery)
    }
    await recovery
  }
  private async recoverAtStartup(db: Client): Promise<void> {
    const rows = await db.execute("SELECT run_id,tenant_id,state FROM root_runs WHERE json_extract(state,'$.status')='running' OR json_extract(state,'$.compaction.phase')='running'")
    for (const row of rows.rows) {
      const run = JSON.parse(String(row.state)) as StoredRun
      if (run.status !== 'running' && run.compaction?.phase !== 'running') continue
      const now = Date.now()
      if (run.compaction?.phase === 'running') run.compaction = { ...run.compaction, phase: 'failed', finishedAt: now,
        error: 'Engine restarted before automatic compaction completed; original history was preserved' }
      if (run.status === 'running') {
        run.status = 'interrupted'; run.stopReason = 'Engine restarted; execution was not resumed'
        run.error = { code: 'ENGINE_RESTARTED', message: run.stopReason, retryable: false }; run.finishedAt = now
      }
      if (run.status === 'waiting') deferredSettlement(run)
      else await persistDeferredReceipts(String(row.tenant_id), run)
      delete run.activity
      run.updatedAt = now; run.version++
      await withCronWrite(db, async tx => {
        await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE run_id=?', args: [JSON.stringify(run), String(row.run_id)] })
        await projectAutomationRoot(tx, String(row.tenant_id), run)
      })
    }
  }
  private async ready(): Promise<Client> {
    const db = this.database?.() ?? getDb()
    let promise = schemas.get(db)
    if (!promise) {
      promise = (async () => {
        await ensureCronRunSchema(db)
        await db.execute(`CREATE TABLE IF NOT EXISTS root_runs (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL,
          run_id TEXT NOT NULL UNIQUE, turn_id TEXT NOT NULL, state TEXT NOT NULL)`)
        await db.execute('CREATE INDEX IF NOT EXISTS root_runs_session ON root_runs(tenant_id, session_id, seq)')
        // Display paging resolves only the runs that belong to the materialized
        // page. Keep the turn lookup indexed so loading an older page does not
        // rescan the complete run ledger for a long session.
        await db.execute('CREATE INDEX IF NOT EXISTS root_runs_session_turn ON root_runs(tenant_id, session_id, turn_id, seq)')
        await ensureUserAdmissionSchema(db)
        await ensureServerAdmissionSchema(db)
        await ensureRootContinuationSchema(db)
        await ensureSessionToolkitsSchema(db)
        // Remove the retired renderer-reported output measurements from existing rows
        // without touching run identity, usage, status or continuation receipts.
        await db.execute("UPDATE root_runs SET state=json_remove(state,'$.outputMetrics') WHERE json_type(state,'$.outputMetrics') IS NOT NULL")
        await db.execute("UPDATE root_attempt_history SET state_json=json_remove(state_json,'$.outputMetrics') WHERE json_type(state_json,'$.outputMetrics') IS NOT NULL")
      })()
      schemas.set(db, promise)
    }
    await promise
    return db
  }

  public(run: StoredRun): RootRun {
    // Drop the retired client output-measurement field from every public projection,
    // including old attempt-history snapshots replayed during continuation.
    const { request, requestConfig: _storedConfig, deferredToolCalls: _deferredToolCalls, delegatedImageClaimed: _privateCostGuard, imageClaims: _imageClaims, outputMetrics: _retiredOutputMetrics, ...result } = run as StoredRun & { outputMetrics?: unknown }
    if (result.status !== 'running') delete result.activity
    if (result.imageBatch && !['running','waiting'].includes(result.status)) result.imageBatch = {frames: result.imageBatch.frames.map(f => f.state==='queued' || f.state==='running' ? {...f,state:f.state==='queued'?'skipped':result.status==='cancelled'?'cancelled':'failed',error: '本次出图已结束，未重新提交。'} : f)}
    // Reproject the private request on every read, including old database rows.
    return { ...result, pending: result.pending.map(publicPending),
      ...(result.status === 'waiting' && _deferredToolCalls?.length
        ? { deferredToolCallIds: [...new Set(_deferredToolCalls.map(item => item.toolCall.id))] }
        : {}),
      ...(result.error?.code === 'PERMISSION_REQUIRED' ? { error: { ...result.error, message: publicPermissionText(result.error.message) } } : {}),
      requestConfig: publicRequestConfig(request) }
  }

  async list(tenantId: string, sessionId: string): Promise<RootRun[]> {
    const db = await this.ready()
    const rows = await db.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND session_id=? ORDER BY seq', args: [tenantId, sessionId] })
    return rows.rows.map(row => this.public({ ...JSON.parse(String(row.state)), seq: Number(row.seq) }))
  }

  /**
   * Return only the root-run cards needed by a display page. The normal
   * snapshot path still uses list(), because recovery needs the whole ledger;
   * display paging must not pay that cost again for every older page.
   */
  async listForDisplay(tenantId: string, sessionId: string, selectors: {
    runIds?: readonly string[]
    turnIds?: readonly string[]
    userMessageIds?: readonly string[]
  }): Promise<RootRun[]> {
    const runIds = [...new Set((selectors.runIds ?? []).filter(Boolean))]
    const turnIds = [...new Set((selectors.turnIds ?? []).filter(Boolean))]
    const userMessageIds = [...new Set((selectors.userMessageIds ?? []).filter(Boolean))]
    const groups: string[] = [], args: Array<string> = [tenantId, sessionId]
    const addIn = (column: string, values: readonly string[]): void => {
      if (!values.length) return
      groups.push(`${column} IN (${values.map(() => '?').join(',')})`)
      args.push(...values)
    }
    addIn('run_id', runIds)
    addIn('turn_id', turnIds)
    // userMessageId is stored inside the state envelope for historical
    // compatibility, so this branch is a fallback for old rows whose turn_id
    // was not preserved correctly.
    addIn("json_extract(state,'$.userMessageId')", userMessageIds)
    if (!groups.length) return []
    const db = await this.ready()
    const rows = await db.execute({
      sql: `SELECT seq,state FROM root_runs WHERE tenant_id=? AND session_id=? AND (${groups.join(' OR ')}) ORDER BY seq`,
      args,
    })
    return rows.rows.map(row => this.public({ ...JSON.parse(String(row.state)), seq: Number(row.seq) }))
  }

  async listStored(tenantId: string, sessionId: string): Promise<StoredRun[]> {
    const db = await this.ready()
    const rows = await db.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND session_id=? ORDER BY seq', args: [tenantId, sessionId] })
    return rows.rows.map(row => ({ ...JSON.parse(String(row.state)), seq: Number(row.seq) }))
  }

  /** Check whether a display request must preserve the live/full-history path
   * without decoding every root-run JSON envelope. */
  async hasUnfinished(tenantId: string, sessionId: string): Promise<boolean> {
    const db = await this.ready()
    const rows = await db.execute({
      sql: "SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND (json_extract(state,'$.status') IN ('running','waiting') OR json_extract(state,'$.compaction.phase')='running') LIMIT 1",
      args: [tenantId, sessionId],
    })
    return rows.rows.length > 0
  }
  async hasSessionRuns(tenantId: string, sessionId: string): Promise<boolean> {
    const db = await this.ready()
    const rows = await db.execute({ sql: 'SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? LIMIT 1', args: [tenantId, sessionId] })
    return rows.rows.length > 0
  }

  async insertClonedRuns(tenantId: string, sessionId: string, runs: StoredRun[]): Promise<void> {
    if (!runs.length) return
    const db = await this.ready()
    await withCronWrite(db, async tx => {
      const existing = await tx.execute({ sql: 'SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? LIMIT 1', args: [tenantId, sessionId] })
      if (existing.rows.length > 0) {
        throw Object.assign(new Error('Target session already has runs'), { statusCode: 409 })
      }
      for (const run of runs) {
        await tx.execute({
          sql: 'INSERT INTO root_runs(tenant_id,session_id,run_id,turn_id,state) VALUES(?,?,?,?,?)',
          args: [tenantId, sessionId, run.runId, run.turnId, JSON.stringify(run)],
        })
      }
    })
  }

  /**
   * Tenant-wide view used by source protection to identify another live
   * execution that owns an overlapping workspace. The private request body
   * is never returned; only the public root projection is exposed. Do not
   * truncate this set: omitting an active writer would turn source protection
   * into a false negative.
   */
  async activeForTenant(tenantId: string): Promise<RootRun[]> {
    const db = await this.ready()
    const rows = await db.execute({ sql: "SELECT seq,state FROM root_runs WHERE tenant_id=? AND json_extract(state,'$.status')='running' ORDER BY seq DESC", args: [tenantId] })
    return rows.rows.map(row => this.public({ ...JSON.parse(String(row.state)), seq: Number(row.seq) }))
  }

  /** The session index can answer status without decoding every archived turn. */
  async latest(tenantId: string, sessionId: string): Promise<RootRun | null> {
    const db = await this.ready()
    const rows = await db.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND session_id=? ORDER BY seq DESC LIMIT 1', args: [tenantId, sessionId] })
    const row = rows.rows[0]
    return row ? this.public({ ...JSON.parse(String(row.state)), seq: Number(row.seq) }) : null
  }

  async get(tenantId: string, runId: string): Promise<StoredRun | null> {
    const db = await this.ready()
    const rows = await db.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenantId, runId] })
    const row = rows.rows[0]
    return row ? { ...JSON.parse(String(row.state)), seq: Number(row.seq) } : null
  }

  async create(tenantId: string, sessionId: string, modelId: string, workspacePaths: string[], request: Record<string, unknown>, automation?: AutomationAdmission, signal?: AbortSignal, onPrepared?: (runId: string, attemptId: string) => void, actor?: ControllerSubject): Promise<RootRun> {
    const serverInput = prepareServerAdmissionInput(request)
    while (true) {
    preemptSessionPostTurnCompression(tenantId, sessionId)
    await waitForSessionHistoryCompression(tenantId, sessionId, signal)
    const admitted = await withHistoryLock(tenantId, async () => {
      signal?.throwIfAborted()
      // Maintenance can register between the lock-free wait and this lease.
      if (isSessionHistoryCompressing(tenantId, sessionId)) return null
      if (isSessionHistoryMutating(tenantId, sessionId)) throw Object.assign(new Error('Session history is being changed'), { statusCode: 409 })
      const now = Date.now()
      const run: StoredRun = { schemaVersion: 1, runId: randomUUID(), turnId: randomUUID(), sessionId,
        userMessageId: randomUUID(), assistantMessageId: randomUUID(), seq: 0, version: 1, status: 'running',
        modelId, workspacePaths, createdAt: now, updatedAt: now, pending: [], attemptId: randomUUID(), request: resumableRequest(request) }
      onPrepared?.(run.runId, run.attemptId)
      const db = await this.ready()
      if (request.automationRunId !== undefined && (!automation || request.automationRunId !== automation.runId)) {
        throw Object.assign(new Error('Automation admission context is required'), { statusCode: 409 })
      }
      try { await withCronWrite(db, async tx => {
        const claim = automation ? await validateAutomationAdmission(tx, tenantId, sessionId, automation.dispatchRequest ?? request, automation) : null
        const active = await tx.execute({ sql: "SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND json_extract(state,'$.status') IN ('running','waiting') LIMIT 1", args: [tenantId,sessionId] })
        if (active.rows.length) throw Object.assign(new Error('This session already has a running or waiting turn'), { statusCode: 409 })
        const result = await tx.execute({ sql: 'INSERT INTO root_runs(tenant_id,session_id,run_id,turn_id,state) VALUES(?,?,?,?,?) RETURNING seq',
          args: [tenantId, sessionId, run.runId, run.turnId, JSON.stringify(run)] })
        run.seq = Number(result.rows[0].seq)
        await bindRootAdmissionSubject(tx, tenantId, run, actor)
        await persistSessionToolkits(tx, tenantId, sessionId, request)
        if (claim && automation) await bindAutomationRoot(tx, claim, run, automation)
        if (serverInput) {
          run.serverAdmissionReceipt = await bindServerAdmissionSeed(tx, tenantId, serverInput, run, claim)
          await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(run), tenantId, run.runId] })
        }
      }) } catch (error) {
        const committed = await db.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenantId, run.runId] })
        if (!committed.rows[0]) throw error
        const persisted = JSON.parse(String(committed.rows[0].state)) as StoredRun
        if (persisted.attemptId !== run.attemptId || persisted.sessionId !== sessionId || persisted.turnId !== run.turnId) throw new Error('ROOT_ADMISSION_ACK_IDENTITY_CONFLICT')
        if (serverInput) {
          if (!run.serverAdmissionReceipt || canonicalAdmissionBody(persisted.serverAdmissionReceipt) !== canonicalAdmissionBody(run.serverAdmissionReceipt)) throw new Error('ROOT_ADMISSION_ACK_IDENTITY_CONFLICT')
          await readServerAdmissionSeed(db, { tenantId, sessionId }, run.runId)
        }
        return this.public({ ...persisted, seq: Number(committed.rows[0].seq) })
      }
      return this.public(run)
    })
    if (admitted) return admitted
    }
  }

  admissionDatabase(): Promise<Client> { return this.ready() }

  async userAdmissionContext(tenantId: string, sessionId: string) {
    const db = await this.ready(), tx = await db.transaction('read')
    try {
      const namespace = await readDatabaseNamespace(tx)
      const row = (await tx.execute({ sql: 'SELECT state FROM root_runs WHERE tenant_id=? AND session_id=? ORDER BY seq DESC LIMIT 1', args: [tenantId, sessionId] })).rows[0]
      const run = row ? JSON.parse(String(row.state)) as StoredRun : null
      await tx.commit()
      return { namespace, predecessor: run ? { runId: run.runId, attemptId: run.attemptId, version: run.version } : null,
        root: run ? { runId: run.runId, turnId: run.turnId, attemptId: run.attemptId, version: run.version, status: run.status,
          workspacePaths: run.workspacePaths, modelId: run.modelId,
          ...(typeof run.request.agentId === 'string' ? { agentId: run.request.agentId } : {}) } : null }
    } catch (error) { if (!tx.closed) await tx.rollback(); throw error }
    finally { tx.close() }
  }

  async findUserAdmission(tenantId: string, sessionId: string, selector: Pick<UserAdmissionSelector, 'namespace' | 'requestKey' | 'bodyDigest'>) {
    const db = await this.ready(), tx = await db.transaction('read')
    try { const receipt = await lookupUserAdmission(tx, tenantId, sessionId, selector); await tx.commit(); return receipt }
    catch (error) { if (!tx.closed) await tx.rollback(); throw error }
    finally { tx.close() }
  }

  async findContinuation(tenantId: string, sessionId: string,
    selector: Pick<RootContinuationSelector, 'namespace' | 'requestKey' | 'bodyDigest'>, actor: ControllerSubject | undefined) {
    const db = await this.ready(), tx = await db.transaction('read')
    try {
      const result = await lookupRootContinuation(tx, tenantId, sessionId, selector, actor, run => this.public(run))
      await tx.commit(); return result
    } catch (error) { if (!tx.closed) await tx.rollback(); throw error }
    finally { tx.close() }
  }

  async validateContinuation(tenantId: string, input: PreparedRootContinuation, actor: ControllerSubject | undefined): Promise<void> {
    const db = await this.ready(), tx = await db.transaction('read')
    try { await validateContinuationTarget(tx, tenantId, input, actor); await tx.commit() }
    catch (error) { if (!tx.closed) await tx.rollback(); throw error }
    finally { tx.close() }
  }

  /** Explicit user continuation is a new audited attempt of the same logical turn. */
  async continue(tenantId: string, input: PreparedRootContinuation, actor: ControllerSubject | undefined,
    signal?: AbortSignal, onPrepared?: (runId: string, attemptId: string) => void, gatewayModelId?: string) {
    const db = await this.ready()
    const known = await this.findContinuation(tenantId, input.sessionId, input, actor)
    if (known) return { ...known, duplicate: true }
    while (true) {
      preemptSessionPostTurnCompression(tenantId, input.sessionId)
      await waitForSessionHistoryCompression(tenantId, input.sessionId, signal)
      const accepted = await withHistoryLock(tenantId, async () => {
        signal?.throwIfAborted()
        if (isSessionHistoryCompressing(tenantId, input.sessionId)) return null
        if (isSessionHistoryMutating(tenantId, input.sessionId)) throw Object.assign(new Error('Session history is being changed'), { statusCode: 409 })
        let prepared: { run: StoredRun; receipt: RootContinuationReceipt } | undefined
        try {
          return await withCronWrite(db, async tx => {
            const prior = await lookupRootContinuation(tx, tenantId, input.sessionId, input, actor, run => this.public(run))
            if (prior) return { ...prior, duplicate: true }
            prepared = await prepareContinuationAttempt(tx, tenantId, input, actor, run => this.public(run), gatewayModelId)
            signal?.throwIfAborted()
            onPrepared?.(prepared.run.runId, prepared.run.attemptId)
            await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(prepared.run), tenantId, prepared.run.runId] })
            signal?.throwIfAborted()
            return { run: this.public(prepared.run), receipt: prepared.receipt, attemptId: prepared.run.attemptId, duplicate: false }
          })
        } catch (error) {
          if (!prepared) throw error
          let committed: Awaited<ReturnType<RootRunStore['findContinuation']>>
          try { committed = await this.findContinuation(tenantId, input.sessionId, input, actor) }
          catch (lookupError) { throw Object.assign(new AggregateError([error, lookupError], 'CONTINUATION_ACK_UNKNOWN'), { statusCode: 503 }) }
          if (!committed) throw error
          if (committed.attemptId !== prepared.run.attemptId) throw new Error('CONTINUATION_ACK_IDENTITY_CONFLICT')
          return { ...committed, duplicate: false }
        }
      })
      if (accepted) return accepted
    }
  }

  /** SQLite owns admission facts; transcript projection uses a retained outbox. */
  async createUserAdmission(tenantId: string, modelId: string, workspacePaths: string[], request: Record<string, unknown>,
    admission: PreparedUserAdmission, signal?: AbortSignal, onPrepared?: (runId: string, attemptId: string) => void, actor?: ControllerSubject): Promise<{ run: RootRun; receipt: UserAdmissionReceipt; duplicate: boolean }> {
    const db = await this.ready()
    // Exact replay never waits for compression or prepares a producer.
    const known = await this.findUserAdmission(tenantId, admission.sessionId, admission)
    if (known) return { run: this.public(known.run), receipt: known.receipt, duplicate: true }
    while (true) {
      preemptSessionPostTurnCompression(tenantId, admission.sessionId)
      await waitForSessionHistoryCompression(tenantId, admission.sessionId, signal)
      const accepted = await withHistoryLock(tenantId, async () => {
        signal?.throwIfAborted()
        if (isSessionHistoryCompressing(tenantId, admission.sessionId)) return null
        if (isSessionHistoryMutating(tenantId, admission.sessionId)) throw Object.assign(new Error('Session history is being changed'), { statusCode: 409 })
        let prepared: StoredRun | undefined
        try {
          return await withCronWrite(db, async tx => {
            const previous = await lookupUserAdmission(tx, tenantId, admission.sessionId, admission)
            if (previous) return { run: this.public(previous.run), receipt: previous.receipt, duplicate: true }
            await assertAdmissionPredecessor(tx, tenantId, admission)
            const active = await tx.execute({ sql: "SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND json_extract(state,'$.status') IN ('running','waiting') LIMIT 1", args: [tenantId, admission.sessionId] })
            if (active.rows.length) throw Object.assign(new Error('This session already has a running or waiting turn'), { statusCode: 409 })
            signal?.throwIfAborted()
            const now = Date.now()
            const run: StoredRun = { schemaVersion: 1, runId: randomUUID(), turnId: randomUUID(), sessionId: admission.sessionId,
              userMessageId: randomUUID(), assistantMessageId: randomUUID(), seq: 0, version: 1, status: 'running', modelId, workspacePaths,
              createdAt: now, updatedAt: now, pending: [], attemptId: randomUUID(), request: resumableRequest(request) }
            prepared = run
            onPrepared?.(run.runId, run.attemptId)
            const row = await tx.execute({ sql: 'INSERT INTO root_runs(tenant_id,session_id,run_id,turn_id,state) VALUES(?,?,?,?,?) RETURNING seq', args: [tenantId, admission.sessionId, run.runId, run.turnId, JSON.stringify(run)] })
            run.seq = Number(row.rows[0].seq)
            await bindRootAdmissionSubject(tx, tenantId, run, actor)
            await persistSessionToolkits(tx, tenantId, admission.sessionId, request)
            const receipt = await bindUserAdmission(tx, tenantId, admission, run)
            run.admissionReceipt = receipt
            await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(run), tenantId, run.runId] })
            return { run: this.public(run), receipt, duplicate: false }
          })
        } catch (error) {
          // Query the exact key once; an unavailable result is never permission
          // to create another root or rerun a model after an uncertain commit.
          if (!prepared) throw error
          let committed: Awaited<ReturnType<RootRunStore['findUserAdmission']>>
          try { committed = await this.findUserAdmission(tenantId, admission.sessionId, admission) }
          catch (lookupError) { throw new AggregateError([error, lookupError], 'USER_ADMISSION_ACK_UNKNOWN') }
          if (!committed) throw error
          if (committed.run.runId !== prepared.runId || committed.attemptId !== prepared.attemptId) throw new Error('USER_ADMISSION_ACK_IDENTITY_CONFLICT')
          return { run: this.public(committed.run), receipt: committed.receipt, duplicate: false }
        }
      })
      if (accepted) return accepted
    }
  }

  async update(tenantId: string, runId: string, change: Partial<RootRunMutation>, expectedAttemptId?: string): Promise<RootRun | null> {
    if ('activity' in change) throw new Error('ROOT_ACTIVITY_REQUIRES_OWNER')
    return withHistoryLock(tenantId, async () => {
      const run = await this.get(tenantId, runId)
      if (!run) return null
      if (expectedAttemptId && run.attemptId !== expectedAttemptId) return null
      if (change.status && change.status !== run.status && getExecutionOwners().find(tenantId, runId, run.attemptId))
        throw new Error('ROOT_TERMINAL_REQUIRES_OWNED_DRAIN')
      if (change.status && !['running', 'waiting'].includes(run.status) && change.status !== run.status) return null
      const wasActive = ['running', 'waiting'].includes(run.status)
      const previousFinishedAt = run.finishedAt
      const now = Date.now()
      Object.assign(run, change, { updatedAt: now, version: run.version + 1 })
      if (run.status === 'waiting') deferredSettlement(run)
      else await persistDeferredReceipts(tenantId, run)
      if (run.status !== 'running') delete run.activity
      // Post-turn maintenance has its own completion time. Keep the execution
      // outcome's timestamp stable across later compaction/result updates.
      if (!['running', 'waiting'].includes(run.status)) {
        run.finishedAt = wasActive || previousFinishedAt === undefined ? now : previousFinishedAt
      }
      const db = await this.ready()
      await withCronWrite(db, async tx => {
        await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(run), tenantId, runId] })
        await projectAutomationRoot(tx, tenantId, run)
      })
      return this.public(run)
    })
  }

  /** Reserve the whole plan before dispatch. A dropped acknowledgement, duplicate tool call or
   * recovered attempt must never buy this plan again. Published state has no call fingerprints. */
  async reserveImageFrames(
    owner: ExecutionOwner,
    callId: string,
    plan: readonly ImageFramePlan[]
  ): Promise<{ run: RootRun; first: number }> {
    if (!callId || plan.length < 1) throw new Error('INVALID_IMAGE_PLAN')
    const digest = (value: string) => createHash('sha256').update(value).digest('hex'),
      call = digest(callId),
      fingerprint = digest(JSON.stringify(plan.map((f) => [f.prompt, !!f.useLastImage, ...(f.referencePaths?.length ? [f.referencePaths] : [])])))
    const run = await this.imageTransaction(owner, (r) => {
      if (
        r.delegatedImageClaimed ||
        r.imageClaims?.some((c) => c.call === call || c.plan === fingerprint || c.attempt !== r.attemptId)
      )
        throw new Error('DUPLICATE_IMAGE_PLAN')
      const frames = r.imageBatch?.frames ?? []
      if (frames.some((f) => f.state === 'failed' || f.state === 'cancelled' || f.state === 'skipped'))
        throw new Error('IMAGE_PLAN_CLOSED')
      if (frames.some((f) => f.state !== 'succeeded')) throw new Error('IMAGE_PLAN_IN_FLIGHT')
      r.imageClaims = [...(r.imageClaims ?? []), { call, plan: fingerprint, attempt: r.attemptId }]
      r.imageBatch = {
        frames: [...frames, ...plan.map((f, i) => ({ ...f, index: frames.length + i + 1, state: 'queued' as const }))]
      }
    })
    return { run, first: run.imageBatch!.frames.length - plan.length + 1 }
  }
  async setImageFrame(
    owner: ExecutionOwner,
    index: number,
    state: Exclude<ImageFrameState, 'queued'>,
    assetId?: string,
    error?: string,
    confirmedInputs?: ConfirmedImageInput[]
  ): Promise<RootRun> {
    return this.imageTransaction(owner, (r) => {
      const frames = r.imageBatch?.frames
      const frame = frames?.find((f) => f.index === index)
      if (
        !frames ||
        !frame ||
        !(
          (frame.state === 'queued' && ['running', 'skipped', 'cancelled'].includes(state)) ||
          (frame.state === 'running' && (['succeeded', 'failed', 'cancelled'].includes(state) || state === 'running' && confirmedInputs !== undefined))
        )
      )
        throw new Error('INVALID_IMAGE_FRAME_TRANSITION')
      if (state === 'succeeded' && !assetId) throw new Error('MISSING_IMAGE_FRAME_ASSET')
      if (confirmedInputs) {
        if (state !== 'running' || confirmedInputs.length > 4 || confirmedInputs.some(input => !input.sourceImage && !input.sourceAttachment || input.sourceImage && input.sourceAttachment))
          throw new Error('INVALID_IMAGE_FRAME_INPUTS')
        frame.confirmedInputs = confirmedInputs.map(input => ({
          ...(input.sourceImage ? { sourceImage: { ...input.sourceImage } } : {}),
          ...(input.sourceAttachment ? { sourceAttachment: { ...input.sourceAttachment } } : {})
        }))
      }
      frame.state = state
      if (assetId) frame.assetId = assetId
      if (error) frame.error = error.slice(0, 480)
    })
  }
  private async imageTransaction(owner: ExecutionOwner, mutate: (run: StoredRun) => void): Promise<RootRun> {
    const service = serviceForOwner(owner),
      binding = service.record(owner).binding
    service.assertDispatch(owner)
    const db = await this.ready()
    if (binding.kind !== 'root' || service.db !== db) throw new Error('Invalid image execution owner')
    return withHistoryLock(binding.tenantId, () =>
      withCronWrite(db, async (tx) => {
        service.assertDispatch(owner)
        await service.collaboration.store.assertProducer(tx, binding, true)
        const row = (
          await tx.execute({
            sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND run_id=?',
            args: [binding.tenantId, binding.rootRunId]
          })
        ).rows[0]
        if (!row) throw new Error('STALE_IMAGE_ATTEMPT')
        const r: StoredRun = { ...JSON.parse(String(row.state)), seq: Number(row.seq) }
        if (
          r.sessionId !== binding.rootSessionId ||
          r.turnId !== binding.turnId ||
          r.attemptId !== binding.rootAttemptId ||
          r.status !== 'running'
        )
          throw new Error('STALE_IMAGE_ATTEMPT')
        mutate(r)
        r.version++
        r.updatedAt = Date.now()
        await tx.execute({
          sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?',
          args: [JSON.stringify(r), binding.tenantId, r.runId]
        })
        service.assertDispatch(owner)
        return this.public(r)
      })
    )
  }

  /** Activity is execution-owned state, never a tool receipt or a model turn. */
  async setActivityOwned(owner: ExecutionOwner, activity: RootRunActivity): Promise<RootRun> {
    const next = checkedActivity(activity), service = serviceForOwner(owner)
    const binding = service.record(owner).binding
    service.assertDispatch(owner)
    const db = await this.ready()
    if (service.db !== db) throw new Error('ROOT_ACTIVITY_DATASOURCE_MISMATCH')
    return withHistoryLock(binding.tenantId, () => withCronWrite(db, async tx => {
      service.assertDispatch(owner)
      await service.collaboration.store.assertProducer(tx, binding, true)
      const result = await tx.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [binding.tenantId, binding.rootRunId] })
      if (!result.rows[0]) throw new Error('ROOT_ACTIVITY_MISSING')
      const run: StoredRun = { ...JSON.parse(String(result.rows[0].state)), seq: Number(result.rows[0].seq) }
      if (run.attemptId !== binding.rootAttemptId || run.sessionId !== binding.rootSessionId || run.turnId !== binding.turnId || run.status !== 'running')
        throw new Error('ROOT_ACTIVITY_STALE_ATTEMPT')
      service.assertDispatch(owner)
      if (JSON.stringify(run.activity) === JSON.stringify(next)) return this.public(run)
      Object.assign(run, { activity: next, version: run.version + 1, updatedAt: Date.now() })
      await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(run), binding.tenantId, run.runId] })
      await projectAutomationRoot(tx, binding.tenantId, run)
      // Cancellation during either write rolls back the entire observation.
      service.assertDispatch(owner)
      return this.public(run)
    }))
  }

  /** Drain proof and the exact private attempt are rechecked inside one physical write transaction. */
  async settleOwned(tenantId: string, runId: string, owner: ExecutionOwner, proof: DrainEvidence,
    change: Partial<Pick<RootRun, 'status' | 'error' | 'stopReason' | 'heartbeatSilent'>>, pending?: Omit<RootPending, 'status'> | Array<Omit<RootPending, 'status'>>,
    deferredToolCalls: DeferredToolCall[] = []): Promise<RootRun> {
    const pendingItems = Array.isArray(pending) ? pending : pending ? [pending] : []
    const service = serviceForOwner(owner)
    const db = await this.ready()
    const scope = service.assertSettlement(owner, proof, db)
    if (scope.binding.tenantId !== tenantId || scope.binding.rootRunId !== runId) throw new Error('ROOT_SETTLEMENT_IDENTITY_MISMATCH')
    return withHistoryLock(tenantId, async () => {
      // History recovery may open its own SQL transaction. Write the stable,
      // idempotent tool receipts before the root write transaction instead of
      // making the two storage layers wait on each other.
      const previous = await this.get(tenantId, runId)
      if (!previous) throw new Error('ROOT_SETTLEMENT_MISSING')
      if (previous.attemptId !== scope.binding.rootAttemptId || previous.sessionId !== scope.binding.rootSessionId || previous.turnId !== scope.binding.turnId)
        throw new Error('ROOT_SETTLEMENT_STALE_ATTEMPT')
      const previousClosure = await db.execute({ sql: 'SELECT generation,phase FROM collaboration_roots WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: [tenantId, runId, previous.attemptId] })
      if (previousClosure.rows[0]?.generation !== scope.binding.generation) throw new Error('ROOT_SETTLEMENT_STALE_GENERATION')
      if (previous.status !== 'running') {
        if (previousClosure.rows[0].phase === 'closed') return this.public(previous)
        throw new Error('ROOT_SETTLEMENT_NOT_RUNNING')
      }
      await persistDeferredReceipts(tenantId, previous)
      return withCronWrite(db, async tx => {
      // A previous commit can be known even when its transport ACK was lost.
      const result = await tx.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenantId, runId] })
      if (!result.rows[0]) throw new Error('ROOT_SETTLEMENT_MISSING')
      const run: StoredRun = { ...JSON.parse(String(result.rows[0].state)), seq: Number(result.rows[0].seq) }
      if (run.attemptId !== scope.binding.rootAttemptId || run.sessionId !== scope.binding.rootSessionId || run.turnId !== scope.binding.turnId) throw new Error('ROOT_SETTLEMENT_STALE_ATTEMPT')
      const closure = await tx.execute({ sql: 'SELECT generation,phase FROM collaboration_roots WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: [tenantId, runId, run.attemptId] })
      if (closure.rows[0]?.generation !== scope.binding.generation) throw new Error('ROOT_SETTLEMENT_STALE_GENERATION')
      if (closure.rows[0].phase === 'closed' && run.status !== 'running') return this.public(run)
      if (run.status !== 'running') throw new Error('ROOT_SETTLEMENT_NOT_RUNNING')
      await service.collaboration.store.closeSettledRoot(tx, scope.binding)
      const settlement = service.assertSettlement(owner, proof, db)
      const intent = settlement.intent
      const status = settlement.cancellationRequested ? 'cancelled' : intent === 'park' ? 'waiting' : change.status
      if (!status || status === 'running' || status === 'waiting' && (pendingItems.length === 0 || intent !== 'park')) throw new Error('ROOT_SETTLEMENT_INVALID_OUTCOME')
      Object.assign(run, change, { status, version: run.version + 1, updatedAt: Date.now() })
      delete run.activity
      if (status === 'waiting') {
        const incomingIds = new Set(pendingItems.map(item => item.requestId))
        run.pending = [
          ...run.pending.filter(item => !incomingIds.has(item.requestId)),
          ...pendingItems.map(item => ({ ...item, status: 'pending' as const, parkedAttemptId: run.attemptId })),
        ]
        run.deferredToolCalls = deferredToolCalls.map(item => ({ ...structuredClone(item), parkedAttemptId: run.attemptId }))
      }
      else {
        run.finishedAt = run.updatedAt
      }
      await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(run), tenantId, runId] })
      await projectAutomationRoot(tx, tenantId, run)
      return this.public(run)
    })
    })
  }

  finishOwned(owner: ExecutionOwner, change: Partial<Pick<RootRun, 'status' | 'error' | 'stopReason' | 'heartbeatSilent'>>, pending?: Omit<RootPending, 'status'> | Array<Omit<RootPending, 'status'>>,
    deferredToolCalls: DeferredToolCall[] = []): Promise<RootRun> {
    const service = serviceForOwner(owner)
    const binding = service.record(owner).binding
    const hasPending = Array.isArray(pending) ? pending.length > 0 : Boolean(pending)
    const intent = hasPending ? 'park' : change.status === 'succeeded' ? 'finish' : 'cancel'
    return service.settle(owner, intent, async proof => {
      // The durable key is the tenant/run/attempt plus the collaboration generation.
      // Only an exact, still-draining attempt permits one more write. A lost ACK
      // on that write also gets a read, never a third write or a new outcome.
      const failures: unknown[] = []
      for (let attempt = 0; attempt < 2; attempt++) {
        try { return await this.settleOwned(binding.tenantId, binding.rootRunId, owner, proof, change, pending, deferredToolCalls) }
        catch (error) { failures.push(error) }
        try {
          const receipt = await this.settlementReceipt(binding, service.db, service.record(owner).epoch)
          if (receipt) return receipt
        } catch (error) { failures.push(error); break }
      }
      throw new AggregateError(failures, 'ROOT_SETTLEMENT_ACK_UNKNOWN')
    }).then(async run => run.status === 'waiting' && service.record(owner).cancellationRequested
      ? this.cancelParked(owner, change.stopReason ?? 'Cancelled during park commit') : run)
  }

  /** A released capability cannot dispatch again; its exact committed close may still acknowledge an earlier stop. */
  async terminalReceipt(binding: CollaborationBinding, db: Client, epoch: number): Promise<RootRun> {
    const receipt = await this.settlementReceipt(binding, db, epoch)
    if (!receipt || receipt.status === 'waiting') throw new Error('ROOT_TERMINAL_RECEIPT_UNKNOWN')
    return receipt
  }

  private async settlementReceipt(binding: CollaborationBinding, db: Client, epoch: number): Promise<RootRun | null> {
    if (getDb() !== db || db.closed || getDbEpoch(db) !== epoch) throw new Error('ROOT_RECEIPT_DATASOURCE_MISMATCH')
    const result = await db.execute({
      sql: `SELECT r.seq,r.state,c.phase,c.generation FROM root_runs r JOIN collaboration_roots c
        ON c.tenant_id=r.tenant_id AND c.root_run_id=r.run_id AND c.root_attempt_id=?
        WHERE r.tenant_id=? AND r.run_id=?`,
      args: [binding.rootAttemptId, binding.tenantId, binding.rootRunId],
    })
    const row = result.rows[0]
    if (!row) throw new Error('ROOT_TERMINAL_RECEIPT_MISSING')
    const run: StoredRun = { ...JSON.parse(String(row.state)), seq: Number(row.seq) }
    if (run.runId !== binding.rootRunId || run.turnId !== binding.turnId || run.sessionId !== binding.rootSessionId
      || run.attemptId !== binding.rootAttemptId || row.generation !== binding.generation) throw new Error('ROOT_TERMINAL_RECEIPT_UNKNOWN')
    if (row.phase === 'draining' && run.status === 'running') return null
    if (row.phase !== 'closed' || run.status === 'running') throw new Error('ROOT_TERMINAL_RECEIPT_UNKNOWN')
    return this.public(run)
  }

  async cancelParked(owner: ExecutionOwner, reason: string): Promise<RootRun> {
    const service = serviceForOwner(owner), record = service.record(owner)
    if (!['parked','closed'].includes(record.phase)) throw new Error('ROOT_CANCEL_NOT_PARKED')
    service.fence(owner, 'cancel', reason)
    const db = await this.ready()
    if (service.db !== db) throw new Error('ROOT_CANCEL_DATASOURCE_MISMATCH')
    const cancelled = await withHistoryLock(record.binding.tenantId, async () => {
      const previous = await this.get(record.binding.tenantId, record.binding.rootRunId)
      if (!previous) throw new Error('ROOT_CANCEL_MISSING')
      if (previous.attemptId !== record.binding.rootAttemptId || !['waiting','cancelled'].includes(previous.status)) throw new Error('ROOT_CANCEL_STALE_PARK')
      const previousClosure = await db.execute({ sql: 'SELECT phase,generation FROM collaboration_roots WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: [record.binding.tenantId, previous.runId, previous.attemptId] })
      if (previousClosure.rows[0]?.phase !== 'closed' || previousClosure.rows[0].generation !== record.binding.generation) throw new Error('ROOT_CANCEL_PARK_RECEIPT_UNKNOWN')
      if (previous.status === 'cancelled') return this.public(previous)
      const receipts = structuredClone(previous)
      Object.assign(receipts, { status: 'cancelled' as const, stopReason: reason })
      await persistDeferredReceipts(record.binding.tenantId, receipts)
      return withCronWrite(db, async tx => {
      const result = await tx.execute({ sql: 'SELECT seq,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [record.binding.tenantId, record.binding.rootRunId] })
      if (!result.rows[0]) throw new Error('ROOT_CANCEL_MISSING')
      const run: StoredRun = { ...JSON.parse(String(result.rows[0].state)), seq: Number(result.rows[0].seq) }
      if (run.attemptId !== record.binding.rootAttemptId || !['waiting','cancelled'].includes(run.status)) throw new Error('ROOT_CANCEL_STALE_PARK')
      const closure = await tx.execute({ sql: 'SELECT phase,generation FROM collaboration_roots WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: [record.binding.tenantId, run.runId, run.attemptId] })
      if (closure.rows[0]?.phase !== 'closed' || closure.rows[0].generation !== record.binding.generation) throw new Error('ROOT_CANCEL_PARK_RECEIPT_UNKNOWN')
      if (run.status === 'cancelled') return this.public(run)
      Object.assign(run, { status: 'cancelled', stopReason: reason, version: run.version + 1, updatedAt: Date.now(), finishedAt: Date.now() })
      delete run.deferredToolCalls
      delete run.activity
      await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(run), record.binding.tenantId, run.runId] })
      await projectAutomationRoot(tx, record.binding.tenantId, run)
      return this.public(run)
    })
    })
    service.completeParkCancellation(owner)
    return cancelled
  }

  async pending(tenantId: string, runId: string, pending: Omit<RootPending, 'status'> | Array<Omit<RootPending, 'status'>>, expectedAttemptId?: string, deferredToolCalls: DeferredToolCall[] = []): Promise<RootRun | null> {
    const pendingItems = Array.isArray(pending) ? pending : [pending]
    return withHistoryLock(tenantId, async () => {
      const run = await this.get(tenantId, runId)
      if (!run) return null
      const incomingIds = new Set(pendingItems.map(item => item.requestId))
      return this.update(tenantId, runId, {
        status: 'waiting',
        pending: [
          ...run.pending.filter(p => !incomingIds.has(p.requestId)),
          ...pendingItems.map(item => ({ ...item, status: 'pending' as const, parkedAttemptId: run.attemptId })),
        ],
        deferredToolCalls: deferredToolCalls.map(item => ({ ...structuredClone(item), parkedAttemptId: item.parkedAttemptId ?? run.attemptId })),
      }, expectedAttemptId)
    })
  }

  async answer(tenantId: string, sessionId: string, runId: string, requestId: string, toolCallId: string, toolName: string, output: string, signal?: AbortSignal, onPrepared?: (runId: string, attemptId: string) => void, actor?: ControllerSubject): Promise<{ run: RootRun; pending: RootPending; duplicate: boolean; readyToResume: boolean; batchAnswers: RootPending[] }> {
    return withHistoryLock(tenantId, async () => {
      signal?.throwIfAborted()
      if (isSessionHistoryMutating(tenantId, sessionId)) throw Object.assign(new Error('Session history is being changed'), { statusCode: 409 })
      const stored = await this.get(tenantId, runId)
      const pending = stored?.pending.find(item => item.requestId === requestId)
      if (!stored || stored.sessionId !== sessionId || !pending || pending.toolCallId !== toolCallId || pending.toolName !== toolName) {
        throw Object.assign(new Error('Pending request not found for this run and session'), { statusCode: 404 })
      }
      if (pending.status === 'answered') {
        if (pending.output !== output) throw Object.assign(new Error('Request already answered differently'), { statusCode: 409 })
        return { run: this.public(stored), pending, duplicate: true, readyToResume: false, batchAnswers: [] }
      }
      const cancelledPending = stored.status === 'cancelled'
      if (stored.status !== 'waiting' && !cancelledPending) throw Object.assign(new Error('Run is no longer waiting'), { statusCode: 409 })
      const owner = getExecutionOwners().find(tenantId, runId, stored.attemptId)
      if (cancelledPending && owner) throw Object.assign(new Error('CONTINUATION_OWNER_NOT_DRAINED'), { statusCode: 409 })
      if (cancelledPending) await assertRootContinuationSubject(await this.ready(), tenantId, stored, actor)
      if (owner && serviceForOwner(owner).record(owner).cancellationRequested)
        throw Object.assign(new Error('Waiting execution has been cancelled'), { statusCode: 409 })
      const sourcePendingAction = pending.pendingAction
      const sourceAction = sourcePendingAction?.type === 'source_change'
      const rawSourceChoices = sourceAction && Array.isArray(sourcePendingAction.choices) ? sourcePendingAction.choices : undefined
      const allowedSourceChoices = sourcePendingAction?.phase === 'write' ? SOURCE_WRITE_CHANGE_CHOICES : SOURCE_CHANGE_CHOICES
      const canonicalSourceChoices = rawSourceChoices && rawSourceChoices.length > 0 && rawSourceChoices.length <= allowedSourceChoices.length &&
        new Set(rawSourceChoices).size === rawSourceChoices.length &&
        rawSourceChoices.every(choice => allowedSourceChoices.includes(choice as never))
      const sourceChoices = sourceAction && canonicalSourceChoices ? rawSourceChoices as typeof SOURCE_CHANGE_CHOICES[number][] : undefined
      if (sourceAction && (!['build', 'write'].includes(String(sourcePendingAction.phase)) || !canonicalSourceChoices)) throw Object.assign(new Error('Invalid source-change choices'), { statusCode: 400 })
      if (sourceAction && pending.kind !== 'permission') throw Object.assign(new Error('Source-change requests must be permission interactions'), { statusCode: 400 })
      if (pending.kind === 'permission') {
        const npmBuild = output === APPROVE_NPM_BUILD && pending.options?.includes(output) &&
          offersNpmBuildApproval(pending.toolName, pending.pendingAction)
        const valid = sourceChoices ? sourceChoices.includes(output as typeof SOURCE_CHANGE_CHOICES[number]) : output === 'approved' || output === 'rejected' || npmBuild
        if (!valid) throw Object.assign(new Error(sourceChoices ? 'Source-change answer must be one of the offered choices' : 'Approval answer must be approved or rejected'), { statusCode: 400 })
      }
      const previousAttemptId = stored.attemptId, previousAttempt = JSON.stringify(this.public(stored))
      pending.status = 'answered'; pending.output = output
      if (stored.pending.some(item => item.status === 'pending')) {
        Object.assign(stored, { updatedAt: Date.now(), version: stored.version + 1 })
        const db = await this.ready()
        await withCronWrite(db, async tx => {
          if (cancelledPending) {
            const latest = (await tx.execute({ sql: 'SELECT state FROM root_runs WHERE tenant_id=? AND session_id=? ORDER BY seq DESC LIMIT 1', args: [tenantId, sessionId] })).rows[0]
            const current = latest ? JSON.parse(String(latest.state)) as StoredRun : undefined
            if (!current || current.runId !== runId || current.attemptId !== previousAttemptId || current.status !== 'cancelled'
              || current.version !== stored.version - 1) throw Object.assign(new Error('CONTINUATION_PREDECESSOR_CHANGED'), { statusCode: 409 })
            await assertRootContinuationSubject(tx, tenantId, current, actor)
            const active = await tx.execute({ sql: "SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND json_extract(state,'$.status') IN ('running','waiting') LIMIT 1", args: [tenantId, sessionId] })
            if (active.rows.length) throw Object.assign(new Error('CONTINUATION_SESSION_BUSY'), { statusCode: 409 })
          }
          await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(stored), tenantId, runId] })
          await projectAutomationRoot(tx, tenantId, stored)
        })
        return { run: this.public(stored), pending, duplicate: false, readyToResume: false, batchAnswers: [] }
      }
      const matchedBatch = pending.parkedAttemptId
        ? stored.pending.filter(item => item.status === 'answered' && item.parkedAttemptId === pending.parkedAttemptId)
        : [pending]
      const batchAnswers = matchedBatch.length ? matchedBatch : [pending]
      Object.assign(stored, { status: 'running', attemptId: randomUUID(), error: undefined, stopReason: undefined,
        updatedAt: Date.now(), version: stored.version + 1 })
      resumedDeferredBatch(stored, pending.parkedAttemptId ?? '')
      delete stored.activity
      if (cancelledPending) { delete stored.finishedAt; delete stored.startedAt; stored.assistantMessageId = randomUUID() }
      onPrepared?.(stored.runId, stored.attemptId)
      const db = await this.ready()
      await withCronWrite(db, async tx => {
        if (cancelledPending) {
          const latest = (await tx.execute({ sql: 'SELECT state FROM root_runs WHERE tenant_id=? AND session_id=? ORDER BY seq DESC LIMIT 1', args: [tenantId, sessionId] })).rows[0]
          const current = latest ? JSON.parse(String(latest.state)) as StoredRun : undefined
          if (!current || current.runId !== runId || current.attemptId !== previousAttemptId || current.status !== 'cancelled'
            || current.version !== stored.version - 1) throw Object.assign(new Error('CONTINUATION_PREDECESSOR_CHANGED'), { statusCode: 409 })
          await assertRootContinuationSubject(tx, tenantId, current, actor)
          const active = await tx.execute({ sql: "SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND json_extract(state,'$.status') IN ('running','waiting') LIMIT 1", args: [tenantId, sessionId] })
          if (active.rows.length) throw Object.assign(new Error('CONTINUATION_SESSION_BUSY'), { statusCode: 409 })
        }
        await tx.execute({ sql: 'INSERT OR IGNORE INTO root_attempt_history VALUES(?,?,?,?)', args: [tenantId, runId, previousAttemptId, previousAttempt] })
        await tx.execute({ sql: 'UPDATE root_runs SET state=? WHERE tenant_id=? AND run_id=?', args: [JSON.stringify(stored), tenantId, runId] })
        await projectAutomationRoot(tx, tenantId, stored)
      })
      return { run: this.public(stored), pending, duplicate: false, readyToResume: true, batchAnswers: structuredClone(batchAnswers) }
    })
  }

  async deleteTurns(tenantId: string, sessionId: string, turnIds?: string[]): Promise<void> {
    const db = await this.ready()
    if (turnIds?.length === 0) return
    await withCronWrite(db, async tx => {
      await removeDeletedGovernance(tx, tenantId, { kind: 'root', sessionId, turnIds })
      await tx.execute({ sql: `DELETE FROM root_runs WHERE tenant_id=? AND session_id=?${turnIds ? ` AND turn_id IN (${turnIds.map(() => '?').join(',')})` : ''}`,
        args: [tenantId, sessionId, ...(turnIds ?? [])] })
    })
  }
}
/** Store private resumable invocations separately from the public run projection. */
type RootRunMutation = Omit<RootRun, 'runId' | 'sessionId' | 'turnId' | 'seq' | 'version' | 'activity'> & { deferredToolCalls?: DeferredToolCall[] }

function resumedDeferredBatch(run: StoredRun, parkedAttemptId: string): void {
  run.deferredToolCalls = (run.deferredToolCalls ?? []).filter(item => item.parkedAttemptId === parkedAttemptId)
  if (!run.deferredToolCalls.length) delete run.deferredToolCalls
}

function deferredSettlement(run: StoredRun): void {
  // Keep only the batch whose question/permission is currently displayed. Once
  // that batch resumes, older siblings have either executed or been settled.
  const active = run.status === 'waiting'
    ? new Set(run.pending.filter(item => item.status === 'pending' && item.parkedAttemptId).map(item => item.parkedAttemptId))
    : new Set<string>()
  run.deferredToolCalls = (run.deferredToolCalls ?? []).filter(item => item.parkedAttemptId && active.has(item.parkedAttemptId))
  if (!run.deferredToolCalls.length) delete run.deferredToolCalls
}

async function persistDeferredReceipts(tenantId: string, run: StoredRun): Promise<void> {
  if (!run.deferredToolCalls?.length) return
  const history = createConversationHistory()
  for (const item of run.deferredToolCalls) {
    await history.append({
      id: `tool-result:${run.runId}:${item.toolCall.id}`,
      role: 'tool', toolCallId: item.toolCall.id, toolName: item.toolCall.name,
      content: '本次执行已结束，此工具未执行。', createdAt: Date.now(), tokens: 0,
      metadata: { status: 'cancelled', success: false, notExecuted: true,
        notExecutedReason: run.status === 'cancelled' ? 'run_cancelled' : 'run_ended',
        rootRunId: run.runId, turnId: run.turnId },
      conversationId: run.turnId,
    } as Message & { conversationId: string }, { tenantId, sessionId: run.sessionId })
  }
  delete run.deferredToolCalls
}

export const rootRunStore = new RootRunStore()
