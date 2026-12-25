import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { getDb } from '../storage/sqlite/db.js'
import { workspaceManager } from '../workspace/index.js'
import { safeQueryRows } from '../portability/db-helpers.js'
import { isSafeSessionSegment, resolveEngineStoragePaths, sha256Hex } from '../portability/storage-paths.js'
import { normalizeGitRemote, readGitMetadataFast } from '../portability/workspace-fingerprint.js'
import type {
  CatalogDiffEntry,
  CatalogDiffStatus,
  CatalogDiffSummary,
  MeshSessionCatalogItem,
  WorkspaceAffinityKind,
} from './types.js'

function isChildSubagentSessionId(sessionId: string): boolean {
  return sessionId.startsWith('subagent-')
}

interface HistoryFileSummary {
  maxDbSeq: number
  messageCount: number
  turnCount: number
  createdAt: number
  updatedAt: number
  firstUserText?: string
  lastModelId?: string
  contentHash: string
}

const HISTORY_SUMMARY_CACHE_MAX = 4096
const historySummaryCache = new Map<string, { mtimeMs: number; size: number; summary: HistoryFileSummary }>()

function extractPayloadText(payload: Record<string, unknown> | undefined): string {
  if (!payload) return ''
  if (typeof payload.content === 'string') return payload.content
  if (typeof payload.text === 'string') return payload.text
  if (Array.isArray(payload.content)) {
    for (const part of payload.content) {
      if (typeof part === 'string' && part.trim()) return part
      if (part && typeof part === 'object') {
        const rec = part as Record<string, unknown>
        if (typeof rec.text === 'string' && rec.text.trim()) return rec.text
        if (typeof rec.content === 'string' && rec.content.trim()) return rec.content
      }
    }
  }
  return ''
}

async function summarizeHistoryFileAsync(filePath: string): Promise<HistoryFileSummary> {
  let stat: fs.Stats
  try {
    stat = await fs.promises.stat(filePath)
    if (!stat.isFile()) {
      return { maxDbSeq: 0, messageCount: 0, turnCount: 0, createdAt: 0, updatedAt: 0, contentHash: sha256Hex('') }
    }
  } catch {
    historySummaryCache.delete(filePath)
    return { maxDbSeq: 0, messageCount: 0, turnCount: 0, createdAt: 0, updatedAt: 0, contentHash: sha256Hex('') }
  }

  const cached = historySummaryCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    // Refresh LRU recency
    historySummaryCache.delete(filePath)
    historySummaryCache.set(filePath, cached)
    return cached.summary
  }

  let maxDbSeq = 0
  let messageCount = 0
  let createdAt = Number.POSITIVE_INFINITY
  let updatedAt = 0
  let firstUserText: string | undefined
  let lastModelId: string | undefined
  const turns = new Set<string>()
  const hashParts: string[] = []

  const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (!line) continue
      try {
        const row = JSON.parse(line) as Record<string, unknown>
        const seq = Number(row.dbSeq ?? 0)
        if (seq > maxDbSeq) maxDbSeq = seq
        const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
        if (Number.isFinite(ts)) {
          if (ts < createdAt) createdAt = ts
          if (ts > updatedAt) updatedAt = ts
        }
        if (typeof row.conversationId === 'string' && row.conversationId) {
          turns.add(row.conversationId)
        }
        const type = String(row.type ?? '')
        if (type === 'user' || type === 'assistant' || type === 'tool' || type === 'system') {
          messageCount += 1
          const payload = row.payload as Record<string, unknown> | undefined
          if (typeof payload?.modelId === 'string' && payload.modelId) {
            lastModelId = payload.modelId
          }
          if (type === 'user' && !firstUserText) {
            const text = extractPayloadText(payload)
            if (text.trim()) {
              firstUserText = text.trim().replace(/\s+/g, ' ').slice(0, 64)
            }
          }
        }
        hashParts.push(`${row.id ?? ''}:${seq}:${type}:${row.timestamp ?? ''}`)
      } catch {
        /* tolerate malformed trailing line */
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  const fallbackTs = Math.floor(stat.mtimeMs)
  const summary: HistoryFileSummary = {
    maxDbSeq,
    messageCount,
    turnCount: turns.size,
    createdAt: Number.isFinite(createdAt) ? createdAt : fallbackTs,
    updatedAt: updatedAt || fallbackTs,
    firstUserText,
    lastModelId,
    contentHash: sha256Hex(hashParts.join('\n')),
  }

  if (historySummaryCache.size >= HISTORY_SUMMARY_CACHE_MAX) {
    const oldestKey = historySummaryCache.keys().next().value
    if (oldestKey !== undefined) historySummaryCache.delete(oldestKey)
  }
  historySummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, summary })
  return summary
}

