import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { strFromU8 } from 'fflate'
import type { Client, InStatement } from '@libsql/client'
import { getDb } from '../storage/sqlite/db.js'
import { invalidateSessionHistory, withSessionHistoryMutation } from '../storage/conversation/serialization.js'
import { visualScope } from '../storage/conversation/visual-log.js'
import { rootRunStore } from '../storage/root-runs/index.js'
import { clearSecurityMode, getExplicitSecurityMode, setSecurityMode, type SecurityMode } from '../security/policy-engine.js'
import { peekMemoryDb } from '../storage/memory/db.js'
import { workspaceManager } from '../workspace/index.js'
import { isSubagentPayloadReference } from '../core/subagent/payload-files.js'
import { ensurePortabilityTargetSchemas, safeQueryRows, tableExists } from './db-helpers.js'
import { getOrCreateNodeIdentity } from './node-identity.js'
import {
  detectCaseCollisions,
  fromPortablePath,
  rewriteAttachmentSessionLinks,
  validateSafeArchiveEntryPath,
  type PathMappingRoots,
} from './path-mapper.js'
import {
  assertSafeSessionSegment,
  resolveEngineStoragePaths,
  resolveSubagentPayloadsDir,
  sha256Hex,
  type EngineStoragePaths,
} from './storage-paths.js'
import { resolveWorkspaceStrategy, scanWorkspaceDirectory } from './workspace-fingerprint.js'
import {
  readZipManifestFast,
  unpackBundleArchive,
  writeFileAtomic,
  type BundleInput,
} from './zip-codec.js'
import {
  PortabilityError,
  type ExistingSessionConflict,
  type ImportInspectOptions,
  type ImportInspectResult,
  type ImportSessionOptions,
  type ImportSessionResult,
  type RollbackImportResult,
  type SessionBundleManifest,
} from './types.js'

const MAX_RETAINED_BACKUPS = 10

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PortabilityError('ABORTED', '会话导入已取消。', 499)
  }
}

function parseJsonSafe<T>(bytes: Uint8Array | undefined, fallback: T): T {
  if (!bytes) return fallback
  try {
    return JSON.parse(strFromU8(bytes)) as T
  } catch {
    return fallback
  }
}

