import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { strToU8 } from 'fflate'
import type { Client } from '@libsql/client'
import { getDb } from '../storage/sqlite/db.js'
import { withSessionHistoryLock } from '../storage/conversation/serialization.js'
import { visualScope } from '../storage/conversation/visual-log.js'
import { rootRunStore } from '../storage/root-runs/index.js'
import { getSessionToolkits } from '../storage/session/toolkits.js'
import { forkLineageStore } from '../storage/session/fork-lineage.js'
import { getExplicitSecurityMode } from '../security/policy-engine.js'
import { peekMemoryDb } from '../storage/memory/db.js'
import { workspaceManager } from '../workspace/index.js'
import { isSubagentPayloadReference, type SubagentPayloadReference } from '../core/subagent/payload-files.js'
import { safeQueryRows } from './db-helpers.js'
import { getOrCreateNodeIdentity } from './node-identity.js'
import { toPortablePath, type PathMappingRoots } from './path-mapper.js'
import {
  assertSafeSessionSegment,
  resolveEngineStoragePaths,
  resolveSubagentPayloadsDir,
  sha256Hex,
  type EngineStoragePaths,
} from './storage-paths.js'
import {
  buildWorkspaceReference,
  scanWorkspaceDirectory,
} from './workspace-fingerprint.js'
import { buildBundleArchiveBytes, writeFileAtomic } from './zip-codec.js'
import {
  BUNDLE_FORMAT,
  BUNDLE_SCHEMA_VERSION,
  PortabilityError,
  type BundleEntry,
  type ExportEstimate,
  type ExportSessionOptions,
  type ExportSessionResult,
  type SessionBundleManifest,
  type WorkspaceBundleMode,
} from './types.js'

const DEFAULT_MAX_WORKSPACE_BYTES = 512 * 1024 * 1024 // 512 MiB
const ENGINE_VERSION = process.env.npm_package_version ?? '2.2.4'

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PortabilityError('ABORTED', '会话导出已取消。', 499)
  }
}

/**
 * Strip provider-bound encrypted reasoning / signatures that are invalid across
 * routes or accounts and must never leave the originating runtime.
 */
function sanitizeHistoryRow(row: Record<string, unknown>, roots: PathMappingRoots): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row }
  if (typeof out.cwd === 'string') {
    out.cwd = toPortablePath(out.cwd, roots)
  }
  if (typeof out.transcriptPath === 'string') {
    delete out.transcriptPath
  }
  if (out.payload && typeof out.payload === 'object' && !Array.isArray(out.payload)) {
    const payload = { ...(out.payload as Record<string, unknown>) }
    delete payload.providerReasoning
    if (payload.toolCall && typeof payload.toolCall === 'object' && !Array.isArray(payload.toolCall)) {
      const tc = { ...(payload.toolCall as Record<string, unknown>) }
      delete tc.thoughtSignature
      payload.toolCall = tc
    }
    out.payload = payload
  }
  // Drop storageBlobs reference pointing to removed providerReasoning if any
  if (out.storageBlobs && typeof out.storageBlobs === 'object' && !Array.isArray(out.storageBlobs)) {
    const sb = out.storageBlobs as { version?: number; tenant?: string; refs?: Array<{ path?: unknown[]; hash?: string; bytes?: number; codec?: string }> }
    if (Array.isArray(sb.refs)) {
      const filtered = sb.refs.filter(ref => {
        const p = ref.path
        if (!Array.isArray(p)) return false
        if (p[0] === 'providerReasoning' || (p[0] === 'payload' && p[1] === 'providerReasoning')) return false
        return true
      })
      if (filtered.length > 0) {
        out.storageBlobs = { ...sb, refs: filtered }
      } else {
        delete out.storageBlobs
      }
    }
  }
  return out
}

function collectStorageBlobRefs(row: Record<string, unknown>, outHashes: Set<string>): void {
  const sb = row.storageBlobs as { refs?: Array<{ hash?: string }> } | undefined
  if (!sb || !Array.isArray(sb.refs)) return
  for (const ref of sb.refs) {
    if (typeof ref?.hash === 'string' && /^[a-f0-9]{64}$/.test(ref.hash)) {
      outHashes.add(ref.hash)
    }
  }
}

function collectSubagentPayloadRefs(value: unknown, outRefs: Map<string, SubagentPayloadReference>): void {
  if (!value || typeof value !== 'object') return
  if (isSubagentPayloadReference(value)) {
    outRefs.set(value.hash, value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSubagentPayloadRefs(item, outRefs)
    return
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    collectSubagentPayloadRefs(v, outRefs)
  }
}

function tokenizeSubagentSnapshot(snapshot: Record<string, unknown>, roots: PathMappingRoots): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...snapshot }
  if (copy.continuation && typeof copy.continuation === 'object' && !Array.isArray(copy.continuation)) {
    const cont = { ...(copy.continuation as Record<string, unknown>) }
    if (typeof cont.cwd === 'string') cont.cwd = toPortablePath(cont.cwd, roots)
    if (typeof cont.projectRoot === 'string') cont.projectRoot = toPortablePath(cont.projectRoot, roots)
    if (Array.isArray(cont.workspacePaths)) {
      cont.workspacePaths = cont.workspacePaths.map(p => (typeof p === 'string' ? toPortablePath(p, roots) : p))
    }
    copy.continuation = cont
  }
  return copy
}