export async function buildLocalSessionCatalog(tenantId = 'default'): Promise<MeshSessionCatalogItem[]> {
  const paths = resolveEngineStoragePaths()
  const db = getDb()

  const [sessionRows, runningRows, subagentRows, sqliteConvRows] = await Promise.all([
    safeQueryRows(
      db,
      'sessions',
      'SELECT session_id, agent_id, metadata, created_at FROM sessions WHERE tenant_id = ?',
      [tenantId],
    ),
    safeQueryRows(
      db,
      'root_runs',
      "SELECT DISTINCT session_id FROM root_runs WHERE tenant_id = ? AND state LIKE '%\"status\":\"running\"%'",
      [tenantId],
    ),
    safeQueryRows(
      db,
      'subagent_runs',
      'SELECT parent_session_id, COUNT(*) AS cnt FROM subagent_runs WHERE tenant_id = ? GROUP BY parent_session_id',
      [tenantId],
    ),
    safeQueryRows(
      db,
      'conversations',
      'SELECT session_id, COUNT(*) AS cnt, MIN(created_at) AS min_ts, MAX(created_at) AS max_ts FROM conversations WHERE tenant_id = ? GROUP BY session_id',
      [tenantId],
    ),
  ])

  const runningSet = new Set(runningRows.map(r => String(r.session_id)))
  const subagentCounts = new Map<string, number>()
  for (const r of subagentRows) {
    subagentCounts.set(String(r.parent_session_id), Number(r.cnt ?? 0))
  }
  const sqliteConvMap = new Map<string, { count: number; minTs: number; maxTs: number }>()
  for (const r of sqliteConvRows) {
    const id = String(r.session_id ?? '')
    if (!id || !isSafeSessionSegment(id) || isChildSubagentSessionId(id)) continue
    sqliteConvMap.set(id, {
      count: Number(r.cnt ?? 0),
      minTs: Number(r.min_ts ?? 0),
      maxTs: Number(r.max_ts ?? 0),
    })
  }

  const sessionRowMap = new Map<string, Record<string, unknown>>()
  const candidateIds = new Set<string>()
  for (const row of sessionRows) {
    const id = String(row.session_id ?? '')
    if (!id || !isSafeSessionSegment(id) || isChildSubagentSessionId(id)) continue
    sessionRowMap.set(id, row)
    candidateIds.add(id)
  }
  for (const id of sqliteConvMap.keys()) {
    candidateIds.add(id)
  }

  const tenantHistoryDir = path.join(paths.sessionsDir, tenantId)
  try {
    const dirEntries = await fs.promises.readdir(tenantHistoryDir, { withFileTypes: true })
    for (const entry of dirEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const id = entry.name.slice(0, -'.jsonl'.length)
      if (!id || !isSafeSessionSegment(id) || isChildSubagentSessionId(id)) continue
      candidateIds.add(id)
    }
  } catch {
    /* tenant history dir may not exist yet */
  }

  const gitMetaCache = new Map<string, { gitRemote?: string; gitHeadCommit?: string }>()
  const readGitCached = (dir: string) => {
    const hit = gitMetaCache.get(dir)
    if (hit) return hit
    const meta = readGitMetadataFast(dir)
    gitMetaCache.set(dir, meta)
    return meta
  }

  const ids = Array.from(candidateIds)
  const items: MeshSessionCatalogItem[] = []
  const BATCH_SIZE = 12

  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const batch = ids.slice(offset, offset + BATCH_SIZE)
    const summaries = await Promise.all(
      batch.map(sessionId => summarizeHistoryFileAsync(path.join(tenantHistoryDir, `${sessionId}.jsonl`))),
    )
    for (let i = 0; i < batch.length; i++) {
      const sessionId = batch[i]
      const row = sessionRowMap.get(sessionId)
      const sqliteConv = sqliteConvMap.get(sessionId)
      const summary = summaries[i]
      const effectiveMessageCount = summary.messageCount > 0 ? summary.messageCount : (sqliteConv?.count ?? 0)
      if (!row && effectiveMessageCount === 0) continue

      let metaTitle: string | undefined
      if (typeof row?.metadata === 'string' && row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata) as Record<string, unknown>
          if (typeof parsed.title === 'string' && parsed.title.trim()) {
            metaTitle = parsed.title.trim().slice(0, 80)
          }
        } catch {
          /* ignore */
        }
      }

      const boundPath = workspaceManager.getBoundDirectory({ tenantId, sessionId })
      const mode = boundPath ? 'bound-project' : 'managed-scratch'
      let workspaceInfo: MeshSessionCatalogItem['workspace']
      if (boundPath && fs.existsSync(boundPath)) {
        const git = readGitCached(boundPath)
        workspaceInfo = {
          mode: 'bound-project',
          originalPath: boundPath,
          normalizedName: path.basename(boundPath) || 'workspace',
          ...(git.gitRemote ? { gitRemote: git.gitRemote } : {}),
          ...(git.gitHeadCommit ? { gitHeadCommit: git.gitHeadCommit } : {}),
          fileCount: 0,
          totalBytes: 0,
        }
      } else if (boundPath) {
        workspaceInfo = {
          mode: 'bound-project',
          originalPath: boundPath,
          normalizedName: path.basename(boundPath) || 'workspace',
          fileCount: 0,
          totalBytes: 0,
        }
      } else {
        workspaceInfo = {
          mode: 'managed-scratch',
          fileCount: 0,
          totalBytes: 0,
        }
      }

      const sqliteCreated = sqliteConv?.minTs ? (sqliteConv.minTs > 1e12 ? sqliteConv.minTs : sqliteConv.minTs * 1000) : 0
      const sqliteUpdated = sqliteConv?.maxTs ? (sqliteConv.maxTs > 1e12 ? sqliteConv.maxTs : sqliteConv.maxTs * 1000) : 0
      const createdAt = summary.createdAt || sqliteCreated || (Number(row?.created_at ?? 0) * 1000) || Date.now()
      const updatedAt = Math.max(summary.updatedAt, sqliteUpdated, createdAt)
      const contentHash = summary.messageCount > 0
        ? summary.contentHash
        : sha256Hex(`sqlite:${sessionId}:${effectiveMessageCount}:${sqliteUpdated}`)
      const seq = summary.maxDbSeq || effectiveMessageCount

      items.push({
        sessionId,
        tenantId,
        title: metaTitle || summary.firstUserText || sessionId,
        mode,
        agentId: typeof row?.agent_id === 'string' ? row.agent_id : null,
        ...(summary.lastModelId ? { modelId: summary.lastModelId } : {}),
        createdAt,
        updatedAt,
        turnCount: summary.turnCount || (effectiveMessageCount > 0 ? 1 : 0),
        messageCount: effectiveMessageCount,
        subagentCount: subagentCounts.get(sessionId) ?? 0,
        isRunning: runningSet.has(sessionId),
        revision: {
          historyDbSeq: seq,
          contentHash,
          lamportSeq: seq,
        },
        workspace: workspaceInfo,
      })
    }
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt)
  return items
}