async function inspectExistingSession(
  db: Client,
  paths: EngineStoragePaths,
  tenantId: string,
  sessionId: string,
): Promise<ExistingSessionConflict> {
  const jsonlFile = path.join(paths.sessionsDir, tenantId, `${sessionId}.jsonl`)
  let existingMessageCount = 0
  let jsonlExists = false
  if (fs.existsSync(jsonlFile) && fs.lstatSync(jsonlFile).isFile()) {
    jsonlExists = true
    try {
      const content = await fs.promises.readFile(jsonlFile, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line) as { type?: string }
          if (row.type === 'user' || row.type === 'assistant' || row.type === 'tool' || row.type === 'system') {
            existingMessageCount += 1
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  const sessionRows = await safeQueryRows(
    db,
    'sessions',
    'SELECT session_id FROM sessions WHERE tenant_id = ? AND session_id = ? LIMIT 1',
    [tenantId, sessionId],
  )
  const runs = await rootRunStore.list(tenantId, sessionId).catch(() => [])
  const activeRunIds = runs
    .filter(r => r.status === 'running' || r.status === 'waiting')
    .map(r => r.runId)

  const existingBoundWorkspace = workspaceManager.getBoundDirectory({ tenantId, sessionId })
  const scratchDir = workspaceManager.getPath({ tenantId, sessionId })
  const scratchExists = fs.existsSync(scratchDir) && fs.statSync(scratchDir).isDirectory()

  return {
    exists: jsonlExists || sessionRows.length > 0 || runs.length > 0 || Boolean(existingBoundWorkspace) || scratchExists,
    sessionId,
    running: activeRunIds.length > 0,
    activeRunIds,
    existingMessageCount,
    existingBoundWorkspace,
  }
}

function defaultMaterializeDirectory(paths: EngineStoragePaths, tenantId: string, sessionId: string): string {
  return path.join(paths.workspaceRoot, tenantId, 'imported', sessionId)
}

/**
 * Fast (<20ms) pre-flight inspection reading ONLY `manifest.json` from the ZIP central directory.
 * Returns conflict status, optimal L1/L2/L3 workspace resolution strategy, and cross-OS warnings.
 */
export async function inspectSessionBundle(
  tenantId: string,
  source: BundleInput,
  options: ImportInspectOptions = {},
): Promise<ImportInspectResult> {
  assertSafeSessionSegment(tenantId, 'tenantId')
  const manifest = await readZipManifestFast(source)
  const encrypted = Boolean(manifest.security?.encrypted)
  const requiresPassphrase = encrypted && !options.passphrase

  const targetSessionId = options.asCopy
    ? `work-import-${randomUUID()}`
    : (options.targetSessionId?.trim() || manifest.session.sessionId)
  assertSafeSessionSegment(targetSessionId, 'targetSessionId')

  const db = getDb()
  const paths = resolveEngineStoragePaths()
  const identity = getOrCreateNodeIdentity(paths.globalDir)

  const conflict = await inspectExistingSession(db, paths, tenantId, targetSessionId)
  const workspacePlan = resolveWorkspaceStrategy(
    manifest,
    identity.machineFingerprint,
    defaultMaterializeDirectory(paths, tenantId, targetSessionId),
    options,
  )

  const warnings: string[] = []
  if (conflict.exists && !options.asCopy) {
    warnings.push(`目标会话 ${targetSessionId} 已存在（${conflict.existingMessageCount} 条消息），导入将覆盖原有会话与受管工作区内容（支持撤回）。`)
  }
  if (conflict.running) {
    warnings.push(`目标会话当前有 ${conflict.activeRunIds.length} 个正在运行的任务，覆盖前需先停止。`)
  }
  if (manifest.source.platform !== process.platform) {
    warnings.push(`该会话导出自 ${manifest.source.platform} 平台，导入时将自动重写跨平台路径。`)
  }

  // Detect potential case-insensitive filename collisions on Windows / macOS
  const workspacePaths = Object.keys(manifest.integrity?.filesSha256 ?? {})
    .filter(k => k.startsWith('workspace/project/') || k.startsWith('workspace/scratch/'))
  const caseCollisions = (process.platform === 'win32' || process.platform === 'darwin')
    ? detectCaseCollisions(workspacePaths)
    : []
  if (caseCollisions.length > 0) {
    warnings.push(`检测到 ${caseCollisions.length} 组仅大小写不同的工作区文件路径，在当前操作系统上会产生冲突。`)
  }

  return {
    manifest,
    encrypted,
    requiresPassphrase,
    targetSessionId,
    conflict,
    workspacePlan,
    warnings,
    caseCollisions,
  }
}

interface BackupFileEntry {
  absPath: string
  existedBefore: boolean
  backupRelPath?: string
}

interface SessionBackupRecord {
  version: 1
  txId: string
  tenantId: string
  sessionId: string
  createdAt: number
  previousExisted: boolean
  previousBoundWorkspace: string | null
  previousSecurityMode: SecurityMode | null
  previousChildSessionIds: string[]
  importedChildSessionIds: string[]
  previousVisualLogBackup?: string
  previousRootJsonlBackup?: string
  previousChildJsonlBackups: Record<string, string>
  previousDbSnapshot: Record<string, Array<Record<string, unknown>>>
  workspaceFiles: BackupFileEntry[]
}

async function discoverExistingChildSessions(
  db: Client,
  tenantId: string,
  rootSessionId: string,
): Promise<{ childSessionIds: string[]; runIds: string[] }> {
  const childSet = new Set<string>()
  const runSet = new Set<string>()
  const queue = [rootSessionId]
  const visited = new Set<string>([rootSessionId])
  while (queue.length > 0) {
    const parent = queue.shift()!
    const rows = await safeQueryRows(
      db,
      'subagent_runs',
      'SELECT run_id, child_session_id FROM subagent_runs WHERE tenant_id = ? AND parent_session_id = ?',
      [tenantId, parent],
    )
    for (const r of rows) {
      runSet.add(String(r.run_id))
      const cid = String(r.child_session_id)
      if (cid && !visited.has(cid)) {
        visited.add(cid)
        childSet.add(cid)
        queue.push(cid)
      }
    }
  }
  return { childSessionIds: [...childSet], runIds: [...runSet] }
}

const SESSION_SCOPED_TABLES = [
  'sessions',
  'session_toolkits',
  'conversation_forks',
  'root_runs',
  'todos',
  'task_plans',
  'task_plan_items',
  'task_plan_wake_conditions',
  'final_result_manifests',
  'generated_image_batches',
  'generated_media_items',
  'result_asset_sources',
  'session_media_assets',
  'file_changes',
  'created_directory_changes',
] as const

const SUBAGENT_RUN_TABLES = [
  'subagent_runs',
  'subagent_records',
  'subagent_delegated_inputs',
  'subagent_checkpoints',
  'subagent_tools',
  'subagent_tool_versions',
  'subagent_events',
  'subagent_usage_invocations',
] as const

async function snapshotDbForSession(
  db: Client,
  tenantId: string,
  sessionId: string,
  childRunIds: readonly string[],
): Promise<Record<string, Array<Record<string, unknown>>>> {
  const snapshot: Record<string, Array<Record<string, unknown>>> = {}
  for (const table of SESSION_SCOPED_TABLES) {
    snapshot[table] = await safeQueryRows(
      db,
      table,
      `SELECT * FROM ${table} WHERE tenant_id = ? AND session_id = ?`,
      [tenantId, sessionId],
    )
  }
  snapshot.child_artifact_manifests = await safeQueryRows(
    db,
    'child_artifact_manifests',
    'SELECT * FROM child_artifact_manifests WHERE tenant_id = ? AND parent_session_id = ?',
    [tenantId, sessionId],
  )
  for (const table of SUBAGENT_RUN_TABLES) {
    const all: Array<Record<string, unknown>> = []
    for (const runId of childRunIds) {
      const rows = await safeQueryRows(
        db,
        table,
        `SELECT * FROM ${table} WHERE tenant_id = ? AND run_id = ?`,
        [tenantId, runId],
      )
      all.push(...rows)
    }
    snapshot[table] = all
  }
  return snapshot
}

function buildDeleteStatements(
  tenantId: string,
  sessionId: string,
  existingRunIds: readonly string[],
  existingTables: ReadonlySet<string>,
): InStatement[] {
  const stmts: InStatement[] = []
  // Delete children referencing todos before todos (FK ON DELETE CASCADE safety)
  const deleteOrder = [
    'task_plan_wake_conditions',
    'task_plan_items',
    'task_plans',
    'todos',
    'sessions',
    'session_toolkits',
    'conversation_forks',
    'root_runs',
    'final_result_manifests',
    'generated_image_batches',
    'generated_media_items',
    'result_asset_sources',
    'session_media_assets',
    'file_changes',
    'created_directory_changes',
  ] as const

  for (const table of deleteOrder) {
    if (!existingTables.has(table)) continue
    stmts.push({
      sql: `DELETE FROM ${table} WHERE tenant_id = ? AND session_id = ?`,
      args: [tenantId, sessionId],
    })
  }
  if (existingTables.has('child_artifact_manifests')) {
    stmts.push({
      sql: 'DELETE FROM child_artifact_manifests WHERE tenant_id = ? AND parent_session_id = ?',
      args: [tenantId, sessionId],
    })
  }
  for (const runId of existingRunIds) {
    for (const table of SUBAGENT_RUN_TABLES) {
      if (!existingTables.has(table)) continue
      stmts.push({
        sql: `DELETE FROM ${table} WHERE tenant_id = ? AND run_id = ?`,
        args: [tenantId, runId],
      })
    }
  }
  return stmts
}

function buildGenericInsertStatements(
  table: string,
  rows: readonly Record<string, unknown>[],
  skipAutoIncrementSeq = false,
): InStatement[] {
  const stmts: InStatement[] = []
  for (const row of rows) {
    const keys = Object.keys(row).filter(k => !(skipAutoIncrementSeq && k === 'seq'))
    if (!keys.length) continue
    const placeholders = keys.map(() => '?').join(', ')
    const args = keys.map(k => {
      const v = row[k]
      if (v === undefined) return null
      if (typeof v === 'boolean') return v ? 1 : 0
      return v as string | number | null | Uint8Array
    })
    stmts.push({
      sql: `INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${placeholders})`,
      args,
    })
  }
  return stmts
}

function rewriteSubagentPayloadTenants(
  value: unknown,
  targetTenantHash: string,
  referencedPayloadHashes: Set<string>,
): unknown {
  if (!value || typeof value !== 'object') return value
  if (isSubagentPayloadReference(value)) {
    referencedPayloadHashes.add(value.hash)
    return { ...value, tenantHash: targetTenantHash }
  }
  if (Array.isArray(value)) {
    return value.map(v => rewriteSubagentPayloadTenants(v, targetTenantHash, referencedPayloadHashes))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = rewriteSubagentPayloadTenants(v, targetTenantHash, referencedPayloadHashes)
  }
  return out
}

function restoreSubagentSnapshotPaths(
  snapshot: Record<string, unknown>,
  targetRoots: PathMappingRoots,
  targetTenantId: string,
  targetTenantHash: string,
  sessionIdMap: ReadonlyMap<string, string>,
  runIdMap: ReadonlyMap<string, string>,
  referencedPayloadHashes: Set<string>,
): Record<string, unknown> {
  const base = rewriteSubagentPayloadTenants(snapshot, targetTenantHash, referencedPayloadHashes) as Record<string, unknown>
  base.tenantId = targetTenantId
  if (typeof base.rootSessionId === 'string' && sessionIdMap.has(base.rootSessionId)) {
    base.rootSessionId = sessionIdMap.get(base.rootSessionId)
  }
  if (typeof base.parentSessionId === 'string' && sessionIdMap.has(base.parentSessionId)) {
    base.parentSessionId = sessionIdMap.get(base.parentSessionId)
  }
  if (typeof base.childSessionId === 'string' && sessionIdMap.has(base.childSessionId)) {
    base.childSessionId = sessionIdMap.get(base.childSessionId)
  }
  if (typeof base.runId === 'string' && runIdMap.has(base.runId)) {
    base.runId = runIdMap.get(base.runId)
  }
  if (typeof base.resumeFromRunId === 'string' && runIdMap.has(base.resumeFromRunId)) {
    base.resumeFromRunId = runIdMap.get(base.resumeFromRunId)
  }
  if (base.continuation && typeof base.continuation === 'object' && !Array.isArray(base.continuation)) {
    const cont = { ...(base.continuation as Record<string, unknown>) }
    if (typeof cont.cwd === 'string') cont.cwd = fromPortablePath(cont.cwd, targetRoots, sessionIdMap)
    if (typeof cont.projectRoot === 'string') cont.projectRoot = fromPortablePath(cont.projectRoot, targetRoots, sessionIdMap)
    if (Array.isArray(cont.workspacePaths)) {
      cont.workspacePaths = cont.workspacePaths.map(p => (typeof p === 'string' ? fromPortablePath(p, targetRoots, sessionIdMap) : p))
    }
    base.continuation = cont
  }
  return base
}

function restoreFinalResultItems(
  items: unknown,
  targetRoots: PathMappingRoots,
  sessionIdMap: ReadonlyMap<string, string>,
  runIdMap: ReadonlyMap<string, string>,
): unknown {
  if (!Array.isArray(items)) return items
  return items.map(item => {
    if (!item || typeof item !== 'object') return item
    const rec = { ...(item as Record<string, unknown>) }
    if (typeof rec.path === 'string') {
      rec.path = fromPortablePath(rec.path, targetRoots, sessionIdMap)
    }
    if (typeof rec.producerRunId === 'string' && runIdMap.has(rec.producerRunId)) {
      rec.producerRunId = runIdMap.get(rec.producerRunId)
    }
    return rec
  })
}

function restoreFinalResultObject(
  fr: unknown,
  targetSessionId: string,
  targetRoots: PathMappingRoots,
  sessionIdMap: ReadonlyMap<string, string>,
  runIdMap: ReadonlyMap<string, string>,
): unknown {
  if (!fr || typeof fr !== 'object' || Array.isArray(fr)) return fr
  const copy = { ...(fr as Record<string, unknown>) }
  copy.sessionId = targetSessionId
  if (typeof copy.runId === 'string' && runIdMap.has(copy.runId)) {
    copy.runId = runIdMap.get(copy.runId)
  }
  if (Array.isArray(copy.items)) {
    copy.items = restoreFinalResultItems(copy.items, targetRoots, sessionIdMap, runIdMap)
  }
  if (Array.isArray(copy.imageInputs)) {
    copy.imageInputs = restoreFinalResultItems(copy.imageInputs, targetRoots, sessionIdMap, runIdMap)
  }
  return copy
}

/**
 * Diff-sync files into a target directory by SHA-256:
 * - Skips writing files whose on-disk SHA-256 already matches (fast + minimal SSD wear).
 * - Backs up every overwritten or removed file into `backupFilesDir` for instant rollback.
 * - Never touches `.git/` or ignored directories when removing stale files.
 */
async function diffSyncDirectory(
  targetDir: string,
  incomingFiles: ReadonlyMap<string, Uint8Array>,
  backupFilesDir: string,
  backupEntries: BackupFileEntry[],
  options: { removeStaleFiles: boolean; isProjectDir: boolean },
): Promise<{ written: number; removed: number }> {
  const root = path.resolve(targetDir)
  await fs.promises.mkdir(root, { recursive: true })
  await fs.promises.mkdir(backupFilesDir, { recursive: true })

  let written = 0
  let removed = 0

  const backupExistingFile = async (absPath: string) => {
    const relKey = `ws-${randomUUID()}.bak`
    await fs.promises.copyFile(absPath, path.join(backupFilesDir, relKey))
    backupEntries.push({ absPath, existedBefore: true, backupRelPath: relKey })
  }

  // 1. Write new or changed files
  for (const [relPosix, incomingBytes] of incomingFiles.entries()) {
    const safeRel = validateSafeArchiveEntryPath(relPosix)
    const dest = path.resolve(root, ...safeRel.split('/'))
    const rootCheck = process.platform === 'win32' ? root.toLowerCase() : root
    const destCheck = process.platform === 'win32' ? dest.toLowerCase() : dest
    if (destCheck !== rootCheck && !destCheck.startsWith(`${rootCheck}${path.sep}`)) {
      throw new PortabilityError('UNSAFE_PATH', `Workspace file escapes target directory: ${relPosix}`, 400)
    }

    let existed = false
    let identical = false
    try {
      const stat = await fs.promises.lstat(dest)
      if (stat.isSymbolicLink()) {
        throw new PortabilityError('UNSAFE_PATH', `Refusing to overwrite symbolic link in workspace: ${relPosix}`, 400)
      }
      if (stat.isFile()) {
        existed = true
        if (stat.size === incomingBytes.byteLength) {
          const currentBytes = await fs.promises.readFile(dest)
          if (sha256Hex(currentBytes) === sha256Hex(incomingBytes)) {
            identical = true
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    if (identical) continue
    if (existed) {
      await backupExistingFile(dest)
    } else {
      backupEntries.push({ absPath: dest, existedBefore: false })
    }
    await writeFileAtomic(dest, incomingBytes)
    written += 1
  }

  // 2. Remove stale files present on disk that are no longer in the imported snapshot
  if (options.removeStaleFiles) {
    const currentScan = scanWorkspaceDirectory(root, {
      respectGitignore: options.isProjectDir,
      includeSensitiveFiles: !options.isProjectDir,
      excludePatterns: options.isProjectDir ? [] : ['*.lock', '*.tmp'],
    })
    for (const existing of currentScan.files) {
      if (incomingFiles.has(existing.relativePosixPath)) continue
      // Double-guard .git/
      if (existing.relativePosixPath === '.git' || existing.relativePosixPath.startsWith('.git/')) continue
      await backupExistingFile(existing.absolutePath)
      await fs.promises.unlink(existing.absolutePath).catch(() => undefined)
      removed += 1
    }
  }

  return { written, removed }
}

async function pruneOldBackups(backupRoot: string): Promise<void> {
  try {
    if (!fs.existsSync(backupRoot)) return
    const entries = await fs.promises.readdir(backupRoot, { withFileTypes: true })
    const dirs: Array<{ name: string; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const stat = await fs.promises.stat(path.join(backupRoot, entry.name)).catch(() => null)
      if (stat) dirs.push({ name: entry.name, mtimeMs: stat.mtimeMs })
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const stale of dirs.slice(MAX_RETAINED_BACKUPS)) {
      await fs.promises.rm(path.join(backupRoot, stale.name), { recursive: true, force: true }).catch(() => undefined)
    }
  } catch {
    /* best effort */
  }
}

async function verifyBundleIntegrity(
  manifest: SessionBundleManifest,
  files: Record<string, Uint8Array>,
): Promise<void> {
  // Verify every file declared in manifest.integrity.filesSha256
  for (const [name, expectedHash] of Object.entries(manifest.integrity?.filesSha256 ?? {})) {
    const bytes = files[name]
    if (!bytes) {
      throw new PortabilityError('INTEGRITY_FAILED', `会话包缺少清单声明的文件：${name}`, 400)
    }
    const actual = sha256Hex(bytes)
    if (actual !== expectedHash) {
      throw new PortabilityError('INTEGRITY_FAILED', `会话包文件校验失败（SHA-256 不匹配）：${name}`, 400)
    }
  }

  // Verify CAS objects match their content-addressed SHA-256 names
  for (const [name, bytes] of Object.entries(files)) {
    if (!name.startsWith('cas/sha256/')) continue
    const base = path.posix.basename(name)
    const isGz = base.endsWith('.gz')
    const expectedHash = isGz ? base.slice(0, -3) : base
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw new PortabilityError('INTEGRITY_FAILED', `非法 CAS 对象文件名：${name}`, 400)
    }
    const payload = isGz ? zlib.gunzipSync(bytes) : bytes
    if (sha256Hex(payload) !== expectedHash) {
      throw new PortabilityError('INTEGRITY_FAILED', `CAS 对象完整性校验失败：${name}`, 400)
    }
  }
}

async function writeCasBlobIfAbsent(targetFile: string, bytes: Uint8Array): Promise<boolean> {
  if (fs.existsSync(targetFile)) return false
  await writeFileAtomic(targetFile, bytes)
  return true
}

async function restoreBackupRecord(
  db: Client,
  paths: EngineStoragePaths,
  backupDir: string,
  backup: SessionBackupRecord,
): Promise<RollbackImportResult> {
  const { tenantId, sessionId } = backup
  await ensurePortabilityTargetSchemas(db)

  const existingTables = new Set<string>()
  for (const t of [...SESSION_SCOPED_TABLES, 'child_artifact_manifests', ...SUBAGENT_RUN_TABLES]) {
    if (await tableExists(db, t)) existingTables.add(t)
  }

  const currentChildren = await discoverExistingChildSessions(db, tenantId, sessionId)
  const stmts: InStatement[] = buildDeleteStatements(tenantId, sessionId, currentChildren.runIds, existingTables)

  if (backup.previousExisted) {
    // Re-insert todos first before task_plan_items due to FK
    const orderedTables = [
      'sessions',
      'session_toolkits',
      'conversation_forks',
      'root_runs',
      'todos',
      'task_plans',
      'task_plan_items',
      'task_plan_wake_conditions',
      'final_result_manifests',
      'child_artifact_manifests',
      'generated_image_batches',
      'generated_media_items',
      'result_asset_sources',
      'session_media_assets',
      'file_changes',
      'created_directory_changes',
      ...SUBAGENT_RUN_TABLES,
    ]
    for (const table of orderedTables) {
      const rows = backup.previousDbSnapshot[table]
      if (rows?.length) {
        stmts.push(...buildGenericInsertStatements(table, rows, false))
      }
    }
  }
  if (stmts.length > 0) {
    await db.batch(stmts, 'write')
  }

  // Restore root & child JSONLs
  const rootJsonl = path.join(paths.sessionsDir, tenantId, `${sessionId}.jsonl`)
  if (backup.previousRootJsonlBackup) {
    const src = path.join(backupDir, 'files', backup.previousRootJsonlBackup)
    if (fs.existsSync(src)) {
      await writeFileAtomic(rootJsonl, await fs.promises.readFile(src))
    }
  } else {
    await fs.promises.unlink(rootJsonl).catch(() => undefined)
  }

  for (const childId of backup.importedChildSessionIds) {
    if (!backup.previousChildJsonlBackups[childId]) {
      await fs.promises.unlink(path.join(paths.sessionsDir, tenantId, `${childId}.jsonl`)).catch(() => undefined)
    }
  }
  for (const [childId, rel] of Object.entries(backup.previousChildJsonlBackups)) {
    const src = path.join(backupDir, 'files', rel)
    if (fs.existsSync(src)) {
      await writeFileAtomic(path.join(paths.sessionsDir, tenantId, `${childId}.jsonl`), await fs.promises.readFile(src))
    }
  }

  // Restore visual log
  const visualFile = path.join(paths.visualLogDir, `${visualScope({ tenantId, sessionId })}.jsonl`)
  if (backup.previousVisualLogBackup) {
    const src = path.join(backupDir, 'files', backup.previousVisualLogBackup)
    if (fs.existsSync(src)) {
      await writeFileAtomic(visualFile, await fs.promises.readFile(src))
    }
  } else {
    await fs.promises.unlink(visualFile).catch(() => undefined)
  }

  // Restore security mode
  if (backup.previousSecurityMode) {
    setSecurityMode(tenantId, sessionId, backup.previousSecurityMode)
  } else {
    clearSecurityMode(tenantId, sessionId)
  }

  // Restore workspace binding
  if (backup.previousBoundWorkspace && fs.existsSync(backup.previousBoundWorkspace)) {
    try {
      workspaceManager.bindSnapshot({ tenantId, sessionId }, backup.previousBoundWorkspace)
    } catch {
      workspaceManager.clearBinding({ tenantId, sessionId })
    }
  } else {
    workspaceManager.clearBinding({ tenantId, sessionId })
  }

  // Restore workspace files in reverse order
  let restoredWorkspaceFiles = 0
  let removedWorkspaceFiles = 0
  for (let i = backup.workspaceFiles.length - 1; i >= 0; i -= 1) {
    const entry = backup.workspaceFiles[i]
    if (entry.existedBefore && entry.backupRelPath) {
      const src = path.join(backupDir, 'files', entry.backupRelPath)
      if (fs.existsSync(src)) {
        await writeFileAtomic(entry.absPath, await fs.promises.readFile(src))
        restoredWorkspaceFiles += 1
      }
    } else if (!entry.existedBefore) {
      await fs.promises.unlink(entry.absPath).catch(() => undefined)
      removedWorkspaceFiles += 1
    }
  }

  return {
    txId: backup.txId,
    sessionId,
    restoredPreviousSession: backup.previousExisted,
    workspaceRoot: backup.previousBoundWorkspace,
    restoredWorkspaceFiles,
    removedWorkspaceFiles,
  }
}

/**
 * Two-phase atomic session importer with:
 * - Same-session overwrite (context + managed workspace + optional project workspace)
 * - L1 local zero-copy direct reference (no file copy on same machine)
 * - Cross-tenant CAS re-sharding & cross-platform path restoration
 * - Full automatic rollback on failure + post-import one-click rollback via `txId`
 */
export async function importSessionBundle(
  tenantId: string,
  source: BundleInput,
  options: ImportSessionOptions = {},
): Promise<ImportSessionResult> {
  const startedAt = Date.now()
  assertSafeSessionSegment(tenantId, 'tenantId')
  throwIfAborted(options.signal)

  const report = (phase: Parameters<NonNullable<ImportSessionOptions['onProgress']>>[0]['phase'], completed: number, total: number, message: string) => {
    options.onProgress?.({ phase, completed, total, message })
  }

  report('staging', 1, 10, '正在解包并校验会话包完整性…')
  const { manifest, files } = await unpackBundleArchive(source, {
    passphrase: options.passphrase,
    maxUncompressedBytes: options.maxUncompressedBytes,
  })
  await verifyBundleIntegrity(manifest, files)
  throwIfAborted(options.signal)

  const originalSessionId = manifest.session.sessionId
  const targetSessionId = options.asCopy
    ? `work-import-${randomUUID()}`
    : (options.targetSessionId?.trim() || originalSessionId)
  assertSafeSessionSegment(targetSessionId, 'targetSessionId')
  const isRemapped = targetSessionId !== originalSessionId

  return await withSessionHistoryMutation(tenantId, targetSessionId, async () => {
    const db = getDb()
    const paths = resolveEngineStoragePaths()
    const identity = getOrCreateNodeIdentity(paths.globalDir)
    const targetTenantHash = sha256Hex(tenantId)

    const conflict = await inspectExistingSession(db, paths, tenantId, targetSessionId)
    const overwrite = options.overwrite !== false

    if (conflict.exists && !overwrite) {
      throw new PortabilityError('SESSION_EXISTS', `会话 ${targetSessionId} 已存在且未允许覆盖。`, 409)
    }
    if (conflict.running && !options.stopRunningSession) {
      throw new PortabilityError(
        'SESSION_RUNNING',
        `会话 ${targetSessionId} 当前正在运行，请先停止该会话或启用 stopRunningSession 后再覆盖导入。`,
        409,
        { activeRunIds: conflict.activeRunIds },
      )
    }

    const workspacePlan = resolveWorkspaceStrategy(
      manifest,
      identity.machineFingerprint,
      defaultMaterializeDirectory(paths, tenantId, targetSessionId),
      options,
    )

    // Cross-OS case collision guard when writing files to disk
    const projectEntries = new Map<string, Uint8Array>()
    const scratchEntries = new Map<string, Uint8Array>()
    const subagentScratchEntries = new Map<string, Map<string, Uint8Array>>()

    for (const [name, data] of Object.entries(files)) {
      if (name.startsWith('workspace/project/')) {
        projectEntries.set(name.slice('workspace/project/'.length), data)
      } else if (name.startsWith('workspace/scratch/')) {
        scratchEntries.set(name.slice('workspace/scratch/'.length), data)
      } else if (name.startsWith('workspace/subagent-scratch/')) {
        const rest = name.slice('workspace/subagent-scratch/'.length)
        const slash = rest.indexOf('/')
        if (slash > 0) {
          const cid = rest.slice(0, slash)
          const rel = rest.slice(slash + 1)
          let bucket = subagentScratchEntries.get(cid)
          if (!bucket) {
            bucket = new Map()
            subagentScratchEntries.set(cid, bucket)
          }
          bucket.set(rel, data)
        }
      }
    }

    if (process.platform === 'win32' || process.platform === 'darwin') {
      const checkList = [
        ...scratchEntries.keys(),
        ...(workspacePlan.willOverwriteWorkspaceFiles ? [...projectEntries.keys()] : []),
      ]
      const collisions = detectCaseCollisions(checkList)
      if (collisions.length > 0) {
        throw new PortabilityError(
          'CASE_COLLISION',
          `工作区包含仅大小写不同的文件（${collisions[0].paths.join(' vs ')}），无法在当前操作系统上安全落盘。`,
          400,
          { collisions },
        )
      }
    }

    // Stage 2: Create rollback backup snapshot BEFORE mutating live state
    const txId = randomUUID()
    const backupDir = path.join(paths.backupRoot, txId)
    const backupFilesDir = path.join(backupDir, 'files')
    await fs.promises.mkdir(backupFilesDir, { recursive: true })
    report('backing-up', 3, 10, conflict.exists ? '正在为已有会话创建安全回滚快照…' : '正在初始化原子导入事务…')

    const existingChildren = await discoverExistingChildSessions(db, tenantId, targetSessionId)
    const previousDbSnapshot = conflict.exists
      ? await snapshotDbForSession(db, tenantId, targetSessionId, existingChildren.runIds)
      : {}

    const backup: SessionBackupRecord = {
      version: 1,
      txId,
      tenantId,
      sessionId: targetSessionId,
      createdAt: Date.now(),
      previousExisted: conflict.exists,
      previousBoundWorkspace: conflict.existingBoundWorkspace,
      previousSecurityMode: getExplicitSecurityMode(tenantId, targetSessionId) ?? null,
      previousChildSessionIds: existingChildren.childSessionIds,
      importedChildSessionIds: [],
      previousChildJsonlBackups: {},
      previousDbSnapshot,
      workspaceFiles: [],
    }

    const rootJsonlPath = path.join(paths.sessionsDir, tenantId, `${targetSessionId}.jsonl`)
    if (fs.existsSync(rootJsonlPath) && fs.lstatSync(rootJsonlPath).isFile()) {
      await fs.promises.copyFile(rootJsonlPath, path.join(backupFilesDir, 'root.jsonl'))
      backup.previousRootJsonlBackup = 'root.jsonl'
    }
    for (const oldChildId of existingChildren.childSessionIds) {
      const oldChildFile = path.join(paths.sessionsDir, tenantId, `${oldChildId}.jsonl`)
      if (fs.existsSync(oldChildFile) && fs.lstatSync(oldChildFile).isFile()) {
        const rel = `child-${sha256Hex(oldChildId).slice(0, 16)}.jsonl`
        await fs.promises.copyFile(oldChildFile, path.join(backupFilesDir, rel))
        backup.previousChildJsonlBackups[oldChildId] = rel
      }
    }
    const visualPath = path.join(paths.visualLogDir, `${visualScope({ tenantId, sessionId: targetSessionId })}.jsonl`)
    if (fs.existsSync(visualPath) && fs.lstatSync(visualPath).isFile()) {
      await fs.promises.copyFile(visualPath, path.join(backupFilesDir, 'visual.jsonl'))
      backup.previousVisualLogBackup = 'visual.jsonl'
    }

    // Parse all bundle structured sections
    const sessionJson = parseJsonSafe<Record<string, unknown>>(files['engine/session.json'], {})
    const rootRunsJson = parseJsonSafe<Array<Record<string, unknown>>>(files['engine/root-runs.json'], [])
    const planJson = parseJsonSafe<{
      todos?: Array<Record<string, unknown>>
      taskPlans?: Array<Record<string, unknown>>
      taskPlanItems?: Array<Record<string, unknown>>
      wakeConditions?: Array<Record<string, unknown>>
    }>(files['engine/plan.json'], {})
    const subagentJson = parseJsonSafe<{
      childSessionIds?: string[]
      runs?: Array<Record<string, unknown>>
      records?: Array<Record<string, unknown>>
      delegatedInputs?: Array<Record<string, unknown>>
      checkpoints?: Array<Record<string, unknown>>
      tools?: Array<Record<string, unknown>>
      toolVersions?: Array<Record<string, unknown>>
      events?: Array<Record<string, unknown>>
    }>(files['engine/subagents/tree.json'], {})
    const deliverablesJson = parseJsonSafe<{
      finalManifests?: Array<Record<string, unknown>>
      childManifests?: Array<Record<string, unknown>>
      imageBatches?: Array<Record<string, unknown>>
      generatedMediaItems?: Array<Record<string, unknown>>
      resultAssetSources?: Array<Record<string, unknown>>
    }>(files['engine/deliverables.json'], {})
    const mediaJson = parseJsonSafe<Array<Record<string, unknown>>>(files['engine/media.json'], [])
    const changesJson = parseJsonSafe<{
      fileChanges?: Array<Record<string, unknown>>
      dirChanges?: Array<Record<string, unknown>>
      snapshotRefToHash?: Record<string, string>
    }>(files['engine/changes.json'], {})
    const sessionMemoryJson = parseJsonSafe<{
      nodes?: Array<Record<string, unknown>>
      edges?: Array<Record<string, unknown>>
    }>(files['engine/memory-session.json'], {})
    const clientMeta = files['client/meta.json']
      ? parseJsonSafe<Record<string, unknown> | null>(files['client/meta.json'], null)
      : null

    // Build ID remapping maps when importing as copy / renamed session
    const sessionIdMap = new Map<string, string>([[originalSessionId, targetSessionId]])
    const runIdMap = new Map<string, string>()
    const todoIdMap = new Map<string, string>()
    const changeIdMap = new Map<string, string>()
    const mediaIdMap = new Map<string, string>()

    const originalChildIds = subagentJson.childSessionIds ?? []
    for (const oldChildId of originalChildIds) {
      const mappedChildId = isRemapped ? `subagent-${randomUUID()}` : oldChildId
      assertSafeSessionSegment(mappedChildId, 'childSessionId')
      sessionIdMap.set(oldChildId, mappedChildId)
      backup.importedChildSessionIds.push(mappedChildId)
    }

    if (isRemapped) {
      for (const r of rootRunsJson) {
        if (typeof r.runId === 'string') runIdMap.set(r.runId, randomUUID())
      }
      for (const sr of subagentJson.runs ?? []) {
        if (typeof sr.run_id === 'string') runIdMap.set(sr.run_id, randomUUID())
      }
      for (const t of planJson.todos ?? []) {
        if (typeof t.id === 'string') todoIdMap.set(t.id, randomUUID())
      }
      for (const fc of changesJson.fileChanges ?? []) {
        if (typeof fc.id === 'string') changeIdMap.set(fc.id, randomUUID())
      }
      for (const dc of changesJson.dirChanges ?? []) {
        if (typeof dc.id === 'string') changeIdMap.set(dc.id, randomUUID())
      }
      for (const m of mediaJson) {
        if (typeof m.asset_id === 'string') mediaIdMap.set(m.asset_id, randomUUID())
      }
    }

    const mapRunId = (id: unknown): unknown => (typeof id === 'string' && runIdMap.has(id) ? runIdMap.get(id) : id)
    const mapTodoId = (id: unknown): unknown => (typeof id === 'string' && todoIdMap.has(id) ? todoIdMap.get(id) : id)
    const mapChangeId = (id: unknown): unknown => (typeof id === 'string' && changeIdMap.has(id) ? changeIdMap.get(id) : id)
    const mapSessionId = (id: unknown): unknown => (typeof id === 'string' && sessionIdMap.has(id) ? sessionIdMap.get(id) : id)

    const targetScratchRoot = workspaceManager.getPath({ tenantId, sessionId: targetSessionId })
    const targetChildScratchRoots = new Map<string, string>()
    for (const oldChildId of originalChildIds) {
      const mapped = sessionIdMap.get(oldChildId)!
      targetChildScratchRoots.set(mapped, workspaceManager.getPath({ tenantId, sessionId: mapped }))
    }

    const targetRoots: PathMappingRoots = {
      workspaceRoot: workspacePlan.targetPath,
      scratchRoot: targetScratchRoot,
      childScratchRoots: targetChildScratchRoots,
    }

    // Write backup metadata before Stage 4 live mutation
    await writeFileAtomic(path.join(backupDir, 'backup.json'), JSON.stringify(backup, null, 2) + '\n')

    const warnings: string[] = []
    let casObjectsWritten = 0
    let scratchFilesWritten = 0
    let projectFilesWritten = 0
    let projectFilesRemoved = 0
    let restoredMessages = 0
    let restoredSessionMemory = 0
    let finalWorkspaceRoot: string | null = null
    let finalBindingEpoch: string | null = null

    try {
      throwIfAborted(options.signal)
      report('committing', 5, 10, '正在恢复内容寻址资产与对话历史…')

      // Rewrite JSONL helper (also collects referenced history blob hashes for target tenant re-sharding)
      const referencedHistoryBlobHashes = new Set<string>()
      const transformJsonlBytes = (rawBytes: Uint8Array | undefined, sid: string): { text: string; msgCount: number } => {
        if (!rawBytes) return { text: '', msgCount: 0 }
        const rawText = strFromU8(rawBytes)
        const lines: string[] = []
        let msgCount = 0
        for (const line of rawText.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let row: Record<string, unknown>
          try { row = JSON.parse(trimmed) as Record<string, unknown> } catch { continue }
          row.tenantId = tenantId
          row.sessionId = sid
          if (typeof row.cwd === 'string') {
            row.cwd = fromPortablePath(row.cwd, targetRoots, sessionIdMap)
          }
          if (row.storageBlobs && typeof row.storageBlobs === 'object' && !Array.isArray(row.storageBlobs)) {
            const sb = { ...(row.storageBlobs as Record<string, unknown>) }
            sb.tenant = targetTenantHash
            if (Array.isArray(sb.refs)) {
              for (const ref of sb.refs as Array<{ hash?: string }>) {
                if (typeof ref?.hash === 'string') referencedHistoryBlobHashes.add(ref.hash)
              }
            }
            row.storageBlobs = sb
          }
          if (isRemapped) {
            row = rewriteAttachmentSessionLinks(row, originalSessionId, targetSessionId)
          }
          if (row.type === 'user' || row.type === 'assistant' || row.type === 'tool' || row.type === 'system') {
            msgCount += 1
          }
          lines.push(JSON.stringify(row))
        }
        return { text: lines.length ? lines.join('\n') + '\n' : '', msgCount }
      }

      const rootTransformed = transformJsonlBytes(files['engine/history.jsonl'], targetSessionId)
      restoredMessages = rootTransformed.msgCount

      const childJsonlPayloads = new Map<string, string>()
      for (const oldChildId of originalChildIds) {
        const mappedChildId = sessionIdMap.get(oldChildId)!
        const entry = files[`engine/subagents/sessions/${oldChildId}.jsonl`]
        if (entry) {
          childJsonlPayloads.set(mappedChildId, transformJsonlBytes(entry, mappedChildId).text)
        }
      }

      // Restore history CAS blobs under targetTenantHash
      for (const hash of referencedHistoryBlobHashes) {
        const casBytes = files[`cas/sha256/${hash.slice(0, 2)}/${hash}.gz`]
        if (!casBytes) continue
        const dest = path.join(paths.blobsDir, targetTenantHash, hash.slice(0, 2), `${hash}.gz`)
        if (await writeCasBlobIfAbsent(dest, casBytes)) casObjectsWritten += 1
      }

      // Prepare SQLite statements (single atomic batch write)
      await ensurePortabilityTargetSchemas(db)
      const existingTables = new Set<string>()
      for (const t of [...SESSION_SCOPED_TABLES, 'child_artifact_manifests', ...SUBAGENT_RUN_TABLES]) {
        if (await tableExists(db, t)) existingTables.add(t)
      }

      const sqlStatements: InStatement[] = buildDeleteStatements(
        tenantId,
        targetSessionId,
        existingChildren.runIds,
        existingTables,
      )

      // 1. sessions + toolkits + fork lineage
      const importedMeta: Record<string, unknown> = (sessionJson.metadata && typeof sessionJson.metadata === 'object' && !Array.isArray(sessionJson.metadata))
        ? { ...(sessionJson.metadata as Record<string, unknown>) }
        : {}
      if (
        manifest.workspace.reference?.originalPath
        && workspacePlan.targetPath
        && manifest.workspace.reference.originalPath !== workspacePlan.targetPath
      ) {
        importedMeta.workspaceRelocated = {
          from: manifest.workspace.reference.originalPath,
          to: workspacePlan.targetPath,
          importedAt: Date.now(),
        }
      }
      sqlStatements.push({
        sql: 'INSERT OR REPLACE INTO sessions (session_id, tenant_id, agent_id, metadata, created_at) VALUES (?, ?, ?, ?, ?)',
        args: [
          targetSessionId,
          tenantId,
          sessionJson.agentId == null ? null : String(sessionJson.agentId),
          Object.keys(importedMeta).length ? JSON.stringify(importedMeta) : null,
          Number(sessionJson.createdAt ?? Math.floor(Date.now() / 1000)),
        ],
      })
      if (Array.isArray(sessionJson.toolkits) && sessionJson.toolkits.length > 0) {
        sqlStatements.push({
          sql: 'INSERT OR REPLACE INTO session_toolkits (tenant_id, session_id, toolkits) VALUES (?, ?, ?)',
          args: [tenantId, targetSessionId, JSON.stringify(sessionJson.toolkits)],
        })
      }
      if (sessionJson.forkOrigin && typeof sessionJson.forkOrigin === 'object') {
        const fo = sessionJson.forkOrigin as Record<string, unknown>
        sqlStatements.push({
          sql: `INSERT OR REPLACE INTO conversation_forks
            (tenant_id, session_id, source_session_id, source_title, source_turn_id, source_run_id, source_assistant_message_id,
             mapped_turn_id, mapped_run_id, mapped_assistant_message_id, inherited_seq_watermark, inherited_turn_count, forked_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            tenantId, targetSessionId,
            String(fo.sourceSessionId ?? originalSessionId),
            fo.sourceTitle == null ? null : String(fo.sourceTitle),
            fo.sourceTurnId == null ? null : String(fo.sourceTurnId),
            fo.sourceRunId == null ? null : String(fo.sourceRunId),
            fo.sourceAssistantMessageId == null ? null : String(fo.sourceAssistantMessageId),
            fo.mappedTurnId == null ? null : String(fo.mappedTurnId),
            fo.mappedRunId == null ? null : String(fo.mappedRunId),
            fo.mappedAssistantMessageId == null ? null : String(fo.mappedAssistantMessageId),
            fo.inheritedSeqWatermark == null ? null : Number(fo.inheritedSeqWatermark),
            fo.inheritedTurnCount == null ? null : Number(fo.inheritedTurnCount),
            Number(fo.forkedAt ?? Date.now()),
          ],
        })
      }

      // 2. root_runs
      for (const run of rootRunsJson) {
        const mappedRunId = String(mapRunId(run.runId) ?? randomUUID())
        const turnId = String(run.turnId ?? mappedRunId)
        const stateObj = {
          ...run,
          tenantId,
          sessionId: targetSessionId,
          runId: mappedRunId,
          turnId,
          status: run.status === 'running' || run.status === 'waiting' ? 'interrupted' : (run.status ?? 'succeeded'),
          pending: [],
        }
        delete (stateObj as Record<string, unknown>).seq
        sqlStatements.push({
          sql: 'INSERT OR REPLACE INTO root_runs (tenant_id, session_id, run_id, turn_id, state) VALUES (?, ?, ?, ?, ?)',
          args: [tenantId, targetSessionId, mappedRunId, turnId, JSON.stringify(stateObj)],
        })
      }

      // 3. todos + task_plans + task_plan_items + wake_conditions
      if (planJson.todos?.length) {
        const mappedTodos = planJson.todos.map(t => ({
          ...t,
          id: String(mapTodoId(t.id)),
          tenant_id: tenantId,
          session_id: targetSessionId,
        }))
        sqlStatements.push(...buildGenericInsertStatements('todos', mappedTodos))
      }
      if (planJson.taskPlans?.length) {
        const mappedPlans = planJson.taskPlans.map(p => ({
          ...p,
          tenant_id: tenantId,
          session_id: targetSessionId,
        }))
        sqlStatements.push(...buildGenericInsertStatements('task_plans', mappedPlans))
      }
      if (planJson.taskPlanItems?.length) {
        const mappedItems = planJson.taskPlanItems.map(item => ({
          ...item,
          tenant_id: tenantId,
          session_id: targetSessionId,
          todo_id: String(mapTodoId(item.todo_id)),
          parent_id: item.parent_id == null ? null : String(mapTodoId(item.parent_id)),
        }))
        sqlStatements.push(...buildGenericInsertStatements('task_plan_items', mappedItems))
      }
      if (planJson.wakeConditions?.length) {
        const mappedWake = planJson.wakeConditions.map(w => ({
          ...w,
          tenant_id: tenantId,
          session_id: targetSessionId,
          todo_id: String(mapTodoId(w.todo_id)),
        }))
        sqlStatements.push(...buildGenericInsertStatements('task_plan_wake_conditions', mappedWake))
      }

      // 4. Subagent tree + subagent payloads CAS re-sharding
      const referencedSubagentPayloadHashes = new Set<string>()
      if (subagentJson.runs?.length) {
        const mappedRuns = subagentJson.runs.map(r => {
          let snapshotObj: Record<string, unknown> = {}
          if (typeof r.snapshot === 'string') {
            try { snapshotObj = JSON.parse(r.snapshot) } catch { /* ignore */ }
          }
          const restoredSnapshot = restoreSubagentSnapshotPaths(
            snapshotObj, targetRoots, tenantId, targetTenantHash, sessionIdMap, runIdMap, referencedSubagentPayloadHashes,
          )
          return {
            ...r,
            tenant_id: tenantId,
            run_id: String(mapRunId(r.run_id)),
            parent_session_id: String(mapSessionId(r.parent_session_id)),
            child_session_id: String(mapSessionId(r.child_session_id)),
            snapshot: JSON.stringify(restoredSnapshot),
          }
        })
        sqlStatements.push(...buildGenericInsertStatements('subagent_runs', mappedRuns))
      }
      if (subagentJson.records?.length) {
        const mapped = subagentJson.records.map(r => {
          let recStr = String(r.record ?? '{}')
          try {
            const parsed = JSON.parse(recStr) as Record<string, unknown>
            recStr = JSON.stringify(
              restoreSubagentSnapshotPaths(parsed, targetRoots, tenantId, targetTenantHash, sessionIdMap, runIdMap, referencedSubagentPayloadHashes),
            )
          } catch { /* ignore */ }
          return { ...r, tenant_id: tenantId, run_id: String(mapRunId(r.run_id)), record: recStr }
        })
        sqlStatements.push(...buildGenericInsertStatements('subagent_records', mapped))
      }
      const remapSimpleSubagentTable = (table: string, rows: Array<Record<string, unknown>> | undefined, jsonField?: string) => {
        if (!rows?.length) return
        const mapped = rows.map(r => {
          const out: Record<string, unknown> = { ...r, tenant_id: tenantId, run_id: String(mapRunId(r.run_id)) }
          if (jsonField && typeof out[jsonField] === 'string') {
            try {
              const parsed = JSON.parse(out[jsonField] as string)
              out[jsonField] = JSON.stringify(rewriteSubagentPayloadTenants(parsed, targetTenantHash, referencedSubagentPayloadHashes))
            } catch { /* ignore */ }
          }
          return out
        })
        sqlStatements.push(...buildGenericInsertStatements(table, mapped))
      }
      remapSimpleSubagentTable('subagent_delegated_inputs', subagentJson.delegatedInputs, 'anchor')
      remapSimpleSubagentTable('subagent_checkpoints', subagentJson.checkpoints)
      remapSimpleSubagentTable('subagent_tools', subagentJson.tools, 'summary')
      remapSimpleSubagentTable('subagent_tool_versions', subagentJson.toolVersions, 'detail')
      remapSimpleSubagentTable('subagent_events', subagentJson.events, 'event')

      const payloadsDir = await resolveSubagentPayloadsDir(db)
      if (payloadsDir && referencedSubagentPayloadHashes.size > 0) {
        for (const hash of referencedSubagentPayloadHashes) {
          const casBytes = files[`cas/sha256/${hash.slice(0, 2)}/${hash}.gz`]
          if (!casBytes) continue
          const dest = path.join(payloadsDir, targetTenantHash, hash.slice(0, 2), `${hash}.gz`)
          if (await writeCasBlobIfAbsent(dest, casBytes)) casObjectsWritten += 1
        }
      }

      // 5. Deliverables + result-assets CAS
      const referencedResultHashes = new Set<string>()
      const collectSha = (items: unknown) => {
        if (!Array.isArray(items)) return
        for (const it of items) {
          const h = (it as { sha256?: unknown })?.sha256
          if (typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)) referencedResultHashes.add(h)
        }
      }

      if (deliverablesJson.finalManifests?.length) {
        const mapped = deliverablesJson.finalManifests.map(r => {
          let items: unknown = []
          let fr: unknown = null
          if (typeof r.items === 'string') { try { items = JSON.parse(r.items) } catch { /* ignore */ } }
          if (typeof r.final_result === 'string') { try { fr = JSON.parse(r.final_result) } catch { /* ignore */ } }
          const restoredItems = restoreFinalResultItems(items, targetRoots, sessionIdMap, runIdMap)
          const restoredFr = fr ? restoreFinalResultObject(fr, targetSessionId, targetRoots, sessionIdMap, runIdMap) : null
          collectSha(restoredItems)
          if (restoredFr && typeof restoredFr === 'object') {
            collectSha((restoredFr as { items?: unknown }).items)
            collectSha((restoredFr as { imageInputs?: unknown }).imageInputs)
          }
          return {
            ...r,
            tenant_id: tenantId,
            session_id: targetSessionId,
            run_id: String(mapRunId(r.run_id)),
            items: JSON.stringify(restoredItems),
            final_result: restoredFr ? JSON.stringify(restoredFr) : null,
          }
        })
        sqlStatements.push(...buildGenericInsertStatements('final_result_manifests', mapped))
      }
      if (deliverablesJson.childManifests?.length) {
        const mapped = deliverablesJson.childManifests.map(r => {
          let items: unknown = []
          if (typeof r.items === 'string') { try { items = JSON.parse(r.items) } catch { /* ignore */ } }
          const restoredItems = restoreFinalResultItems(items, targetRoots, sessionIdMap, runIdMap)
          collectSha(restoredItems)
          return {
            ...r,
            tenant_id: tenantId,
            parent_session_id: targetSessionId,
            child_session_id: String(mapSessionId(r.child_session_id)),
            run_id: String(mapRunId(r.run_id)),
            root_run_id: String(mapRunId(r.root_run_id)),
            items: JSON.stringify(restoredItems),
          }
        })
        sqlStatements.push(...buildGenericInsertStatements('child_artifact_manifests', mapped))
      }
      if (deliverablesJson.imageBatches?.length) {
        const mapped = deliverablesJson.imageBatches.map(r => {
          let fr: unknown = null
          if (typeof r.final_result === 'string') { try { fr = JSON.parse(r.final_result) } catch { /* ignore */ } }
          const restoredFr = fr ? restoreFinalResultObject(fr, targetSessionId, targetRoots, sessionIdMap, runIdMap) : null
          if (restoredFr && typeof restoredFr === 'object') {
            collectSha((restoredFr as { items?: unknown }).items)
            collectSha((restoredFr as { imageInputs?: unknown }).imageInputs)
          }
          return {
            ...r,
            tenant_id: tenantId,
            session_id: targetSessionId,
            run_id: String(mapRunId(r.run_id)),
            final_result: restoredFr ? JSON.stringify(restoredFr) : String(r.final_result ?? '{}'),
          }
        })
        sqlStatements.push(...buildGenericInsertStatements('generated_image_batches', mapped))
      }
      if (deliverablesJson.generatedMediaItems?.length) {
        const mapped = deliverablesJson.generatedMediaItems.map(r => ({
          ...r,
          tenant_id: tenantId,
          session_id: targetSessionId,
          run_id: String(mapRunId(r.run_id)),
        }))
        sqlStatements.push(...buildGenericInsertStatements('generated_media_items', mapped))
      }
      if (deliverablesJson.resultAssetSources?.length) {
        const mapped = deliverablesJson.resultAssetSources.map(r => ({
          ...r,
          tenant_id: tenantId,
          session_id: targetSessionId,
          source_change_id: r.source_change_id == null ? null : String(mapChangeId(r.source_change_id)),
        }))
        sqlStatements.push(...buildGenericInsertStatements('result_asset_sources', mapped))
      }

      for (const hash of referencedResultHashes) {
        const casBytes = files[`cas/sha256/${hash.slice(0, 2)}/${hash}`]
        if (!casBytes) continue
        const dest = path.join(paths.resultAssetsDir, targetTenantHash, hash.slice(0, 2), hash)
        if (await writeCasBlobIfAbsent(dest, casBytes)) casObjectsWritten += 1
      }

      // 6. Media Assets
      if (mediaJson.length > 0) {
        const mappedMedia = mediaJson.map(r => ({
          ...r,
          asset_id: String(isRemapped ? (mediaIdMap.get(String(r.asset_id)) ?? randomUUID()) : r.asset_id),
          tenant_id: tenantId,
          session_id: targetSessionId,
          source_result_run_id: r.source_result_run_id == null ? null : String(mapRunId(r.source_result_run_id)),
        }))
        sqlStatements.push(...buildGenericInsertStatements('session_media_assets', mappedMedia))
        for (const r of mediaJson) {
          const hash = String(r.sha256 ?? '')
          if (!/^[a-f0-9]{64}$/.test(hash)) continue
          const casBytes = files[`cas/sha256/${hash.slice(0, 2)}/${hash}`]
          if (!casBytes) continue
          const dest = path.join(paths.mediaAssetsDir, 'blobs', hash.slice(0, 2), hash)
          if (await writeCasBlobIfAbsent(dest, casBytes)) casObjectsWritten += 1
        }
      }

      // 7. File Changes & Snapshots
      if (changesJson.fileChanges?.length) {
        const mappedChanges = changesJson.fileChanges.map(r => {
          let createdDirs = r.created_directories
          if (typeof createdDirs === 'string' && createdDirs) {
            try {
              const parsed = JSON.parse(createdDirs)
              if (Array.isArray(parsed)) {
                createdDirs = JSON.stringify(parsed.map(d => (
                  d && typeof d === 'object' && typeof (d as { path?: unknown }).path === 'string'
                    ? { ...(d as Record<string, unknown>), path: fromPortablePath((d as { path: string }).path, targetRoots, sessionIdMap) }
                    : d
                )))
              }
            } catch { /* ignore */ }
          }
          return {
            ...r,
            id: String(mapChangeId(r.id)),
            tenant_id: tenantId,
            session_id: targetSessionId,
            run_id: r.run_id == null ? null : String(mapRunId(r.run_id)),
            producer_child_session_id: r.producer_child_session_id == null ? null : String(mapSessionId(r.producer_child_session_id)),
            producer_run_id: r.producer_run_id == null ? null : String(mapRunId(r.producer_run_id)),
            path: typeof r.path === 'string' ? fromPortablePath(r.path, targetRoots, sessionIdMap) : r.path,
            created_directories: createdDirs,
          }
        })
        sqlStatements.push(...buildGenericInsertStatements('file_changes', mappedChanges, true))

        for (const [ref, hash] of Object.entries(changesJson.snapshotRefToHash ?? {})) {
          if (!/^[a-zA-Z0-9:_-]+\.bin$/.test(ref) || !/^[a-f0-9]{64}$/.test(hash)) continue
          const casBytes = files[`cas/sha256/${hash.slice(0, 2)}/${hash}`]
          if (!casBytes) continue
          const dest = path.join(paths.changeSnapshotsDir, ref)
          if (await writeCasBlobIfAbsent(dest, casBytes)) casObjectsWritten += 1
        }
      }
      if (changesJson.dirChanges?.length) {
        const mappedDirs = changesJson.dirChanges.map(r => ({
          ...r,
          id: String(mapChangeId(r.id)),
          tenant_id: tenantId,
          session_id: targetSessionId,
          run_id: r.run_id == null ? null : String(mapRunId(r.run_id)),
          path: typeof r.path === 'string' ? fromPortablePath(r.path, targetRoots, sessionIdMap) : r.path,
        }))
        sqlStatements.push(...buildGenericInsertStatements('created_directory_changes', mappedDirs, true))
      }

      // Execute single atomic SQLite transaction!
      report('committing', 7, 10, '正在原子提交会话索引与协调表…')
      await db.batch(sqlStatements, 'write')

      // Atomically write root JSONL, child JSONLs, and visual log
      if (rootTransformed.text) {
        await writeFileAtomic(rootJsonlPath, rootTransformed.text)
      } else {
        await fs.promises.unlink(rootJsonlPath).catch(() => undefined)
      }
      // Clean up stale old child JSONLs that are no longer part of the imported session
      for (const oldChildId of existingChildren.childSessionIds) {
        if (!childJsonlPayloads.has(oldChildId)) {
          await fs.promises.unlink(path.join(paths.sessionsDir, tenantId, `${oldChildId}.jsonl`)).catch(() => undefined)
        }
      }
      for (const [mappedChildId, text] of childJsonlPayloads.entries()) {
        await writeFileAtomic(path.join(paths.sessionsDir, tenantId, `${mappedChildId}.jsonl`), text)
      }

      if (files['engine/visual-log.jsonl']) {
        await writeFileAtomic(visualPath, files['engine/visual-log.jsonl'])
      } else {
        await fs.promises.unlink(visualPath).catch(() => undefined)
      }

      // Security mode
      const importedSec = sessionJson.securityMode as SecurityMode | null | undefined
      if (importedSec) setSecurityMode(tenantId, targetSessionId, importedSec)
      else clearSecurityMode(tenantId, targetSessionId)

      // Session-scoped memory (strictly scope='session')
      const memDb = peekMemoryDb()
      if (memDb && sessionMemoryJson.nodes?.length && (await tableExists(memDb, 'memory_nodes'))) {
        const memStmts: InStatement[] = [
          { sql: "DELETE FROM memory_nodes WHERE tenant_id = ? AND scope = 'session' AND session_id = ?", args: [tenantId, targetSessionId] },
        ]
        const nodeIdMap = new Map<string, string>()
        const mappedNodes = sessionMemoryJson.nodes.map(n => {
          const newId = isRemapped ? randomUUID() : String(n.id)
          nodeIdMap.set(String(n.id), newId)
          return { ...n, id: newId, tenant_id: tenantId, scope: 'session', session_id: targetSessionId }
        })
        memStmts.push(...buildGenericInsertStatements('memory_nodes', mappedNodes))
        if (sessionMemoryJson.edges?.length && (await tableExists(memDb, 'memory_edges'))) {
          const mappedEdges = sessionMemoryJson.edges.map(e => ({
            ...e,
            id: isRemapped ? randomUUID() : String(e.id),
            tenant_id: tenantId,
            source_id: nodeIdMap.get(String(e.source_id)) ?? String(e.source_id),
            target_id: nodeIdMap.get(String(e.target_id)) ?? String(e.target_id),
          }))
          memStmts.push(...buildGenericInsertStatements('memory_edges', mappedEdges))
        }
        await memDb.batch(memStmts, 'write')
        restoredSessionMemory = mappedNodes.length
      }

      // Stage 4B: Workspace sync & binding
      report('syncing-workspace', 8, 10, '正在同步工作区与附件…')

      // Always sync session private scratch (including .ae/attachments/) when present or overwriting managed session
      if (scratchEntries.size > 0 || (conflict.exists && manifest.workspace.scratchIncluded)) {
        const scratchSync = await diffSyncDirectory(
          targetScratchRoot,
          scratchEntries,
          backupFilesDir,
          backup.workspaceFiles,
          { removeStaleFiles: conflict.exists, isProjectDir: false },
        )
        scratchFilesWritten += scratchSync.written
      }
      // Sync child subagent scratch directories
      for (const [oldChildId, childFiles] of subagentScratchEntries.entries()) {
        const mappedChildId = sessionIdMap.get(oldChildId) ?? oldChildId
        const childDir = targetChildScratchRoots.get(mappedChildId) ?? workspaceManager.getPath({ tenantId, sessionId: mappedChildId })
        const childSync = await diffSyncDirectory(
          childDir,
          childFiles,
          backupFilesDir,
          backup.workspaceFiles,
          { removeStaleFiles: conflict.exists, isProjectDir: false },
        )
        scratchFilesWritten += childSync.written
      }

      // Bound project workspace resolution (L1 / L2 / L3 / scratch-only / skip)
      if (workspacePlan.kind === 'local-direct-ref' || workspacePlan.kind === 'smart-relink') {
        const boundDir = workspacePlan.targetPath!
        if (workspacePlan.willOverwriteWorkspaceFiles && projectEntries.size > 0) {
          const projSync = await diffSyncDirectory(
            boundDir,
            projectEntries,
            backupFilesDir,
            backup.workspaceFiles,
            { removeStaleFiles: true, isProjectDir: true },
          )
          projectFilesWritten = projSync.written
          projectFilesRemoved = projSync.removed
        }
        const snap = workspaceManager.bindSnapshot({ tenantId, sessionId: targetSessionId }, boundDir)
        finalWorkspaceRoot = snap.root
        finalBindingEpoch = snap.epoch
      } else if (workspacePlan.kind === 'materialize' && workspacePlan.targetPath) {
        await fs.promises.mkdir(workspacePlan.targetPath, { recursive: true })
        if (projectEntries.size > 0) {
          const projSync = await diffSyncDirectory(
            workspacePlan.targetPath,
            projectEntries,
            backupFilesDir,
            backup.workspaceFiles,
            { removeStaleFiles: conflict.exists, isProjectDir: true },
          )
          projectFilesWritten = projSync.written
          projectFilesRemoved = projSync.removed
        }
        const snap = workspaceManager.bindSnapshot({ tenantId, sessionId: targetSessionId }, workspacePlan.targetPath)
        finalWorkspaceRoot = snap.root
        finalBindingEpoch = snap.epoch
      } else {
        workspaceManager.clearBinding({ tenantId, sessionId: targetSessionId })
        finalWorkspaceRoot = null
        finalBindingEpoch = null
      }

      // Persist final backup record (now including exact workspaceFiles list for one-click rollback!)
      await writeFileAtomic(path.join(backupDir, 'backup.json'), JSON.stringify(backup, null, 2) + '\n')
      invalidateSessionHistory(tenantId, targetSessionId)
      void pruneOldBackups(paths.backupRoot)

      report('done', 10, 10, '会话导入完成。')
      return {
        txId,
        sessionId: targetSessionId,
        originalSessionId,
        overwritten: conflict.exists,
        rollbackAvailable: true,
        workspaceResolution: workspacePlan.kind,
        workspaceRoot: finalWorkspaceRoot,
        bindingEpoch: finalBindingEpoch,
        restored: {
          messages: restoredMessages,
          subagents: subagentJson.runs?.length ?? 0,
          rootRuns: rootRunsJson.length,
          todos: planJson.todos?.length ?? 0,
          deliverables: deliverablesJson.finalManifests?.length ?? 0,
          mediaAssets: mediaJson.length,
          fileChanges: changesJson.fileChanges?.length ?? 0,
          sessionMemoryNodes: restoredSessionMemory,
          casObjects: casObjectsWritten,
          scratchFilesWritten,
          projectFilesWritten,
          projectFilesRemoved,
        },
        clientMeta,
        warnings,
        durationMs: Date.now() - startedAt,
      }
    } catch (error) {
      // Automatic full rollback on any failure during Stage 4 commit!
      try {
        await restoreBackupRecord(db, paths, backupDir, backup)
      } catch {
        /* preserve original failure */
      }
      throw error
    }
  })
}

/**
 * One-click rollback of a previously committed import transaction (`txId`).
 * Restores the exact pre-overwrite SQLite state, JSONL history, workspace binding,
 * and every overwritten/removed workspace file.
 */
export async function rollbackImportedSession(
  tenantId: string,
  txId: string,
): Promise<RollbackImportResult> {
  assertSafeSessionSegment(tenantId, 'tenantId')
  assertSafeSessionSegment(txId, 'txId')

  const paths = resolveEngineStoragePaths()
  const backupDir = path.join(paths.backupRoot, txId)
  const backupFile = path.join(backupDir, 'backup.json')
  if (!fs.existsSync(backupFile)) {
    throw new PortabilityError('ROLLBACK_NOT_FOUND', `未找到可撤回的导入事务快照：${txId}`, 404)
  }

  const backup = JSON.parse(await fs.promises.readFile(backupFile, 'utf8')) as SessionBackupRecord
  if (backup.tenantId !== tenantId) {
    throw new PortabilityError('ROLLBACK_NOT_FOUND', '导入事务不属于当前租户。', 404)
  }

  return await withSessionHistoryMutation(tenantId, backup.sessionId, async () => {
    const db = getDb()
    const result = await restoreBackupRecord(db, paths, backupDir, backup)
    invalidateSessionHistory(tenantId, backup.sessionId)
    await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
    return result
  })
}