function tokenizeFinalResultItems(items: unknown, roots: PathMappingRoots): unknown {
  if (!Array.isArray(items)) return items
  return items.map(item => {
    if (!item || typeof item !== 'object') return item
    const rec = { ...(item as Record<string, unknown>) }
    if (typeof rec.path === 'string') {
      rec.path = toPortablePath(rec.path, roots)
    }
    return rec
  })
}

function tokenizeFinalResultObject(fr: unknown, roots: PathMappingRoots): unknown {
  if (!fr || typeof fr !== 'object' || Array.isArray(fr)) return fr
  const copy = { ...(fr as Record<string, unknown>) }
  if (Array.isArray(copy.items)) {
    copy.items = tokenizeFinalResultItems(copy.items, roots)
  }
  if (Array.isArray(copy.imageInputs)) {
    copy.imageInputs = tokenizeFinalResultItems(copy.imageInputs, roots)
  }
  return copy
}

async function discoverSubagentTree(
  db: Client,
  tenantId: string,
  rootSessionId: string,
): Promise<{
  runs: Array<Record<string, unknown>>
  childSessionIds: string[]
  runIds: string[]
}> {
  const allRuns: Array<Record<string, unknown>> = []
  const visitedSessions = new Set<string>([rootSessionId])
  const queue: string[] = [rootSessionId]
  const seenRunIds = new Set<string>()

  while (queue.length > 0) {
    const parentId = queue.shift()!
    const rows = await safeQueryRows(
      db,
      'subagent_runs',
      'SELECT * FROM subagent_runs WHERE tenant_id = ? AND parent_session_id = ? ORDER BY created_at ASC',
      [tenantId, parentId],
    )
    for (const row of rows) {
      const runId = String(row.run_id)
      const childSessionId = String(row.child_session_id)
      if (!seenRunIds.has(runId)) {
        seenRunIds.add(runId)
        allRuns.push(row)
      }
      if (childSessionId && !visitedSessions.has(childSessionId)) {
        visitedSessions.add(childSessionId)
        queue.push(childSessionId)
      }
    }
  }

  visitedSessions.delete(rootSessionId)
  return {
    runs: allRuns,
    childSessionIds: [...visitedSessions],
    runIds: [...seenRunIds],
  }
}

async function readSessionJsonlRows(
  paths: EngineStoragePaths,
  db: Client,
  tenantId: string,
  sessionId: string,
): Promise<{ rows: Array<Record<string, unknown>>; rawSize: number; fromSqliteFallback: boolean }> {
  const file = path.join(paths.sessionsDir, tenantId, `${sessionId}.jsonl`)
  if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
    const raw = await fs.promises.readFile(file, 'utf8')
    const rows: Array<Record<string, unknown>> = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        rows.push(JSON.parse(trimmed) as Record<string, unknown>)
      } catch {
        /* skip trailing partial line */
      }
    }
    return { rows, rawSize: Buffer.byteLength(raw, 'utf8'), fromSqliteFallback: false }
  }

  // Fallback for `HISTORY_BACKEND=sqlite` or legacy full-SQLite sessions
  const sqlRows = await safeQueryRows(
    db,
    'conversations',
    'SELECT * FROM conversations WHERE tenant_id = ? AND session_id = ? ORDER BY id ASC',
    [tenantId, sessionId],
  )
  if (!sqlRows.length) return { rows: [], rawSize: 0, fromSqliteFallback: false }

  const converted: Array<Record<string, unknown>> = []
  let prevUuid: string | null = null
  for (const r of sqlRows) {
    const uuid = String(r.message_id || randomUUID())
    const role = String(r.role)
    let metadata: Record<string, unknown> | undefined
    if (typeof r.metadata === 'string' && r.metadata) {
      try { metadata = JSON.parse(r.metadata) } catch { /* ignore */ }
    }
    let usage: Record<string, number> | undefined
    if (typeof r.token_usage === 'string' && r.token_usage) {
      try { usage = JSON.parse(r.token_usage) } catch { /* ignore */ }
    }
    let toolArgs: unknown
    if (typeof r.tool_args === 'string' && r.tool_args) {
      try { toolArgs = JSON.parse(r.tool_args) } catch { toolArgs = r.tool_args }
    }
    const payload: Record<string, unknown> = {
      id: uuid,
      role,
      content: r.content ?? '',
      createdAt: Number(r.created_at ?? Date.now()),
      ...(r.model_id ? { modelId: String(r.model_id) } : {}),
      ...(r.reasoning_content ? { reasoningContent: String(r.reasoning_content) } : {}),
      ...(r.tokens != null ? { tokens: Number(r.tokens) } : {}),
      ...(usage ? { usage } : {}),
      ...(metadata ? { metadata } : {}),
      ...(r.tool_call_id && role === 'tool' ? { toolCallId: String(r.tool_call_id), toolName: r.tool_name ? String(r.tool_name) : undefined } : {}),
      ...(r.tool_call_id && role === 'assistant' ? { toolCall: { id: String(r.tool_call_id), name: String(r.tool_call_name ?? ''), args: toolArgs ?? {} } } : {}),
    }
    converted.push({
      uuid,
      parentUuid: prevUuid,
      type: role,
      timestamp: new Date(Number(r.created_at ?? Date.now())).toISOString(),
      sessionId,
      tenantId,
      isSidechain: sessionId.startsWith('subagent-'),
      dbSeq: Number(r.id),
      ...(r.conversation_id ? { conversationId: String(r.conversation_id) } : {}),
      payload,
    })
    prevUuid = uuid
  }
  const rawSize = Buffer.byteLength(converted.map(c => JSON.stringify(c)).join('\n'), 'utf8')
  return { rows: converted, rawSize, fromSqliteFallback: true }
}

