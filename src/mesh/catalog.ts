import fs from 'node:fs'
import path from 'node:path'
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

function summarizeHistoryFile(filePath: string): {
  maxDbSeq: number
  messageCount: number
  turnCount: number
  createdAt: number
  updatedAt: number
  firstUserText?: string
  lastModelId?: string
  contentHash: string
} {
  if (!fs.existsSync(filePath)) {
    return {
      maxDbSeq: 0,
      messageCount: 0,
      turnCount: 0,
      createdAt: 0,
      updatedAt: 0,
      contentHash: sha256Hex(''),
    }
  }
  const raw = fs.readFileSync(filePath, 'utf8')
  const lines = raw.split(/\r?\n/).filter(Boolean)
  let maxDbSeq = 0
  let messageCount = 0
  let createdAt = Number.POSITIVE_INFINITY
  let updatedAt = 0
  let firstUserText: string | undefined
  let lastModelId: string | undefined
  const turns = new Set<string>()
  const hashParts: string[] = []

  for (const line of lines) {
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
          const text = typeof payload?.content === 'string'
            ? payload.content
            : typeof payload?.text === 'string'
              ? payload.text
              : ''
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

  const stat = fs.statSync(filePath)
  const fallbackTs = Math.floor(stat.mtimeMs)
  return {
    maxDbSeq,
    messageCount,
    turnCount: turns.size,
    createdAt: Number.isFinite(createdAt) ? createdAt : fallbackTs,
    updatedAt: updatedAt || fallbackTs,
    firstUserText,
    lastModelId,
    contentHash: sha256Hex(hashParts.join('\n')),
  }
}

export async function buildLocalSessionCatalog(tenantId = 'default'): Promise<MeshSessionCatalogItem[]> {
  const paths = resolveEngineStoragePaths()
  const db = getDb()

  const sessionRows = await safeQueryRows(
    db,
    'sessions',
    'SELECT session_id, agent_id, metadata, created_at FROM sessions WHERE tenant_id = ?',
    [tenantId],
  )
  const runningRows = await safeQueryRows(
    db,
    'root_runs',
    "SELECT DISTINCT session_id FROM root_runs WHERE tenant_id = ? AND state LIKE '%\"status\":\"running\"%'",
    [tenantId],
  )
  const subagentRows = await safeQueryRows(
    db,
    'subagent_runs',
    'SELECT parent_session_id, COUNT(*) AS cnt FROM subagent_runs WHERE tenant_id = ? GROUP BY parent_session_id',
    [tenantId],
  )

  const runningSet = new Set(runningRows.map(r => String(r.session_id)))
  const subagentCounts = new Map<string, number>()
  for (const r of subagentRows) {
    subagentCounts.set(String(r.parent_session_id), Number(r.cnt ?? 0))
  }

  const sessionRowMap = new Map<string, Record<string, unknown>>()
  const candidateIds = new Set<string>()
  for (const row of sessionRows) {
    const id = String(row.session_id ?? '')
    if (!id || !isSafeSessionSegment(id) || isChildSubagentSessionId(id)) continue
    sessionRowMap.set(id, row)
    candidateIds.add(id)
  }

  const tenantHistoryDir = path.join(paths.sessionsDir, tenantId)
  if (fs.existsSync(tenantHistoryDir)) {
    try {
      for (const entry of fs.readdirSync(tenantHistoryDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
        const id = entry.name.slice(0, -'.jsonl'.length)
        if (!id || !isSafeSessionSegment(id) || isChildSubagentSessionId(id)) continue
        candidateIds.add(id)
      }
    } catch {
      /* ignore */
    }
  }

  const items: MeshSessionCatalogItem[] = []
  for (const sessionId of candidateIds) {
    const row = sessionRowMap.get(sessionId)
    const historyFile = path.join(tenantHistoryDir, `${sessionId}.jsonl`)
    const summary = summarizeHistoryFile(historyFile)
    if (!row && summary.messageCount === 0) continue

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
      const git = readGitMetadataFast(boundPath)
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

    const createdAt = summary.createdAt || (Number(row?.created_at ?? 0) * 1000) || Date.now()
    const updatedAt = Math.max(summary.updatedAt, createdAt)

    items.push({
      sessionId,
      title: metaTitle || summary.firstUserText || sessionId,
      mode,
      agentId: typeof row?.agent_id === 'string' ? row.agent_id : null,
      ...(summary.lastModelId ? { modelId: summary.lastModelId } : {}),
      createdAt,
      updatedAt,
      turnCount: summary.turnCount,
      messageCount: summary.messageCount,
      subagentCount: subagentCounts.get(sessionId) ?? 0,
      isRunning: runningSet.has(sessionId),
      revision: {
        historyDbSeq: summary.maxDbSeq,
        contentHash: summary.contentHash,
        lamportSeq: summary.maxDbSeq,
      },
      workspace: workspaceInfo,
    })
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt)
  return items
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
    generatedAt: Date.now(),
    entries,
    counts,
  }
}