async function discoverLocalSessionTenants(): Promise<string[]> {
  const paths = resolveEngineStoragePaths()
  const db = getDb()
  const found = new Set<string>()
  const [sessionTenants, convTenants] = await Promise.all([
    safeQueryRows(db, 'sessions', 'SELECT DISTINCT tenant_id FROM sessions', []),
    safeQueryRows(db, 'conversations', 'SELECT DISTINCT tenant_id FROM conversations', []),
  ])
  for (const r of [...sessionTenants, ...convTenants]) {
    const t = typeof r.tenant_id === 'string' ? r.tenant_id.trim() : ''
    if (t && isSafeSessionSegment(t)) found.add(t)
  }
  try {
    const entries = await fs.promises.readdir(paths.sessionsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && isSafeSessionSegment(entry.name)) {
        found.add(entry.name)
      }
    }
  } catch {
    /* ignore */
  }
  const ordered = Array.from(found)
  ordered.sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)))
  return ordered
}

/**
 * Cross-device peer catalog lookup:
 * 1) Try the caller's requested tenantId first (preserves strict tenant match when both devices share an account or local default).
 * 2) If empty (e.g. one device is logged in as `acct_xxx` while the other is local `default` or a different account),
 *    fall back to this device's own populated local tenant(s) so sessions remain visible across paired personal devices.
 */