/**
 * Lightweight pre-export size estimator so desktop/CLI UIs can show exact sizes
 * before starting the archive build.
 */
export async function estimateSessionExport(
  tenantId: string,
  sessionId: string,
  options: Pick<ExportSessionOptions, 'excludePatterns' | 'includeSensitiveWorkspaceFiles'> = {},
): Promise<ExportEstimate> {
  assertSafeSessionSegment(tenantId, 'tenantId')
  assertSafeSessionSegment(sessionId, 'sessionId')

  const db = getDb()
  const paths = resolveEngineStoragePaths()
  const boundPath = workspaceManager.getBoundDirectory({ tenantId, sessionId })
  const mode: WorkspaceBundleMode = boundPath ? 'bound-project' : 'managed-scratch'
  const scratchDir = workspaceManager.getPath({ tenantId, sessionId })

  const history = await readSessionJsonlRows(paths, db, tenantId, sessionId)
  const subagents = await discoverSubagentTree(db, tenantId, sessionId)

  let contextBytes = history.rawSize
  const blobHashes = new Set<string>()
  for (const row of history.rows) collectStorageBlobRefs(row, blobHashes)

  for (const childId of subagents.childSessionIds) {
    const childHist = await readSessionJsonlRows(paths, db, tenantId, childId)
    contextBytes += childHist.rawSize
    for (const row of childHist.rows) collectStorageBlobRefs(row, blobHashes)
  }

  let casBytes = 0
  const tenantHash = sha256Hex(tenantId)
  for (const hash of blobHashes) {
    const file = path.join(paths.blobsDir, tenantHash, hash.slice(0, 2), `${hash}.gz`)
    try { casBytes += fs.statSync(file).size } catch { /* ignore */ }
  }

  const scratchScan = scanWorkspaceDirectory(scratchDir, {
    respectGitignore: false,
    includeSensitiveFiles: true,
    excludePatterns: ['*.lock', '*.tmp', '.ae/spill/**'],
  })

  let projectBytes = 0
  let projectFileCount = 0
  let excludedRules: string[] = []
  if (boundPath && fs.existsSync(boundPath)) {
    const projScan = scanWorkspaceDirectory(boundPath, {
      excludePatterns: options.excludePatterns,
      includeSensitiveFiles: options.includeSensitiveWorkspaceFiles,
    })
    projectBytes = projScan.totalBytes
    projectFileCount = projScan.fileCount
    excludedRules = projScan.excludedRules
  }

  const estimatedContextOnlyBytes = contextBytes + casBytes + scratchScan.totalBytes
  return {
    sessionId,
    mode,
    contextBytes,
    casBytes,
    scratchBytes: scratchScan.totalBytes,
    scratchFileCount: scratchScan.fileCount,
    projectBytes,
    projectFileCount,
    boundWorkspacePath: boundPath,
    excludedRules,
    estimatedContextOnlyBytes,
    estimatedWithWorkspaceBytes: estimatedContextOnlyBytes + projectBytes,
  }
}

/**
 * Export a complete portable `.aether-session` archive using strict allowlist collection.
 * Never exports API keys, secrets, tokens, global memory, private run requests, or runtime locks.
 */