export async function buildLocalSessionCatalogForPeer(requestedTenantId?: string): Promise<MeshSessionCatalogItem[]> {
  const preferred = requestedTenantId?.trim() || 'default'
  const direct = await buildLocalSessionCatalog(preferred)
  if (direct.length > 0) return direct

  const tenants = await discoverLocalSessionTenants()
  const fallbackTenants = tenants.filter(t => t !== preferred)
  if (fallbackTenants.length === 0) return direct

  // Prefer 'default' first when present and populated; otherwise merge populated local tenants.
  const merged: MeshSessionCatalogItem[] = []
  const seenSessionIds = new Set<string>()
  for (const tenant of fallbackTenants) {
    const items = await buildLocalSessionCatalog(tenant)
    for (const item of items) {
      if (seenSessionIds.has(item.sessionId)) continue
      seenSessionIds.add(item.sessionId)
      merged.push(item)
    }
    if (tenant === 'default' && merged.length > 0) break
  }
  merged.sort((a, b) => b.updatedAt - a.updatedAt)
  return merged
}

/**
 * Resolve which local tenant actually owns `sessionId` when a paired peer requests
 * bundle export or workspace delta under its own tenantId.
 */
export async function resolveLocalSessionTenantId(sessionId: string, preferredTenantId = 'default'): Promise<string> {
  const paths = resolveEngineStoragePaths()
  const db = getDb()
  const preferred = preferredTenantId.trim() || 'default'

  const hasInTenant = async (tenant: string): Promise<boolean> => {
    const jsonl = path.join(paths.sessionsDir, tenant, `${sessionId}.jsonl`)
    if (fs.existsSync(jsonl)) return true
    const [sRows, cRows] = await Promise.all([
      safeQueryRows(db, 'sessions', 'SELECT 1 FROM sessions WHERE tenant_id = ? AND session_id = ? LIMIT 1', [tenant, sessionId]),
      safeQueryRows(db, 'conversations', 'SELECT 1 FROM conversations WHERE tenant_id = ? AND session_id = ? LIMIT 1', [tenant, sessionId]),
    ])
    return sRows.length > 0 || cRows.length > 0
  }

  if (await hasInTenant(preferred)) return preferred
  const tenants = await discoverLocalSessionTenants()
  for (const tenant of tenants) {
    if (tenant === preferred) continue
    if (await hasInTenant(tenant)) return tenant
  }
  return preferred
}

/**
 * Resolve target tenant on the receiving device when a peer pushes a session.
 * When single-user desktop mode (AUTH_ENABLED !== 'true') receives a push from a logged-in peer,
 * map into local 'default' unless the peer's tenant already exists locally.
 */
export async function resolvePeerImportTenantId(preferredTenantId = 'default'): Promise<string> {
  const preferred = preferredTenantId.trim() || 'default'
  if (preferred === 'default' || process.env.AUTH_ENABLED === 'true') return preferred
  const tenants = await discoverLocalSessionTenants()
  if (tenants.includes(preferred)) return preferred
  return 'default'
}

export function collectLocalGitRemotes(knownProjectPaths: readonly string[] = []): {
  remotes: string[]
  remoteToPath: Map<string, string>
} {
  const remoteToPath = new Map<string, string>()
  const seenPaths = new Set<string>()
  for (const raw of knownProjectPaths) {
    if (!raw || typeof raw !== 'string') continue
    const resolved = path.resolve(raw)
    if (seenPaths.has(resolved) || !fs.existsSync(resolved)) continue
    seenPaths.add(resolved)
    const git = readGitMetadataFast(resolved)
    if (git.gitRemote) {
      const norm = normalizeGitRemote(git.gitRemote)
      if (!remoteToPath.has(norm)) {
        remoteToPath.set(norm, resolved)
      }
    }
  }
  return {
    remotes: Array.from(remoteToPath.keys()),
    remoteToPath,
  }
}

export function diffSessionCatalogs(params: {
  peerNodeId: string
  peerDisplayName: string
  peerOnline: boolean
  peerError?: string
  peerErrorCode?: string
  localItems: readonly MeshSessionCatalogItem[]
  remoteItems: readonly MeshSessionCatalogItem[]
  knownProjectPaths?: readonly string[]
}): CatalogDiffSummary {
  const localMap = new Map(params.localItems.map(i => [i.sessionId, i]))
  const remoteMap = new Map(params.remoteItems.map(i => [i.sessionId, i]))

  // Include bound project paths from local sessions in affinity index
  const allLocalPaths = new Set<string>(params.knownProjectPaths ?? [])
  for (const item of params.localItems) {
    if (item.workspace?.originalPath) {
      allLocalPaths.add(item.workspace.originalPath)
    }
  }
  const { remoteToPath } = collectLocalGitRemotes(Array.from(allLocalPaths))

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()])
  const entries: CatalogDiffEntry[] = []
  const counts = {
    total: 0,
    remoteOnly: 0,
    localOnly: 0,
    inSync: 0,
    remoteAhead: 0,
    localAhead: 0,
    diverged: 0,
  }

  for (const sessionId of allIds) {
    const local = localMap.get(sessionId)
    const remote = remoteMap.get(sessionId)
    let status: CatalogDiffStatus
    let recommendedDirection: CatalogDiffEntry['recommendedDirection']

    if (remote && !local) {
      status = 'remote-only'
      recommendedDirection = 'pull'
      counts.remoteOnly += 1
    } else if (local && !remote) {
      status = 'local-only'
      recommendedDirection = 'push'
      counts.localOnly += 1
    } else if (local && remote) {
      if (local.revision.contentHash === remote.revision.contentHash) {
        status = 'in-sync'
        recommendedDirection = 'none'
        counts.inSync += 1
      } else if (remote.revision.historyDbSeq > local.revision.historyDbSeq && remote.updatedAt >= local.updatedAt) {
        status = 'remote-ahead'
        recommendedDirection = 'pull'
        counts.remoteAhead += 1
      } else if (local.revision.historyDbSeq > remote.revision.historyDbSeq && local.updatedAt >= remote.updatedAt) {
        status = 'local-ahead'
        recommendedDirection = 'push'
        counts.localAhead += 1
      } else {
        status = 'diverged'
        recommendedDirection = 'conflict'
        counts.diverged += 1
      }
    } else {
      continue
    }

    // Compute workspace affinity for target local machine
    const refWs = remote?.workspace ?? local?.workspace
    let workspaceAffinity: WorkspaceAffinityKind = 'scratch-only'
    let matchedLocalWorkspacePath: string | undefined

    if (refWs?.mode === 'bound-project') {
      if (local?.workspace?.originalPath && fs.existsSync(local.workspace.originalPath)) {
        workspaceAffinity = 'local-direct-ref'
        matchedLocalWorkspacePath = local.workspace.originalPath
      } else if (refWs.gitRemote) {
        const hit = remoteToPath.get(normalizeGitRemote(refWs.gitRemote))
        if (hit) {
          workspaceAffinity = 'same-git-remote'
          matchedLocalWorkspacePath = hit
        } else {
          workspaceAffinity = 'needs-copy'
        }
      } else if (refWs.originalPath && fs.existsSync(refWs.originalPath)) {
        workspaceAffinity = 'local-direct-ref'
        matchedLocalWorkspacePath = refWs.originalPath
      } else {
        workspaceAffinity = 'needs-copy'
      }
    }

    entries.push({
      sessionId,
      title: remote?.title || local?.title || sessionId,
      status,
      recommendedDirection,
      workspaceAffinity,
      ...(matchedLocalWorkspacePath ? { matchedLocalWorkspacePath } : {}),
      ...(local ? { local } : {}),
      ...(remote ? { remote } : {}),
    })
    counts.total += 1
  }

  entries.sort((a, b) => {
    const tsA = Math.max(a.remote?.updatedAt ?? 0, a.local?.updatedAt ?? 0)
    const tsB = Math.max(b.remote?.updatedAt ?? 0, b.local?.updatedAt ?? 0)
    return tsB - tsA
  })

  return {
    peerNodeId: params.peerNodeId,
    peerDisplayName: params.peerDisplayName,
    peerOnline: params.peerOnline,
    ...(params.peerError ? { peerError: params.peerError } : {}),
    ...(params.peerErrorCode ? { peerErrorCode: params.peerErrorCode } : {}),
    generatedAt: Date.now(),
    entries,
    counts,
  }
}