export async function exportSessionBundle(
  tenantId: string,
  sessionId: string,
  options: ExportSessionOptions = {},
): Promise<ExportSessionResult> {
  const startedAt = Date.now()
  assertSafeSessionSegment(tenantId, 'tenantId')
  assertSafeSessionSegment(sessionId, 'sessionId')
  throwIfAborted(options.signal)

  const report = (phase: Parameters<NonNullable<ExportSessionOptions['onProgress']>>[0]['phase'], completed: number, total: number, message: string) => {
    options.onProgress?.({ phase, completed, total, message })
  }

  return await withSessionHistoryLock(tenantId, sessionId, async () => {
    report('scanning', 0, 10, '正在扫描会话与工作区状态…')
    const db = getDb()
    const paths = resolveEngineStoragePaths()
    const identity = getOrCreateNodeIdentity(paths.globalDir)
    const tenantHash = sha256Hex(tenantId)

    const boundPath = workspaceManager.getBoundDirectory({ tenantId, sessionId })
    const mode: WorkspaceBundleMode = boundPath ? 'bound-project' : 'managed-scratch'
    const scratchDir = workspaceManager.getPath({ tenantId, sessionId })

    // 1. Discover history & subagent tree
    const rootHistory = await readSessionJsonlRows(paths, db, tenantId, sessionId)
    const sessionRow = (await safeQueryRows(
      db,
      'sessions',
      'SELECT * FROM sessions WHERE tenant_id = ? AND session_id = ? LIMIT 1',
      [tenantId, sessionId],
    ))[0]
    const rootRuns = await rootRunStore.list(tenantId, sessionId).catch(() => [])
    const scratchExists = fs.existsSync(scratchDir) && fs.statSync(scratchDir).isDirectory()

    if (!rootHistory.rows.length && !sessionRow && !rootRuns.length && !boundPath && !scratchExists) {
      throw new PortabilityError('SESSION_NOT_FOUND', `未找到会话：${sessionId}`, 404)
    }

    const subagentTree = await discoverSubagentTree(db, tenantId, sessionId)
    const childScratchRoots = new Map<string, string>()
    for (const childId of subagentTree.childSessionIds) {
      childScratchRoots.set(childId, workspaceManager.getPath({ tenantId, sessionId: childId }))
    }

    const mappingRoots: PathMappingRoots = {
      workspaceRoot: boundPath,
      scratchRoot: scratchDir,
      childScratchRoots,
    }

    throwIfAborted(options.signal)
    report('collecting', 2, 10, '正在收集对话上下文、子代理树与结构化元数据…')

    const entries: BundleEntry[] = []
    const filesSha256: Record<string, string> = {}
    const casSeen = new Set<string>()

    const addTextEntry = (name: string, text: string) => {
      const data = strToU8(text)
      filesSha256[name] = sha256Hex(data)
      entries.push({ name, data, store: false })
    }

    const addJsonEntry = (name: string, value: unknown) => {
      addTextEntry(name, JSON.stringify(value, null, 2) + '\n')
    }

    const addCasEntry = (hash: string, data: Uint8Array, gzipped: boolean) => {
      const suffix = gzipped ? '.gz' : ''
      const key = `${hash}${suffix}`
      if (casSeen.has(key)) return
      casSeen.add(key)
      const entryName = `cas/sha256/${hash.slice(0, 2)}/${key}`
      entries.push({ name: entryName, data, store: true })
    }

    // 2. Collect root history (sanitized & tokenized)
    const historyBlobHashes = new Set<string>()
    let maxDbSeq = 0
    let createdAt = Number(sessionRow?.created_at ?? 0) * 1000 || Date.now()
    let updatedAt = createdAt
    let lastModelId: string | undefined
    const turnIds = new Set<string>()
    let messageCount = 0

    const sanitizedRootRows = rootHistory.rows.map(row => {
      const clean = sanitizeHistoryRow(row, mappingRoots)
      collectStorageBlobRefs(clean, historyBlobHashes)
      const seq = Number(clean.dbSeq ?? 0)
      if (seq > maxDbSeq) maxDbSeq = seq
      const ts = typeof clean.timestamp === 'string' ? Date.parse(clean.timestamp) : NaN
      if (Number.isFinite(ts)) {
        if (ts < createdAt) createdAt = ts
        if (ts > updatedAt) updatedAt = ts
      }
      if (typeof clean.conversationId === 'string' && clean.conversationId) {
        turnIds.add(clean.conversationId)
      }
      if (clean.type === 'user' || clean.type === 'assistant' || clean.type === 'tool' || clean.type === 'system') {
        messageCount += 1
        const p = clean.payload as Record<string, unknown> | undefined
        if (typeof p?.modelId === 'string' && p.modelId) lastModelId = p.modelId
      }
      return clean
    })

    const rootHistoryJsonl = sanitizedRootRows.map(r => JSON.stringify(r)).join('\n') + (sanitizedRootRows.length ? '\n' : '')
    addTextEntry('engine/history.jsonl', rootHistoryJsonl)

    // 3. Visual log (optional)
    const visualFile = path.join(paths.visualLogDir, `${visualScope({ tenantId, sessionId })}.jsonl`)
    if (fs.existsSync(visualFile) && fs.lstatSync(visualFile).isFile()) {
      const visualRaw = await fs.promises.readFile(visualFile, 'utf8')
      if (visualRaw.trim()) addTextEntry('engine/visual-log.jsonl', visualRaw)
    }

    // 4. Session metadata (allowlisted)
    const toolkits = await getSessionToolkits(tenantId, sessionId).catch(() => [])
    const forkOrigin = await forkLineageStore.getOrigin(tenantId, sessionId).catch(() => null)
    const securityMode = getExplicitSecurityMode(tenantId, sessionId)

    let sessionMetadata: Record<string, unknown> | null = null
    if (typeof sessionRow?.metadata === 'string' && sessionRow.metadata) {
      try { sessionMetadata = JSON.parse(sessionRow.metadata) } catch { /* ignore */ }
    }

    // Session memory settings (never global preferences!)
    let memorySessionSettings: Record<string, unknown> | null = null
    const memDb = peekMemoryDb()
    if (memDb) {
      const prefRows = await safeQueryRows(
        memDb,
        'memory_session_preferences',
        'SELECT * FROM memory_session_preferences WHERE tenant_id = ? AND session_id = ? LIMIT 1',
        [tenantId, sessionId],
      )
      const settingRows = await safeQueryRows(
        memDb,
        'memory_session_settings',
        'SELECT * FROM memory_session_settings WHERE tenant_id = ? AND session_id = ? LIMIT 1',
        [tenantId, sessionId],
      )
      if (prefRows.length || settingRows.length) {
        memorySessionSettings = {
          preference: prefRows[0] ?? null,
          setting: settingRows[0] ?? null,
        }
      }
    }

    addJsonEntry('engine/session.json', {
      sessionId,
      agentId: sessionRow?.agent_id == null ? null : String(sessionRow.agent_id),
      metadata: sessionMetadata,
      createdAt: sessionRow?.created_at ?? Math.floor(createdAt / 1000),
      toolkits,
      forkOrigin,
      securityMode: securityMode ?? null,
      memorySessionSettings,
    })

    // 5. Public Root Runs (private `request` already stripped by `rootRunStore.list()`)
    const sanitizedRuns = rootRuns.map(run => ({
      ...run,
      // Imported historical runs are never live in the destination process.
      status: run.status === 'running' || run.status === 'waiting' ? 'interrupted' : run.status,
      pending: [],
    }))
    addJsonEntry('engine/root-runs.json', sanitizedRuns)

    // 6. Task Plans & Todos
    const todos = await safeQueryRows(
      db,
      'todos',
      'SELECT * FROM todos WHERE tenant_id = ? AND session_id = ? ORDER BY created_at ASC',
      [tenantId, sessionId],
    )
    const taskPlans = await safeQueryRows(
      db,
      'task_plans',
      'SELECT * FROM task_plans WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId],
    )
    const taskPlanItems = await safeQueryRows(
      db,
      'task_plan_items',
      'SELECT * FROM task_plan_items WHERE tenant_id = ? AND session_id = ? ORDER BY position ASC',
      [tenantId, sessionId],
    )
    const wakeConditions = await safeQueryRows(
      db,
      'task_plan_wake_conditions',
      'SELECT * FROM task_plan_wake_conditions WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId],
    )
    const hasPlan = todos.length > 0 || taskPlans.length > 0 || taskPlanItems.length > 0
    if (hasPlan) {
      addJsonEntry('engine/plan.json', { todos, taskPlans, taskPlanItems, wakeConditions })
    }

    throwIfAborted(options.signal)
    report('collecting', 4, 10, '正在收集子代理树、交付物与媒体资产…')

    // 7. Subagent Tree + Child JSONLs + Subagent Payloads CAS
    const subagentPayloadRefs = new Map<string, SubagentPayloadReference>()
    const subagentRunsClean = subagentTree.runs.map(row => {
      let parsedSnapshot: Record<string, unknown> = {}
      if (typeof row.snapshot === 'string') {
        try { parsedSnapshot = JSON.parse(row.snapshot) } catch { /* ignore */ }
      }
      collectSubagentPayloadRefs(parsedSnapshot, subagentPayloadRefs)
      const tokenized = tokenizeSubagentSnapshot(parsedSnapshot, mappingRoots)
      return {
        ...row,
        status: row.status === 'running' || row.status === 'queued' ? 'interrupted' : row.status,
        snapshot: JSON.stringify(tokenized),
      }
    })

    const subagentRecords: Array<Record<string, unknown>> = []
    const subagentDelegatedInputs: Array<Record<string, unknown>> = []
    const subagentCheckpoints: Array<Record<string, unknown>> = []
    const subagentTools: Array<Record<string, unknown>> = []
    const subagentToolVersions: Array<Record<string, unknown>> = []
    const subagentEvents: Array<Record<string, unknown>> = []

    for (const runId of subagentTree.runIds) {
      const recs = await safeQueryRows(db, 'subagent_records', 'SELECT * FROM subagent_records WHERE tenant_id = ? AND run_id = ?', [tenantId, runId])
      for (const r of recs) {
        if (typeof r.record === 'string') {
          try {
            const parsed = JSON.parse(r.record)
            collectSubagentPayloadRefs(parsed, subagentPayloadRefs)
            subagentRecords.push({ ...r, record: JSON.stringify(tokenizeSubagentSnapshot(parsed, mappingRoots)) })
            continue
          } catch { /* ignore */ }
        }
        subagentRecords.push(r)
      }
      const inputs = await safeQueryRows(db, 'subagent_delegated_inputs', 'SELECT * FROM subagent_delegated_inputs WHERE tenant_id = ? AND run_id = ?', [tenantId, runId])
      for (const i of inputs) {
        if (typeof i.anchor === 'string') { try { collectSubagentPayloadRefs(JSON.parse(i.anchor), subagentPayloadRefs) } catch { /* ignore */ } }
        subagentDelegatedInputs.push(i)
      }
      const cps = await safeQueryRows(db, 'subagent_checkpoints', 'SELECT * FROM subagent_checkpoints WHERE tenant_id = ? AND run_id = ? ORDER BY seq ASC', [tenantId, runId])
      subagentCheckpoints.push(...cps)
      const tools = await safeQueryRows(db, 'subagent_tools', 'SELECT * FROM subagent_tools WHERE tenant_id = ? AND run_id = ? ORDER BY ordinal ASC', [tenantId, runId])
      for (const t of tools) {
        if (typeof t.summary === 'string') { try { collectSubagentPayloadRefs(JSON.parse(t.summary), subagentPayloadRefs) } catch { /* ignore */ } }
        subagentTools.push(t)
      }
      const toolVers = await safeQueryRows(db, 'subagent_tool_versions', 'SELECT * FROM subagent_tool_versions WHERE tenant_id = ? AND run_id = ? ORDER BY ordinal ASC, seq ASC', [tenantId, runId])
      for (const tv of toolVers) {
        if (typeof tv.detail === 'string') { try { collectSubagentPayloadRefs(JSON.parse(tv.detail), subagentPayloadRefs) } catch { /* ignore */ } }
        subagentToolVersions.push(tv)
      }
      const evs = await safeQueryRows(db, 'subagent_events', 'SELECT * FROM subagent_events WHERE tenant_id = ? AND run_id = ? ORDER BY seq ASC', [tenantId, runId])
      for (const ev of evs) {
        if (typeof ev.event === 'string') { try { collectSubagentPayloadRefs(JSON.parse(ev.event), subagentPayloadRefs) } catch { /* ignore */ } }
        subagentEvents.push(ev)
      }
    }

    const hasSubagents = subagentRunsClean.length > 0 || subagentTree.childSessionIds.length > 0
    if (hasSubagents) {
      addJsonEntry('engine/subagents/tree.json', {
        childSessionIds: subagentTree.childSessionIds,
        runs: subagentRunsClean,
        records: subagentRecords,
        delegatedInputs: subagentDelegatedInputs,
        checkpoints: subagentCheckpoints,
        tools: subagentTools,
        toolVersions: subagentToolVersions,
        events: subagentEvents,
      })

      for (const childId of subagentTree.childSessionIds) {
        const childHist = await readSessionJsonlRows(paths, db, tenantId, childId)
        const childClean = childHist.rows.map(row => {
          const c = sanitizeHistoryRow(row, mappingRoots)
          collectStorageBlobRefs(c, historyBlobHashes)
          return c
        })
        if (childClean.length > 0) {
          addTextEntry(
            `engine/subagents/sessions/${childId}.jsonl`,
            childClean.map(r => JSON.stringify(r)).join('\n') + '\n',
          )
        }
      }
    }

    // Copy history gzip blobs directly into CAS (zero decompression!)
    for (const hash of historyBlobHashes) {
      const file = path.join(paths.blobsDir, tenantHash, hash.slice(0, 2), `${hash}.gz`)
      if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
        addCasEntry(hash, await fs.promises.readFile(file), true)
      }
    }

    // Copy subagent payload gzip blobs directly into CAS (zero decompression!)
    const payloadsDir = await resolveSubagentPayloadsDir(db)
    if (payloadsDir && subagentPayloadRefs.size > 0) {
      for (const ref of subagentPayloadRefs.values()) {
        const file = path.join(payloadsDir, ref.tenantHash, ref.hash.slice(0, 2), `${ref.hash}.gz`)
        if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
          addCasEntry(ref.hash, await fs.promises.readFile(file), true)
        }
      }
    }

    // 8. Deliverables (final_result_manifests + child_artifact_manifests + generated_image_batches + result-assets)
    const resultHashes = new Set<string>()
    const collectItemHashes = (items: unknown) => {
      if (!Array.isArray(items)) return
      for (const item of items) {
        const h = (item as { sha256?: unknown })?.sha256
        if (typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)) resultHashes.add(h)
      }
    }

    const finalManifests = (await safeQueryRows(
      db,
      'final_result_manifests',
      'SELECT * FROM final_result_manifests WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId],
    )).map(row => {
      let items: unknown = []
      let finalResult: unknown = null
      if (typeof row.items === 'string') { try { items = JSON.parse(row.items) } catch { /* ignore */ } }
      if (typeof row.final_result === 'string') { try { finalResult = JSON.parse(row.final_result) } catch { /* ignore */ } }
      collectItemHashes(items)
      if (finalResult && typeof finalResult === 'object') {
        collectItemHashes((finalResult as { items?: unknown }).items)
        collectItemHashes((finalResult as { imageInputs?: unknown }).imageInputs)
      }
      return {
        ...row,
        items: JSON.stringify(tokenizeFinalResultItems(items, mappingRoots)),
        final_result: finalResult ? JSON.stringify(tokenizeFinalResultObject(finalResult, mappingRoots)) : null,
      }
    })

    const childManifests = (await safeQueryRows(
      db,
      'child_artifact_manifests',
      'SELECT * FROM child_artifact_manifests WHERE tenant_id = ? AND parent_session_id = ?',
      [tenantId, sessionId],
    )).map(row => {
      let items: unknown = []
      if (typeof row.items === 'string') { try { items = JSON.parse(row.items) } catch { /* ignore */ } }
      collectItemHashes(items)
      return { ...row, items: JSON.stringify(tokenizeFinalResultItems(items, mappingRoots)) }
    })

    const imageBatches = (await safeQueryRows(
      db,
      'generated_image_batches',
      'SELECT * FROM generated_image_batches WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId],
    )).map(row => {
      let fr: unknown = null
      if (typeof row.final_result === 'string') { try { fr = JSON.parse(row.final_result) } catch { /* ignore */ } }
      if (fr && typeof fr === 'object') {
        collectItemHashes((fr as { items?: unknown }).items)
        collectItemHashes((fr as { imageInputs?: unknown }).imageInputs)
      }
      return { ...row, final_result: fr ? JSON.stringify(tokenizeFinalResultObject(fr, mappingRoots)) : row.final_result }
    })

    const generatedMediaItems = await safeQueryRows(
      db,
      'generated_media_items',
      'SELECT * FROM generated_media_items WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId],
    )
    const resultAssetSources = await safeQueryRows(
      db,
      'result_asset_sources',
      'SELECT * FROM result_asset_sources WHERE tenant_id = ? AND session_id = ?',
      [tenantId, sessionId],
    )

    const hasDeliverables = finalManifests.length > 0 || childManifests.length > 0 || imageBatches.length > 0
    if (hasDeliverables) {
      addJsonEntry('engine/deliverables.json', {
        finalManifests,
        childManifests,
        imageBatches,
        generatedMediaItems,
        resultAssetSources,
      })
      for (const hash of resultHashes) {
        const assetFile = path.join(paths.resultAssetsDir, tenantHash, hash.slice(0, 2), hash)
        if (fs.existsSync(assetFile) && fs.lstatSync(assetFile).isFile()) {
          addCasEntry(hash, await fs.promises.readFile(assetFile), false)
        }
      }
    }

    // 9. Media Assets
    const mediaRows = await safeQueryRows(
      db,
      'session_media_assets',
      'SELECT * FROM session_media_assets WHERE tenant_id = ? AND session_id = ? ORDER BY created_at ASC',
      [tenantId, sessionId],
    )
    const hasMedia = mediaRows.length > 0
    if (hasMedia) {
      addJsonEntry('engine/media.json', mediaRows)
      for (const row of mediaRows) {
        const hash = String(row.sha256 ?? '')
        if (!/^[a-f0-9]{64}$/.test(hash)) continue
        const blob = path.join(paths.mediaAssetsDir, 'blobs', hash.slice(0, 2), hash)
        if (fs.existsSync(blob) && fs.lstatSync(blob).isFile()) {
          addCasEntry(hash, await fs.promises.readFile(blob), false)
        }
      }
    }

    // 10. File Changes & Snapshots (optional, default true)
    let hasChanges = false
    if (options.includeChanges !== false) {
      const changeSnapshotRefs = new Set<string>()
      const fileChanges = (await safeQueryRows(
        db,
        'file_changes',
        'SELECT * FROM file_changes WHERE tenant_id = ? AND session_id = ? ORDER BY seq ASC',
        [tenantId, sessionId],
      )).map(row => {
        const oldRef = typeof row.old_snapshot_ref === 'string' ? row.old_snapshot_ref : undefined
        const newRef = typeof row.new_snapshot_ref === 'string' ? row.new_snapshot_ref : undefined
        if (oldRef) changeSnapshotRefs.add(oldRef)
        if (newRef) changeSnapshotRefs.add(newRef)
        let createdDirs: unknown = row.created_directories
        if (typeof createdDirs === 'string' && createdDirs) {
          try {
            const parsed = JSON.parse(createdDirs)
            if (Array.isArray(parsed)) {
              createdDirs = JSON.stringify(parsed.map(d => (
                d && typeof d === 'object' && typeof (d as { path?: unknown }).path === 'string'
                  ? { ...(d as Record<string, unknown>), path: toPortablePath((d as { path: string }).path, mappingRoots) }
                  : d
              )))
            }
          } catch { /* ignore */ }
        }
        return {
          ...row,
          path: typeof row.path === 'string' ? toPortablePath(row.path, mappingRoots) : row.path,
          created_directories: createdDirs,
        }
      })

      const dirChanges = (await safeQueryRows(
        db,
        'created_directory_changes',
        'SELECT * FROM created_directory_changes WHERE tenant_id = ? AND session_id = ? ORDER BY seq ASC',
        [tenantId, sessionId],
      )).map(row => ({
        ...row,
        path: typeof row.path === 'string' ? toPortablePath(row.path, mappingRoots) : row.path,
      }))

      if (fileChanges.length > 0 || dirChanges.length > 0) {
        hasChanges = true
        const snapshotRefToHash: Record<string, string> = {}
        for (const ref of changeSnapshotRefs) {
          if (!/^[a-zA-Z0-9:_-]+\.bin$/.test(ref)) continue
          const file = path.join(paths.changeSnapshotsDir, ref)
          if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
            const bytes = await fs.promises.readFile(file)
            const hash = sha256Hex(bytes)
            snapshotRefToHash[ref] = hash
            addCasEntry(hash, bytes, false)
          }
        }
        addJsonEntry('engine/changes.json', { fileChanges, dirChanges, snapshotRefToHash })
      }
    }

    // 11. Session-scoped memory ONLY (strictly `scope = 'session'`, never `scope = 'global'`)
    let hasSessionMemory = false
    if (options.includeSessionMemory !== false && memDb) {
      const memNodes = await safeQueryRows(
        memDb,
        'memory_nodes',
        "SELECT * FROM memory_nodes WHERE tenant_id = ? AND scope = 'session' AND session_id = ?",
        [tenantId, sessionId],
      )
      if (memNodes.length > 0) {
        const nodeIds = new Set(memNodes.map(n => String(n.id)))
        const allEdges = await safeQueryRows(
          memDb,
          'memory_edges',
          'SELECT * FROM memory_edges WHERE tenant_id = ?',
          [tenantId],
        )
        const memEdges = allEdges.filter(e => nodeIds.has(String(e.source_id)) && nodeIds.has(String(e.target_id)))
        hasSessionMemory = true
        addJsonEntry('engine/memory-session.json', { nodes: memNodes, edges: memEdges })
      }
    }

    throwIfAborted(options.signal)
    report('packing', 6, 10, '正在打包工作区与附件内容…')

    // 12. Workspace: Scratch (always includes attachments when includeScratch !== false)
    const includeScratch = options.includeScratch !== false
    let scratchFileCount = 0
    let scratchTotalBytes = 0
    const maxWorkspaceBytes = options.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES

    if (includeScratch && scratchExists) {
      const scratchScan = scanWorkspaceDirectory(scratchDir, {
        respectGitignore: false,
        includeSensitiveFiles: true,
        excludePatterns: ['*.lock', '*.tmp', '.ae/spill/**'],
      })
      if (scratchScan.totalBytes > maxWorkspaceBytes) {
        throw new PortabilityError('QUOTA_EXCEEDED', `会话私有工作区大小超出限制（${Math.round(maxWorkspaceBytes / (1024 * 1024))} MiB）。`, 413)
      }
      for (const f of scratchScan.files) {
        throwIfAborted(options.signal)
        const bytes = await fs.promises.readFile(f.absolutePath)
        const entryName = `workspace/scratch/${f.relativePosixPath}`
        filesSha256[entryName] = sha256Hex(bytes)
        entries.push({ name: entryName, data: bytes, store: isAlreadyCompressedExt(f.relativePosixPath) })
        scratchFileCount += 1
        scratchTotalBytes += bytes.byteLength
      }
      // Also pack child subagent scratch dirs if present
      for (const [childId, childDir] of childScratchRoots.entries()) {
        if (!fs.existsSync(childDir) || !fs.statSync(childDir).isDirectory()) continue
        const childScan = scanWorkspaceDirectory(childDir, {
          respectGitignore: false,
          includeSensitiveFiles: true,
          excludePatterns: ['*.lock', '*.tmp', '.ae/spill/**'],
        })
        for (const f of childScan.files) {
          throwIfAborted(options.signal)
          const bytes = await fs.promises.readFile(f.absolutePath)
          const entryName = `workspace/subagent-scratch/${childId}/${f.relativePosixPath}`
          filesSha256[entryName] = sha256Hex(bytes)
          entries.push({ name: entryName, data: bytes, store: isAlreadyCompressedExt(f.relativePosixPath) })
          scratchFileCount += 1
          scratchTotalBytes += bytes.byteLength
        }
      }
    }

    // 13. Workspace: Bound Project Reference (always recorded for L1 zero-copy!) + optional physical files
    let workspaceReference = undefined
    let projectFileCount = 0
    let projectTotalBytes = 0
    const includeWorkspace = Boolean(options.includeWorkspace && boundPath)

    if (boundPath && fs.existsSync(boundPath) && fs.statSync(boundPath).isDirectory()) {
      const projScan = scanWorkspaceDirectory(boundPath, {
        excludePatterns: options.excludePatterns,
        includeSensitiveFiles: options.includeSensitiveWorkspaceFiles,
      })
      workspaceReference = buildWorkspaceReference(boundPath, projScan)

      if (includeWorkspace) {
        if (projScan.totalBytes > maxWorkspaceBytes) {
          throw new PortabilityError('QUOTA_EXCEEDED', `项目工作区文件总大小超出限制（${Math.round(maxWorkspaceBytes / (1024 * 1024))} MiB）。`, 413)
        }
        for (const f of projScan.files) {
          throwIfAborted(options.signal)
          const bytes = await fs.promises.readFile(f.absolutePath)
          const entryName = `workspace/project/${f.relativePosixPath}`
          filesSha256[entryName] = sha256Hex(bytes)
          entries.push({ name: entryName, data: bytes, store: isAlreadyCompressedExt(f.relativePosixPath) })
          projectFileCount += 1
          projectTotalBytes += bytes.byteLength
        }
      }
    }

    // 14. Optional Client Shell Metadata
    const hasClientMeta = Boolean(options.clientMeta && Object.keys(options.clientMeta).length > 0)
    if (hasClientMeta) {
      addJsonEntry('client/meta.json', options.clientMeta)
    }

    // 15. Build Manifest & Pack ZIP
    report('packing', 9, 10, '正在生成校验清单并写入会话包…')
    const contentHash = `sha256:${sha256Hex(rootHistoryJsonl)}`
    const manifest: SessionBundleManifest = {
      format: BUNDLE_FORMAT,
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      bundleId: randomUUID(),
      exportedAt: Date.now(),
      source: {
        engineVersion: ENGINE_VERSION,
        ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
        platform: process.platform,
        machineFingerprint: identity.machineFingerprint,
        nodeId: identity.nodeId,
      },
      session: {
        sessionId,
        ...(options.title ? { title: options.title } : {}),
        mode,
        agentId: sessionRow?.agent_id == null ? null : String(sessionRow.agent_id),
        ...(lastModelId ? { modelId: lastModelId } : {}),
        createdAt,
        updatedAt,
        turnCount: turnIds.size,
        messageCount,
        subagentCount: subagentTree.runs.length,
        revision: {
          historyDbSeq: maxDbSeq,
          contentHash,
          lamportSeq: maxDbSeq,
        },
      },
      workspace: {
        mode,
        included: includeWorkspace,
        scratchIncluded: includeScratch && scratchFileCount > 0,
        ...(workspaceReference ? { reference: workspaceReference } : {}),
        scratchFileCount,
        scratchTotalBytes,
        projectFileCount,
        projectTotalBytes,
      },
      includes: {
        subagents: hasSubagents,
        plan: hasPlan,
        deliverables: hasDeliverables,
        media: hasMedia,
        changes: hasChanges,
        sessionMemory: hasSessionMemory,
        clientMeta: hasClientMeta,
      },
      security: {
        sanitized: true,
        encrypted: Boolean(options.passphrase),
        payloadCipher: options.passphrase ? 'aes-256-gcm' : null,
      },
      integrity: {
        casCount: casSeen.size,
        filesSha256,
      },
    }

    const archiveBytes = buildBundleArchiveBytes(manifest, entries, options.passphrase)

    if (options.outputPath) {
      const resolvedOut = path.resolve(options.outputPath)
      await writeFileAtomic(resolvedOut, archiveBytes)
      report('done', 10, 10, '会话导出完成。')
      return {
        manifest,
        outputPath: resolvedOut,
        bundleBytes: archiveBytes.byteLength,
        durationMs: Date.now() - startedAt,
      }
    }

    report('done', 10, 10, '会话导出完成。')
    return {
      manifest,
      buffer: archiveBytes,
      bundleBytes: archiveBytes.byteLength,
      durationMs: Date.now() - startedAt,
    }
  })
}

const COMPRESSED_EXTS = new Set([
  '.gz', '.zip', '.zst', '.br', '.7z', '.rar', '.xz',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif',
  '.mp4', '.mov', '.webm', '.mp3', '.m4a', '.aac', '.ogg', '.flac',
  '.pdf', '.docx', '.xlsx', '.pptx',
])

function isAlreadyCompressedExt(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase()
  return COMPRESSED_EXTS.has(ext)
}
