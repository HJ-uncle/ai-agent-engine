import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Client } from '@libsql/client'
import type { AgentContext, ConversationHistory, Message } from '../../core/agent-context/types.js'
import { serviceForOwner } from '../../core/collaboration/execution-owner.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { MAX_RESULT_ASSET_BYTES, MAX_RESULT_ITEMS, MAX_RESULT_TOTAL_BYTES, type FinalResult, type FinalResultItem } from '../../core/final-result.js'
import { MAX_IMAGE_REFERENCES, MAX_IMAGE_REFERENCE_BYTES, type ImageReference } from '../../core/image-generation/client.js'
import { workspaceManager } from '../../workspace/index.js'
import { getDb } from '../sqlite/db.js'
import { rootRunStore } from '../root-runs/index.js'
import { sessionMediaAssets } from '../media-assets/index.js'
import { withHistoryLock } from '../conversation/serialization.js'
import { resultAssetIsBinary, resultAssetMimeType } from './content-type.js'
import { ImageThumbnailCache, ImageThumbnailError, supportsThumbnailMime, type StoredImageThumbnail } from './image-thumbnail.js'
import { resultImageExtension, resultToolImages } from './tool-images.js'
import { SubagentStore } from '../../core/subagent/store.js'
import type { CollaborationBinding } from '../../core/collaboration/types.js'
import { canonicalFilePathSync } from '../../shared/file-version.js'

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const schemas = new WeakMap<Client, Promise<void>>()

export type ChildArtifactFileInput = { path: string; name?: string; expectedHash?: string }
export type ChildArtifactInput = { childSessionId: string; runId: string; artifactId: string; name?: string }
export type ResultFileInput = ChildArtifactFileInput | { toolCallId: string; imageIndex?: number; name?: string } | ChildArtifactInput
export interface ChildArtifactManifest { childSessionId: string; runId: string; items: FinalResultItem[] }
export const TOOL_RESULT_IMAGE_ASSETS = '__aetherResultImageAssets'
export class StaleFinalDeliveryError extends Error {
  readonly code = 'FINAL_DELIVERY_STALE'
  constructor(readonly paths: string[]) {
    super('Staged final files changed or became unavailable. Validate the intended final versions and replace the full deliver_files list, or clear it with items:[]: ' + paths.join(', '))
    this.name = 'StaleFinalDeliveryError'
  }
}
interface Scope { tenantId: string; sessionId: string; runId: string; turnId: string; attemptId: string }
type OwnedContext = Pick<AgentContext, 'tenantId' | 'sessionId' | 'rootRunId' | 'turnId' | 'executionOwner' | 'signal'>

/** Model arguments never choose an owner. Child work is explicitly selected by its root. */
function ownedScope(ctx: OwnedContext): Scope {
  throwIfAborted(ctx.signal)
  if (!ctx.executionOwner) throw new Error('Final delivery requires an active root execution')
  const owner = serviceForOwner(ctx.executionOwner)
  owner.assertDispatch(ctx.executionOwner)
  const binding = owner.record(ctx.executionOwner).binding
  if (binding.kind !== 'root' || binding.tenantId !== ctx.tenantId || binding.rootSessionId !== ctx.sessionId
    || binding.rootRunId !== ctx.rootRunId || binding.turnId !== ctx.turnId) throw new Error('Final delivery owner mismatch')
  return { tenantId: ctx.tenantId, sessionId: ctx.sessionId, runId: binding.rootRunId, turnId: binding.turnId, attemptId: binding.rootAttemptId }
}

async function ready(db: Client): Promise<void> {
  let promise = schemas.get(db)
  if (!promise) {
    promise = db.batch([`CREATE TABLE IF NOT EXISTS final_result_manifests (
      tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL, items TEXT NOT NULL, final_result TEXT,
      PRIMARY KEY (tenant_id, session_id, run_id))`,
      `CREATE TABLE IF NOT EXISTS child_artifact_manifests (
        tenant_id TEXT NOT NULL, parent_session_id TEXT NOT NULL, child_session_id TEXT NOT NULL,
        run_id TEXT NOT NULL, root_run_id TEXT NOT NULL, root_attempt_id TEXT NOT NULL,
        report_key TEXT NOT NULL, input_hash TEXT NOT NULL, items TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,child_session_id,run_id,report_key))`,
      `CREATE TABLE IF NOT EXISTS generated_image_batches (
        tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL, assistant_message_id TEXT NOT NULL, final_result TEXT NOT NULL, PRIMARY KEY(tenant_id,session_id,run_id))`,
      `CREATE INDEX IF NOT EXISTS idx_image_batch_user ON generated_image_batches(tenant_id,user_message_id)`,
      `CREATE INDEX IF NOT EXISTS idx_image_batch_assistant ON generated_image_batches(tenant_id,assistant_message_id)`,
      `CREATE TABLE IF NOT EXISTS generated_media_items (
        tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        items TEXT NOT NULL, PRIMARY KEY(tenant_id,session_id,run_id))`,
      `CREATE TABLE IF NOT EXISTS result_asset_sources (
        tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, asset_id TEXT NOT NULL, source_change_id TEXT,
        PRIMARY KEY(tenant_id,session_id,asset_id))`], 'write').then(() => {})
    schemas.set(db, promise)
    promise.catch(() => { if (schemas.get(db) === promise) schemas.delete(db) })
  }
  await promise
}

/** Older single-image manifests attach all inputs to their image. In a batch only the owning frame may expose them. */
function hasPublishedInput(result: FinalResult, available: FinalResultItem[], assetId: string): boolean {
  return result.items.some(item => item.imageFrame)
    ? available.some(item => item.imageFrame?.inputAssetIds.includes(assetId))
    : available.some(item => item.kind === 'image')
}

/** Source files may be replaced or deleted after delivery; only these private bytes are served. */
export class FinalResultStore {
  private readonly thumbnails: ImageThumbnailCache
  constructor(private readonly options: { db?: Client; root?: string } = {}) {
    this.thumbnails = new ImageThumbnailCache(() => path.join(path.dirname(this.root), 'result-thumbnails'))
  }
  private get db(): Client { return this.options.db ?? getDb() }
  private get root(): string { return this.options.root ?? path.join(path.dirname(path.resolve(process.env.DATA_DIR ?? './data/agent.db')), 'result-assets') }

  private async sourceForFile(ctx: AgentContext, item: FinalResultItem): Promise<string | null> {
    const db = this.db
    if (!(await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_changes'")).rows.length) return null
    const row = (await db.execute({ sql: `SELECT id,new_hash,status FROM file_changes WHERE tenant_id=? AND session_id=?
      AND status!='reverted' AND path${process.platform === 'win32' ? ' COLLATE NOCASE' : ''}=? ORDER BY seq DESC LIMIT 1`,
      args: [ctx.tenantId, ctx.rootSessionId ?? ctx.parentSessionId ?? ctx.sessionId, item.path] })).rows[0]
    // An explicit null also matters: a manually recreated file must not later
    // acquire the provenance of a previously rolled back identical version.
    return row && row.status !== 'reverted' && row.new_hash === `sha256:${item.sha256}` ? String(row.id) : null
  }

  private async rememberSource(tenantId: string, sessionId: string, assetId: string, sourceChangeId: string | null): Promise<void> {
    await ready(this.db)
    await this.db.execute({ sql: `INSERT INTO result_asset_sources(tenant_id,session_id,asset_id,source_change_id) VALUES(?,?,?,?)`,
      args: [tenantId, sessionId, assetId, sourceChangeId] })
  }

  /** A retained copy is not a second publication: a reverted producing version
   * must disappear even when a different file blocks truncating the transcript.
   * Read the durable change status, so a crash between file rollback and an HTTP
   * response cannot leave an independent revocation flag out of sync. */
  private async revokedAssets(tenantId: string, results: Array<Pick<FinalResult, 'sessionId' | 'turnId' | 'runId' | 'publishedAt' | 'items'>>): Promise<Map<string, Set<string>>> {
    const revoked = new Map<string, Set<string>>()
    if (!results.some(result => result.items.length)) return revoked
    const db = this.db
    await ready(db)
    if (!(await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_changes'")).rows.length) return revoked
    const identity = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)
    for (const sessionId of new Set(results.map(result => result.sessionId))) {
      const sessionResults = results.filter(result => result.sessionId === sessionId)
      const items = sessionResults.flatMap(result => result.items)
      const sources = new Map((await db.execute({ sql: `SELECT asset_id,source_change_id FROM result_asset_sources
        WHERE tenant_id=? AND session_id=? AND asset_id IN (SELECT value FROM json_each(?))`,
        args: [tenantId, sessionId, JSON.stringify(items.flatMap(item => [item.assetId, ...(item.producerArtifactId ? [item.producerArtifactId] : [])]))] })).rows
        .map(row => [String(row.asset_id), row.source_change_id === null ? null : String(row.source_change_id)]))
      const changes = (await db.execute({ sql: `SELECT id,path,new_hash,status,turn_id,producer_run_id,created_at FROM file_changes
        WHERE tenant_id=? AND session_id=? AND (id IN (SELECT value FROM json_each(?))
          OR new_hash IN (SELECT value FROM json_each(?))) ORDER BY seq DESC`,
        args: [tenantId, sessionId, JSON.stringify([...sources.values()].filter(Boolean)), JSON.stringify(items.map(item => `sha256:${item.sha256}`))] })).rows
      const legacyReports = items.some(item => item.producerArtifactId && !sources.has(item.assetId) && !sources.has(item.producerArtifactId))
        ? (await db.execute({ sql: `SELECT created_at,items FROM child_artifact_manifests WHERE tenant_id=? AND parent_session_id=?
          AND run_id IN (SELECT value FROM json_each(?))`, args: [tenantId, sessionId, JSON.stringify(items.flatMap(item => item.producerRunId ? [item.producerRunId] : []))] })).rows : []
      for (const result of sessionResults) {
        const assets = new Set<string>()
        for (const item of result.items) {
          if (item.path.startsWith('tool-result/')) continue
          const file = identity(item.path)
          const sourceKey = sources.has(item.assetId) ? item.assetId : item.producerArtifactId && sources.has(item.producerArtifactId) ? item.producerArtifactId : undefined
          const sourceId = sourceKey ? sources.get(sourceKey) : undefined
          const report = sourceKey === undefined && item.producerArtifactId ? legacyReports.find(row =>
            (JSON.parse(String(row.items)) as FinalResultItem[]).some(candidate => candidate.assetId === item.producerArtifactId)) : undefined
          // Older manifests lack exact provenance. Infer the producing version
          // across turns, bounded by the child report or root publication time.
          // A later re-delivery does not make the same undone file valid again.
          const producing = sourceKey !== undefined ? sourceId ? changes.find(change => change.id === sourceId) : undefined
            : changes.find(change => Number(change.created_at) <= Number(report?.created_at ?? result.publishedAt)
              && (!item.producerRunId || change.producer_run_id === item.producerRunId)
              && change.new_hash === `sha256:${item.sha256}` && identity(String(change.path)) === file)
          if (producing?.status === 'reverted') assets.add(item.assetId)
        }
        if (assets.size) revoked.set(result.runId, assets)
      }
    }
    return revoked
  }

  /** A page containing the genuine user turn is sufficient to replay previously completed frames
   * while its answer is running, failed or cancelled. Never synthesize an entry for an absent turn
   * or silently resurrect a deleted assistant publication from an otherwise successful run. */
  private async withImageCheckpoints(tenantId: string, sessionId: string, messages: Message[]): Promise<Message[]> {
    const ids = messages.flatMap(m => m.id && (m.role === 'user' || m.role === 'assistant') ? [m.id] : [])
    if (!ids.length) return messages
    const db = this.db, selector = JSON.stringify(ids)
    await ready(db)
    const rows = (await db.execute({ sql: `SELECT turn_id,run_id,attempt_id,user_message_id,assistant_message_id,final_result FROM generated_image_batches
      WHERE tenant_id=? AND session_id=? AND (user_message_id IN (SELECT value FROM json_each(?)) OR assistant_message_id IN (SELECT value FROM json_each(?)))`,
      args: [tenantId, sessionId, selector, selector] })).rows
    if (!rows.length) return messages
    const out = [...messages]
    for (const row of rows) {
      const result: FinalResult = JSON.parse(String(row.final_result)), run = await rootRunStore.get(tenantId, result.runId)
      // A completed turn has its own final answer (including separately requested documents). Never resurrect a deleted answer.
      if (!run || run.status === 'succeeded' || run.sessionId !== sessionId || run.turnId !== row.turn_id ||
        run.attemptId !== row.attempt_id || run.userMessageId !== row.user_message_id || run.assistantMessageId !== row.assistant_message_id) continue
      const anchor = out.findIndex(m => m.role === 'user' && m.id === run.userMessageId)
      const target = out.findIndex(m => m.role === 'assistant' && m.id === result.assistantMessageId)
      if (target >= 0) {
        const existing = out[target]
        out[target] = { ...existing, metadata: { ...existing.metadata, finalResult: result } }
      } else if (anchor >= 0) {
        let at = anchor
        while (at + 1 < out.length && out[at + 1].role !== 'user' && out[at + 1].metadata?.rootRunId === result.runId) at++
        // Match the execution segment for this run, so replay joins its tools and picture into one assistant row.
        out.splice(at + 1, 0, { id: result.assistantMessageId, role: 'assistant', content: '', createdAt: result.publishedAt,
          metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, assistantSegmentId: result.assistantMessageId, finalResult: result } })
      }
    }
    return out
  }

  /** Keep the original answer as evidence when rollback is partial, while all
   * public projections agree on which attachments are still delivered. */
  async projectHistory(tenantId: string, messages: Message[], checkpointSessionId?: string): Promise<Message[]> {
    // Exact-ID and offset-based readers must not receive an extra, synthetic assistant row.
    if (checkpointSessionId) messages = await this.withImageCheckpoints(tenantId, checkpointSessionId, messages)
    const results = messages.flatMap(message => {
      const result = message.metadata?.finalResult as FinalResult | undefined
      return result?.schemaVersion === 1 && Array.isArray(result.items) ? [result] : []
    })
    const revoked = await this.revokedAssets(tenantId, results)
    if (!revoked.size) return messages
    return messages.map(message => {
      const result = message.metadata?.finalResult as FinalResult | undefined
      const assets = result && revoked.get(result.runId)
      if (!result || !assets) return message
      const items = result.items.filter(item => !assets.has(item.assetId))
      const imageInputs = result.imageInputs?.filter(input => hasPublishedInput(result, items, input.assetId))
      return { ...message, metadata: { ...message.metadata, finalResult: { ...result, items, ...(result.imageInputs ? { imageInputs: imageInputs?.length ? imageInputs : undefined } : {}) } } }
    })
  }

  private async assetFile(tenantId: string, hash: string, create = false): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid result asset hash')
    const root = this.root, tenant = digest(tenantId), directory = path.join(root, tenant, hash.slice(0, 2))
    if (create) await fs.mkdir(path.dirname(root), { recursive: true })
    for (const current of [root, path.join(root, tenant), directory]) {
      if (create) await fs.mkdir(current, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
      const stat = await fs.lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid result asset directory')
    }
    return path.join(directory, hash)
  }

  private async readBytes(tenantId: string, item: FinalResultItem): Promise<Buffer> {
    const file = await this.assetFile(tenantId, item.sha256)
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== item.size || stat.size > MAX_RESULT_ASSET_BYTES) throw new Error('Result asset integrity check failed')
    const bytes = await fs.readFile(file)
    if (bytes.length !== item.size || digest(bytes) !== item.sha256) throw new Error('Result asset integrity check failed')
    return bytes
  }

  private async saveBytes(tenantId: string, bytes: Buffer, item: FinalResultItem): Promise<void> {
    const file = await this.assetFile(tenantId, item.sha256, true), temporary = `${file}.${randomUUID()}.tmp`
    const handle = await fs.open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(bytes); await handle.sync()
    } finally { await handle.close() }
    try {
      // A hard link publishes one complete inode and never overwrites an earlier version.
      await fs.link(temporary, file).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
      await this.readBytes(tenantId, item)
      if (process.platform !== 'win32') {
        const directory = await fs.open(path.dirname(file), 'r')
        try { await directory.sync() } finally { await directory.close() }
      }
    } finally { await fs.unlink(temporary).catch(() => {}) }
    if (item.kind === 'image' && supportsThumbnailMime(item.mimeType)) {
      await this.thumbnails.warm(tenantId, item.sha256, item.mimeType, bytes)
    }
  }

  /** Bounded process evidence may outlive text truncation without becoming a deliverable. */
  async retainToolImages(ctx: AgentContext, toolCallId: string, output: string): Promise<FinalResultItem[]> {
    if (!ctx.rootRunId || !ctx.turnId || ctx.parentSessionId || !ctx.executionOwner || ctx.signal?.aborted) return []
    const images = resultToolImages(output)
    if (!images.length) return []
    const scope = ownedScope(ctx), items: FinalResultItem[] = []
    let total = 0
    for (const [index, captured] of images.entries()) {
      total += captured.bytes.length
      if (total > MAX_RESULT_TOTAL_BYTES) throw new Error('Tool image evidence exceeds the result asset limit')
      const assetId = randomUUID(), name = `result-${index + 1}.${resultImageExtension(captured.mimeType)}`
      const item: FinalResultItem = { id: assetId, assetId, name, path: `tool-result/${encodeURIComponent(toolCallId)}/${index}/${name}`,
        mimeType: captured.mimeType, size: captured.bytes.length, sha256: digest(captured.bytes), kind: 'image' }
      ownedScope(ctx)
      await this.saveBytes(scope.tenantId, captured.bytes, item)
      items.push(item)
    }
    ownedScope(ctx)
    return items
  }

  private childScope(ctx: AgentContext): CollaborationBinding {
    throwIfAborted(ctx.signal)
    if (!ctx.executionOwner) throw new Error('Artifact reporting requires an active child execution')
    const service = serviceForOwner(ctx.executionOwner)
    if (service.db !== this.db) throw new Error('Artifact reporting datasource mismatch')
    service.assertDispatch(ctx.executionOwner)
    const binding = service.collaboration.executionBinding(service.producerForExecution(ctx.executionOwner))
    if (binding.kind !== 'child' || binding.tenantId !== ctx.tenantId || binding.sessionId !== ctx.sessionId
      || binding.invocationRunId !== ctx.runId || binding.rootRunId !== ctx.rootRunId || binding.turnId !== ctx.turnId
      || binding.rootSessionId !== ctx.parentSessionId) throw new Error('Artifact reporting owner mismatch')
    return binding
  }

  private async captureFile(ctx: AgentContext, input: ChildArtifactFileInput, trackSource = true): Promise<{ item: FinalResultItem; bytes: Buffer; sourceChangeId: string | null }> {
    const canonical = await fs.realpath(workspaceManager.resolveSafePath(ctx, input.path))
    workspaceManager.resolveSafePath(ctx, canonical)
    const roots = await Promise.all(workspaceManager.getPaths(ctx).map(root => fs.realpath(root).catch(() => undefined)))
    if (!roots.some(root => {
      if (!root) return false
      const relative = path.relative(root, canonical)
      return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
    })) throw new Error('Final delivery file is outside this session workspace')
    const name = input.name?.trim() || path.basename(canonical)
    if (!name || name.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(name)) throw new Error('Invalid result file name')
    const handle = await fs.open(canonical, 'r')
    let bytes: Buffer
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.size > MAX_RESULT_ASSET_BYTES) throw new Error('Result file must be a regular file no larger than 32 MiB')
      const bounded = Buffer.alloc(before.size + 1)
      let length = 0
      while (length < bounded.length) {
        const read = await handle.read(bounded, length, bounded.length - length, length)
        if (!read.bytesRead) break
        length += read.bytesRead
      }
      bytes = bounded.subarray(0, length)
      const after = await handle.stat()
      if (bytes.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Result file changed while being captured; retry after writing finishes')
    } finally { await handle.close() }
    const hash = digest(bytes)
    if (input.expectedHash !== undefined && input.expectedHash !== `sha256:${hash}`) throw new Error('Artifact file version changed before reporting')
    const mimeType = resultAssetMimeType(canonical, bytes)
    const assetId = randomUUID()
    const item: FinalResultItem = { id: assetId, assetId, name, path: canonical, mimeType, size: bytes.length, sha256: hash, kind: mimeType.startsWith('image/') ? 'image' : 'file' }
    return { bytes, item, sourceChangeId: trackSource ? await this.sourceForFile(ctx, item) : null }
  }

  /** A child records immutable candidate bytes; only a root may later adopt them. */
  async report(ctx: AgentContext, files: ChildArtifactFileInput[]): Promise<ChildArtifactManifest> {
    const binding = this.childScope(ctx), db = this.db
    if (!files.length || files.length > MAX_RESULT_ITEMS) throw new Error(`Report 1..${MAX_RESULT_ITEMS} child artifacts`)
    const reportKey = ctx.currentToolCallId
    if (!reportKey || reportKey.length > 512) throw new Error('Artifact reporting requires its actual tool invocation')
    const service = serviceForOwner(ctx.executionOwner!)
    const run = await new SubagentStore(db).getRunHeader(binding.tenantId, binding.invocationRunId, true)
    this.childScope(ctx)
    if (!run?.continuation || run.continuation.readOnly || run.childSessionId !== binding.sessionId
      || run.parentSessionId !== binding.rootSessionId) throw new Error('This child is not allowed to report file artifacts')
    await ready(db)
    const inputHash = digest(JSON.stringify(files))
    const prior = await db.execute({ sql: `SELECT input_hash,items FROM child_artifact_manifests
      WHERE tenant_id=? AND child_session_id=? AND run_id=? AND report_key=?`,
      args: [binding.tenantId, binding.sessionId, binding.invocationRunId, reportKey] })
    this.childScope(ctx)
    if (prior.rows[0]) {
      if (prior.rows[0].input_hash !== inputHash) throw new Error('Artifact report key already belongs to different input')
      return { childSessionId: binding.sessionId, runId: binding.invocationRunId, items: JSON.parse(String(prior.rows[0].items)) }
    }
    // Use the frozen child roots, never caller-provided paths to broaden a report.
    const fileContext = { ...ctx, workspacePaths: run.continuation.workspacePaths,
      projectRoot: run.continuation.projectRoot, cwd: run.continuation.cwd }
    const frozenRoots = await Promise.all([...new Set([...run.continuation.workspacePaths,
      ...(run.continuation.projectRoot ? [run.continuation.projectRoot] : [])])].map(root => fs.realpath(root).catch(() => undefined)))
    const items: FinalResultItem[] = [], seen = new Set<string>()
    let total = 0
    for (const file of files) {
      this.childScope(ctx)
      const { item, bytes, sourceChangeId } = await this.captureFile(fileContext, file)
      if (!frozenRoots.some(root => {
        if (!root) return false
        const relative = path.relative(root, item.path)
        return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
      })) throw new Error('Artifact file is outside the frozen child workspace')
      const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path
      if (seen.has(key)) throw new Error('A child artifact file may only appear once')
      seen.add(key)
      total += item.size
      if (total > MAX_RESULT_TOTAL_BYTES) throw new Error('Result files exceed the 128 MiB total limit')
      Object.assign(item, { producerChildSessionId: binding.sessionId, producerRunId: binding.invocationRunId, producerArtifactId: item.assetId })
      this.childScope(ctx)
      await this.saveBytes(binding.tenantId, bytes, item)
      await this.rememberSource(binding.tenantId, binding.rootSessionId, item.assetId, sourceChangeId)
      items.push(item)
    }
    const tx = await db.transaction('write')
    try {
      this.childScope(ctx)
      await service.collaboration.store.assertProducer(tx, binding)
      await tx.execute({ sql: `INSERT INTO child_artifact_manifests(tenant_id,parent_session_id,child_session_id,run_id,root_run_id,root_attempt_id,report_key,input_hash,items,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,child_session_id,run_id,report_key) DO NOTHING`,
        args: [binding.tenantId, binding.rootSessionId, binding.sessionId, binding.invocationRunId, binding.rootRunId, binding.rootAttemptId,
          reportKey, inputHash, JSON.stringify(items), Date.now()] })
      const accepted = (await tx.execute({ sql: `SELECT input_hash,items FROM child_artifact_manifests
        WHERE tenant_id=? AND child_session_id=? AND run_id=? AND report_key=?`,
        args: [binding.tenantId, binding.sessionId, binding.invocationRunId, reportKey] })).rows[0]
      if (!accepted || accepted.input_hash !== inputHash) throw new Error('Artifact report key already belongs to different input')
      this.childScope(ctx)
      await tx.commit()
      return { childSessionId: binding.sessionId, runId: binding.invocationRunId, items: JSON.parse(String(accepted.items)) }
    } catch (error) { await tx.rollback().catch(() => {}); throw error }
    finally { tx.close() }
  }

  private async childArtifact(ctx: AgentContext, scope: Scope, input: ChildArtifactInput): Promise<FinalResultItem> {
    const child = await new SubagentStore(this.db).getRunHeader(scope.tenantId, input.runId)
    ownedScope(ctx)
    if (!child || child.childSessionId !== input.childSessionId || child.parentSessionId !== scope.sessionId
      || child.rootSessionId !== scope.sessionId) throw new Error('Child artifact does not belong to this parent session')
    const rows = await this.db.execute({ sql: `SELECT j.value AS item,m.created_at FROM child_artifact_manifests m,json_each(m.items) j
      WHERE m.tenant_id=? AND m.parent_session_id=? AND m.child_session_id=? AND m.run_id=? AND json_extract(j.value,'$.assetId')=?`,
      args: [scope.tenantId, scope.sessionId, input.childSessionId, input.runId, input.artifactId] })
    ownedScope(ctx)
    if (rows.rows.length !== 1) throw new Error('Child artifact receipt is unavailable')
    const source: FinalResultItem = JSON.parse(String(rows.rows[0].item))
    if (source.producerChildSessionId !== input.childSessionId || source.producerRunId !== input.runId
      || source.producerArtifactId !== input.artifactId) throw new Error('Child artifact receipt identity mismatch')
    if ((await this.revokedAssets(scope.tenantId, [{ ...scope, items: [source], publishedAt: Date.now() }])).get(scope.runId)?.has(source.assetId))
      throw new Error('Child artifact receipt was withdrawn by file rollback')
    const sourcePath = canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, source.path))
    if (!workspaceManager.getPaths(ctx).some(root => {
      const relative = path.relative(canonicalFilePathSync(root), sourcePath)
      return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
    })) throw new Error('Child artifact is outside the current parent workspace')
    await this.readBytes(scope.tenantId, source)
    const name = input.name?.trim() || source.name
    if (!name || name.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(name)) throw new Error('Invalid result file name')
    const assetId = randomUUID()
    const provenance = (await this.db.execute({ sql: `SELECT source_change_id FROM result_asset_sources WHERE tenant_id=? AND session_id=? AND asset_id=?`,
      args: [scope.tenantId, scope.sessionId, source.assetId] })).rows[0]
    let sourceChangeId = provenance?.source_change_id == null ? null : String(provenance.source_change_id)
    if (!provenance && (await this.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_changes'")).rows.length) {
      const receipt = (await this.db.execute({ sql: `SELECT id FROM file_changes WHERE tenant_id=? AND session_id=? AND producer_run_id=?
        AND path${process.platform === 'win32' ? ' COLLATE NOCASE' : ''}=? AND new_hash=? AND created_at<=? ORDER BY seq DESC LIMIT 1`,
        args: [scope.tenantId, scope.sessionId, source.producerRunId!, source.path, `sha256:${source.sha256}`, rows.rows[0].created_at] })).rows[0]
      sourceChangeId = receipt ? String(receipt.id) : null
    }
    await this.rememberSource(scope.tenantId, scope.sessionId, assetId, sourceChangeId)
    return { ...source, id: assetId, assetId, name }
  }

  async stage(ctx: AgentContext, files: ResultFileInput[]): Promise<FinalResultItem[]> {
    const scope = ownedScope(ctx), db = this.db
    if (files.length > MAX_RESULT_ITEMS) throw new Error(`At most ${MAX_RESULT_ITEMS} result files may be delivered`)
    await ready(db)
    const items: FinalResultItem[] = [], seen = new Set<string>()
    let total = 0
    for (const input of files) {
      ownedScope(ctx)
      if ('artifactId' in input) {
        const key = `child:${input.childSessionId}:${input.runId}:${input.artifactId}`
        if (seen.has(key)) throw new Error('A child artifact may only appear once')
        seen.add(key)
        const item = await this.childArtifact(ctx, scope, input)
        total += item.size
        if (total > MAX_RESULT_TOTAL_BYTES) throw new Error('Result files exceed the 128 MiB total limit')
        items.push(item)
        continue
      }
      if ('toolCallId' in input) {
        const index = input.imageIndex ?? 0
        const key = `tool:${input.toolCallId}:${index}`
        if (seen.has(key)) throw new Error('A result image may only appear once')
        seen.add(key)
        const receipt = await ctx.history.getMessageById(`tool-result:${scope.runId}:${input.toolCallId}`, scope.tenantId, scope.sessionId)
        if (receipt?.role !== 'tool' || receipt.toolCallId !== input.toolCallId || receipt.metadata?.rootRunId !== scope.runId
          || receipt.metadata?.turnId !== scope.turnId || receipt.metadata?.success !== true) throw new Error('Image source must be a successful tool receipt from this turn')
        const retained = receipt.metadata?.[TOOL_RESULT_IMAGE_ASSETS]
        const retainedItem: FinalResultItem | undefined = Array.isArray(retained) ? retained[index] : undefined
        const captured = retainedItem
          ? { bytes: await this.readBytes(scope.tenantId, retainedItem), mimeType: retainedItem.mimeType }
          : resultToolImages(receipt.content)[index]
        if (!captured) throw new Error('Selected tool image is unavailable; use a retained image file or a new explicit screenshot')
        const name = input.name?.trim() || `result-${index + 1}.${resultImageExtension(captured.mimeType)}`
        if (!name || name.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(name)) throw new Error('Invalid result file name')
        total += captured.bytes.length
        if (total > MAX_RESULT_TOTAL_BYTES) throw new Error('Result files exceed the 128 MiB total limit')
        const assetId = randomUUID()
        const item: FinalResultItem = { id: assetId, assetId, name, path: `tool-result/${encodeURIComponent(input.toolCallId)}/${index}/${name}`,
          mimeType: captured.mimeType, size: captured.bytes.length, sha256: digest(captured.bytes), kind: 'image' }
        ownedScope(ctx)
        await this.saveBytes(scope.tenantId, captured.bytes, item)
        items.push(item)
        continue
      }
      const { item, bytes, sourceChangeId } = await this.captureFile(ctx, input)
      const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path
      if (seen.has(key)) throw new Error('A result file may only appear once')
      seen.add(key)
      total += item.size
      if (total > MAX_RESULT_TOTAL_BYTES) throw new Error('Result files exceed the 128 MiB total limit')
      ownedScope(ctx)
      await this.saveBytes(scope.tenantId, bytes, item)
      await this.rememberSource(scope.tenantId, scope.sessionId, item.assetId, sourceChangeId)
      items.push(item)
    }
    await withHistoryLock(scope.tenantId, async () => {
      ownedScope(ctx)
      const run = await rootRunStore.get(scope.tenantId, scope.runId)
      ownedScope(ctx)
      if (!run || run.status !== 'running' || run.sessionId !== scope.sessionId || run.turnId !== scope.turnId || run.attemptId !== scope.attemptId) throw new Error('Final delivery attempt is no longer active')
      await db.execute({ sql: `INSERT INTO final_result_manifests(tenant_id,session_id,run_id,turn_id,attempt_id,items,final_result)
        VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(tenant_id,session_id,run_id) DO UPDATE SET
        turn_id=excluded.turn_id,attempt_id=excluded.attempt_id,items=excluded.items,final_result=NULL`,
        args: [scope.tenantId, scope.sessionId, scope.runId, scope.turnId, scope.attemptId, JSON.stringify(items)] })
      ownedScope(ctx)
    })
    return items
  }

  private async changedSources(ctx: AgentContext, items: FinalResultItem[]): Promise<string[]> {
    const changed: string[] = []
    const revoked = (await this.revokedAssets(ctx.tenantId, [{ sessionId: ctx.sessionId, runId: ctx.rootRunId!, turnId: ctx.turnId!,
      items, publishedAt: Date.now() }])).get(ctx.rootRunId!)
    for (const item of items) {
      if (revoked?.has(item.assetId)) { changed.push(item.path); continue }
      // Explicit child receipts and tool images intentionally select historical
      // immutable bytes. Direct paths select the root's accepted current file.
      if (item.producerArtifactId || item.path.startsWith('tool-result/')) continue
      try {
        const current = await this.captureFile(ctx, { path: item.path }, false)
        if (current.item.sha256 !== item.sha256) changed.push(item.path)
      } catch { changed.push(item.path) }
    }
    return changed
  }

  /** Reopening a changed draft never silently substitutes new, unaccepted bytes. */
  async stalePaths(ctx: AgentContext): Promise<string[]> {
    if (!ctx.rootRunId || !ctx.turnId || ctx.parentSessionId || !ctx.executionOwner) return []
    const scope = ownedScope(ctx), db = this.db
    await ready(db)
    const row = (await db.execute({ sql: 'SELECT items,turn_id FROM final_result_manifests WHERE tenant_id=? AND session_id=? AND run_id=?',
      args: [scope.tenantId, scope.sessionId, scope.runId] })).rows[0]
    if (!row || row.turn_id !== scope.turnId) return []
    const changed = await this.changedSources(ctx, JSON.parse(String(row.items)))
    ownedScope(ctx)
    return changed
  }

  /** Make one completed frame durable independently of the text closeout. It stays independent of the normal
   * document selection until closeout, so neither overwrites the other. */
  async appendGeneratedImage(ctx: AgentContext, file: ChildArtifactFileInput, frame: {index: number; prompt: string; durationMs?: number}, references: readonly ImageReference[] = [], imageModel?: FinalResult['imageModel']): Promise<FinalResult> {
    const scope = ownedScope(ctx), db = this.db, messageId = ctx.assistantMessageId
    if (!messageId || !Number.isSafeInteger(frame.index) || frame.index < 1 || !frame.prompt.trim() || frame.prompt.length > 32000) throw new Error('每帧需要有效的序号与实际提交的提示词。')
    if (references.length > MAX_IMAGE_REFERENCES || references.reduce((n,ref) => n+ref.bytes.length,0) > MAX_IMAGE_REFERENCE_BYTES) throw new Error('无效的出图参考资料。')
    await ready(db)
    const { item, bytes, sourceChangeId } = await this.captureFile(ctx, file)
    if (item.kind !== 'image') throw new Error('出图结果必须是已保存的图片。')
    await this.saveBytes(scope.tenantId, bytes, item)
    const inputItems: FinalResultItem[] = []
    for (const ref of references) {
      ownedScope(ctx)
      const assetId = randomUUID(), name = path.basename(ref.name.replace(/\\/g,'/')).replace(/[\x00-\x1f\x7f]/g,'').slice(0,240) || '参考图'
      const input: FinalResultItem = { id: assetId, assetId, name, path: 'image-reference/'+assetId+'/'+name, mimeType: ref.mimeType, size: ref.bytes.length,
        sha256: digest(ref.bytes), kind: 'image', ...(ref.sourceImage ? { sourceImage: { ...ref.sourceImage } } : {}), ...(ref.sourceAttachment ? {sourceAttachment:{...ref.sourceAttachment}} : {}) }
      await this.saveBytes(scope.tenantId, ref.bytes, input); inputItems.push(input)
    }
    return withHistoryLock(scope.tenantId,async()=>{
      const run = await rootRunStore.get(scope.tenantId,scope.runId)
      ownedScope(ctx)
      if (!run || run.status !== 'running' || run.sessionId !== scope.sessionId || run.turnId !== scope.turnId || run.attemptId !== scope.attemptId) throw new Error('Final result attempt is no longer active')
      const row = (await db.execute({sql:'SELECT turn_id,final_result FROM generated_image_batches WHERE tenant_id=? AND session_id=? AND run_id=?',args:[scope.tenantId,scope.sessionId,scope.runId]})).rows[0]
      const prior = row && row.turn_id === scope.turnId ? JSON.parse(String(row.final_result)) as FinalResult : undefined
      const priorFrame = prior?.items.find(o=>o.imageFrame?.index === frame.index)
      if (priorFrame) {
        // A lost acknowledgement is not a new publication. Pixel equality alone cannot identify the input or its owner.
        const from = (x: FinalResultItem) => JSON.stringify([x.sha256,x.size,x.mimeType,x.name,x.sourceImage?.runId,x.sourceImage?.assetId,x.sourceAttachment?.messageId,x.sourceAttachment?.attachmentId])
        const recorded = priorFrame.imageFrame!.inputAssetIds.map(id=>prior!.imageInputs?.find(x=>x.assetId===id)).filter((x):x is FinalResultItem=>!!x)
        if (priorFrame.path===item.path && priorFrame.sha256===item.sha256 && priorFrame.imageFrame!.prompt===frame.prompt && recorded.length===inputItems.length && recorded.every((v,i)=>from(v)===from(inputItems[i]))) return prior!
        throw new Error('该帧已交付，不能用其他图片或提示词覆盖。')
      }
      if ((prior?.items.at(-1)?.imageFrame?.index ?? 0) >= frame.index) throw new Error('图片帧顺序不正确。')
      const imageInputs = [...(prior?.imageInputs ?? [])]
      const selected = inputItems.map(input=>{
        // Sibling variants from the same admitted upload share a single source card. Two independent
        // uploads, even byte-for-byte copies, are distinct; changed bytes under a reused ID are ambiguous.
        const identity=input.sourceAttachment
        const existing=identity && imageInputs.find(other=>other.sourceAttachment?.messageId===identity.messageId && other.sourceAttachment.attachmentId===identity.attachmentId &&
          other.sha256===input.sha256 && other.mimeType===input.mimeType && other.size===input.size && other.sourceImage?.runId===input.sourceImage?.runId && other.sourceImage?.assetId===input.sourceImage?.assetId)
        if(existing)return existing.assetId
        imageInputs.push(input);return input.assetId
      })
      item.imageFrame = {index:frame.index,prompt:frame.prompt,inputAssetIds:selected,...(frame.durationMs !== undefined ? {durationMs:frame.durationMs} : {})}
      const cleanModelId = imageModel?.modelId?.trim()
      const cleanDisplayName = imageModel?.displayName?.trim()
      const cleanHostModel = imageModel?.imageHostModel?.trim()
      const normalizedModel = cleanModelId
        ? {
            modelId: cleanModelId.slice(0, 256),
            ...(cleanDisplayName && cleanDisplayName !== cleanModelId ? { displayName: cleanDisplayName.slice(0, 256) } : {}),
            ...(cleanHostModel ? { imageHostModel: cleanHostModel.slice(0, 256) } : {})
          }
        : prior?.imageModel
      const result: FinalResult = {schemaVersion:1,presentation:'generated-image',sessionId:scope.sessionId,turnId:scope.turnId,runId:scope.runId,assistantMessageId:messageId,
        text:'',items:[...(prior?.items ?? []),item],...(imageInputs.length ? {imageInputs} : {}),...(normalizedModel ? {imageModel:normalizedModel} : {}),publishedAt:Date.now()}
      const args=[scope.tenantId,scope.sessionId,scope.runId,scope.turnId,scope.attemptId], serialized=JSON.stringify(result)
      ownedScope(ctx)
      await db.batch([
        {sql:'INSERT INTO result_asset_sources(tenant_id,session_id,asset_id,source_change_id) VALUES(?,?,?,?)',args:[scope.tenantId,scope.sessionId,item.assetId,sourceChangeId]},
        {sql:'INSERT INTO generated_image_batches(tenant_id,session_id,run_id,turn_id,attempt_id,user_message_id,assistant_message_id,final_result) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,session_id,run_id) DO UPDATE SET attempt_id=excluded.attempt_id,assistant_message_id=excluded.assistant_message_id,final_result=excluded.final_result',args:[...args,run.userMessageId,messageId,serialized]},
      ],'write')
      ownedScope(ctx)
      return result
    })
  }

  /** Register a generated video/audio deliverable backed by sessionMediaAssets (streaming, >32 MiB safe). */
  async appendGeneratedMedia(ctx: AgentContext, item: FinalResultItem, sourceChangeId: string | null = null): Promise<FinalResultItem> {
    const scope = ownedScope(ctx), db = this.db
    if (!item.mediaAssetId) throw new Error('Generated media deliverable requires mediaAssetId')
    await ready(db)
    const verified = await sessionMediaAssets.getById(scope.tenantId, scope.sessionId, item.mediaAssetId)
    if (!verified || verified.sha256 !== item.sha256 || verified.sizeBytes !== item.size) {
      throw new Error('Generated media asset integrity check failed')
    }
    return withHistoryLock(scope.tenantId, async () => {
      ownedScope(ctx)
      const run = await rootRunStore.get(scope.tenantId, scope.runId)
      if (!run || run.status !== 'running' || run.sessionId !== scope.sessionId || run.turnId !== scope.turnId || run.attemptId !== scope.attemptId) {
        throw new Error('Final result attempt is no longer active')
      }
      const row = (await db.execute({
        sql: 'SELECT turn_id, attempt_id, items FROM generated_media_items WHERE tenant_id=? AND session_id=? AND run_id=?',
        args: [scope.tenantId, scope.sessionId, scope.runId],
      })).rows[0]
      const prior: FinalResultItem[] = row && row.turn_id === scope.turnId && row.attempt_id === scope.attemptId
        ? JSON.parse(String(row.items)) as FinalResultItem[]
        : []
      const existing = prior.find(entry => entry.assetId === item.assetId || (entry.mediaAssetId === item.mediaAssetId && entry.path === item.path))
      if (existing) return existing
      if (prior.length >= MAX_RESULT_ITEMS) throw new Error(`本轮最多登记 ${MAX_RESULT_ITEMS} 个交付项。`)
      const next = [...prior, item]
      ownedScope(ctx)
      await db.batch([
        { sql: 'INSERT OR IGNORE INTO result_asset_sources(tenant_id,session_id,asset_id,source_change_id) VALUES(?,?,?,?)', args: [scope.tenantId, scope.sessionId, item.assetId, sourceChangeId] },
        {
          sql: `INSERT INTO generated_media_items(tenant_id,session_id,run_id,turn_id,attempt_id,items)
                VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,session_id,run_id) DO UPDATE SET
                turn_id=excluded.turn_id,attempt_id=excluded.attempt_id,items=excluded.items`,
          args: [scope.tenantId, scope.sessionId, scope.runId, scope.turnId, scope.attemptId, JSON.stringify(next)],
        },
      ], 'write')
      ownedScope(ctx)
      return item
    })
  }

  /** Publish this attempt's registered media without creating the final manifest or settling the run. */
  async prepareMedia(ctx: AgentContext, assistantMessageId: string): Promise<FinalResult> {
    const scope = ownedScope(ctx), db = this.db
    await ready(db)
    return withHistoryLock(scope.tenantId, async () => {
      ownedScope(ctx)
      const run = await rootRunStore.get(scope.tenantId, scope.runId)
      ownedScope(ctx)
      if (!run || run.status !== 'running' || run.sessionId !== scope.sessionId || run.turnId !== scope.turnId || run.attemptId !== scope.attemptId) {
        throw new Error('Final result attempt is no longer active')
      }
      const row = (await db.execute({
        sql: 'SELECT items FROM generated_media_items WHERE tenant_id=? AND session_id=? AND run_id=? AND turn_id=? AND attempt_id=?',
        args: [scope.tenantId, scope.sessionId, scope.runId, scope.turnId, scope.attemptId],
      })).rows[0]
      ownedScope(ctx)
      return {
        schemaVersion: 1,
        incremental: 'generated-media',
        sessionId: scope.sessionId,
        turnId: scope.turnId,
        runId: scope.runId,
        assistantMessageId,
        text: '',
        items: row ? JSON.parse(String(row.items)) as FinalResultItem[] : [],
        publishedAt: Date.now(),
      }
    })
  }

  /** Normal deliver_files remains a candidate until both the assistant archive and root success are durable. */
  async prepare(ctx: AgentContext, text: string, assistantMessageId: string, presentation?: FinalResult['presentation'], references: readonly ImageReference[] = []): Promise<FinalResult | undefined> {
    if (!ctx.rootRunId || !ctx.turnId || ctx.parentSessionId || !ctx.executionOwner) return undefined
    const scope = ownedScope(ctx), db = this.db
    await ready(db)
    return withHistoryLock(scope.tenantId, async () => {
      ownedScope(ctx)
      const run = await rootRunStore.get(scope.tenantId, scope.runId)
      if (!run || run.status !== 'running' || run.sessionId !== scope.sessionId || run.turnId !== scope.turnId || run.attemptId !== scope.attemptId) throw new Error('Final result attempt is no longer active')
      const row = (await db.execute({ sql: `SELECT f.items, f.turn_id, f.final_result, b.final_result AS image_batch, m.items AS media_items FROM
        (SELECT ? AS tenant_id, ? AS session_id, ? AS run_id) owner
        LEFT JOIN final_result_manifests f USING (tenant_id,session_id,run_id)
        LEFT JOIN generated_image_batches b ON b.tenant_id=owner.tenant_id AND b.session_id=owner.session_id AND b.run_id=owner.run_id AND b.attempt_id=?
        LEFT JOIN generated_media_items m ON m.tenant_id=owner.tenant_id AND m.session_id=owner.session_id AND m.run_id=owner.run_id AND m.turn_id=? AND m.attempt_id=?`,
        args: [scope.tenantId, scope.sessionId, scope.runId, scope.attemptId, scope.turnId, scope.attemptId] })).rows[0]
      const selected: FinalResultItem[] = row?.turn_id === scope.turnId ? JSON.parse(String(row.items)) : []
      const batch: FinalResult | undefined = row?.image_batch ? JSON.parse(String(row.image_batch)) : undefined
      const mediaItems: FinalResultItem[] = row?.media_items ? JSON.parse(String(row.media_items)) : []
      const prior: FinalResult | undefined = !presentation && row?.turn_id === scope.turnId && row.final_result ? JSON.parse(String(row.final_result)) : undefined
      const preparedImage = batch ?? (prior?.presentation === 'generated-image' && prior.items.length === selected.length &&
        prior.items.every((entry, i) => entry.assetId === selected[i].assetId) ? prior : undefined)
      const display = presentation ?? preparedImage?.presentation
      const frames = batch?.items ?? []
      // The generated image/media was already published as immutable bytes. Re-selecting the same version via deliver_files keeps its stable ID.
      const files = selected.filter(i =>
        !frames.some(frame => i.assetId === frame.assetId || (i.path === frame.path && i.sha256 === frame.sha256))
        && !mediaItems.some(media => i.assetId === media.assetId || (i.path === media.path && i.sha256 === media.sha256))
      )
      const changed = await this.changedSources(ctx, files)
      if (changed.length) throw new StaleFinalDeliveryError(changed)
      const items = [...frames, ...mediaItems, ...files]
      for (const item of items) {
        if (item.mediaAssetId) {
          const mediaAsset = await sessionMediaAssets.getById(scope.tenantId, scope.sessionId, item.mediaAssetId)
          if (!mediaAsset || mediaAsset.sha256 !== item.sha256 || mediaAsset.sizeBytes !== item.size) {
            throw new Error('Media result asset integrity check failed')
          }
        } else {
          await this.readBytes(scope.tenantId, item)
        }
      }
      ownedScope(ctx)
      if (display === 'generated-image' && (batch ? !frames.length : !items.length || items.some(i => i.kind !== 'image'))) throw new Error('出图结果必须包含至少一张已保存的图片。')
      if (references.length && (presentation !== 'generated-image' || references.length > MAX_IMAGE_REFERENCES || references.reduce((n, ref) => n + ref.bytes.length, 0) > MAX_IMAGE_REFERENCE_BYTES)) throw new Error('无效的出图参考资料。')
      // Preserve exactly what the provider received independently of later changes to an upload or workspace path.
      const imageInputs: FinalResultItem[] = [...(preparedImage?.imageInputs ?? [])]
      for (const ref of references) {
        ownedScope(ctx)
        const assetId = randomUUID(), name = path.basename(ref.name.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 240) || '参考图'
        const item: FinalResultItem = { id: assetId, assetId, name, path: `image-reference/${assetId}/${name}`, mimeType: ref.mimeType,
          size: ref.bytes.length, sha256: digest(ref.bytes), kind: 'image', ...(ref.sourceImage ? { sourceImage: ref.sourceImage } : {}), ...(ref.sourceAttachment ? {sourceAttachment:{...ref.sourceAttachment}} : {}) }
        await this.saveBytes(scope.tenantId, ref.bytes, item); imageInputs.push(item)
      }
      ownedScope(ctx)
      const imageModel = display === 'generated-image' ? preparedImage?.imageModel : undefined
      const result: FinalResult = { schemaVersion: 1, ...(imageInputs.length ? { imageInputs } : {}), ...(imageModel ? { imageModel } : {}), ...(display ? { presentation: display } : {}), sessionId: scope.sessionId, turnId: scope.turnId, runId: scope.runId, assistantMessageId, text, items, publishedAt: Date.now() }
      await db.execute({ sql: `INSERT INTO final_result_manifests(tenant_id,session_id,run_id,turn_id,attempt_id,items,final_result)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,session_id,run_id) DO UPDATE SET
        turn_id=excluded.turn_id,attempt_id=excluded.attempt_id,items=excluded.items,final_result=excluded.final_result`,
        args: [scope.tenantId, scope.sessionId, scope.runId, scope.turnId, scope.attemptId, JSON.stringify(items), JSON.stringify(result)] })
      ownedScope(ctx)
      return result
    })
  }

  /** A failed generation may have staged immutable bytes. Revoke only this attempt's unpublished manifest;
   * SHA-addressed bytes may still be in use by other completed turns and are never unlinked here. */
  async discardUnpublishedImage(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, runId: string, attemptId: string): Promise<boolean> {
    const db = this.db
    await ready(db)
    return withHistoryLock(ctx.tenantId, async () => {
      const run = await rootRunStore.get(ctx.tenantId, runId)
      if (!run || run.sessionId !== ctx.sessionId || run.attemptId !== attemptId || run.status === 'succeeded') return false
      const args = [ctx.tenantId, ctx.sessionId, runId, attemptId]
      if ((await db.execute({sql:'SELECT 1 FROM generated_image_batches WHERE tenant_id=? AND session_id=? AND run_id=? AND attempt_id=?',args})).rows.length) return false
      const where = 'tenant_id=? AND session_id=? AND run_id=? AND attempt_id=?'
      await db.batch([
        { sql: `DELETE FROM result_asset_sources WHERE tenant_id=? AND session_id=? AND asset_id IN (SELECT json_extract(item.value, '$.assetId') FROM final_result_manifests f, json_each(f.items) item WHERE f.tenant_id=? AND f.session_id=? AND f.run_id=? AND f.attempt_id=?)`, args: [ctx.tenantId, ctx.sessionId, ...args] },
        { sql: `DELETE FROM final_result_manifests WHERE ${where}`, args },
      ], 'write')
      return true
    })
  }

  /** Sequence editing prefers a completed (still live) frame in this run. A historical batch contributes
   * its last output, never items[0]. Lookup is scoped to this tenant/conversation and reauthorised on read. */
  async latestGeneratedImage(ctx: AgentContext): Promise<ImageReference> {
    const scope=ownedScope(ctx), db=this.db; await ready(db)
    const rows=(await db.execute({sql:`SELECT run_id,final_result FROM (
      SELECT b.run_id,b.final_result,r.seq,1 AS checkpoint FROM generated_image_batches b JOIN root_runs r ON r.tenant_id=b.tenant_id AND r.session_id=b.session_id AND r.run_id=b.run_id
      WHERE b.tenant_id=? AND b.session_id=? AND b.attempt_id=json_extract(r.state,'$.attemptId')
      UNION ALL SELECT f.run_id,f.final_result,r.seq,0 FROM final_result_manifests f JOIN root_runs r ON r.tenant_id=f.tenant_id AND r.session_id=f.session_id AND r.run_id=f.run_id
      WHERE f.tenant_id=? AND f.session_id=? AND json_extract(f.final_result,'$.presentation')='generated-image' AND json_extract(r.state,'$.status')='succeeded' AND f.attempt_id=json_extract(r.state,'$.attemptId'))
      ORDER BY (run_id=?) DESC, seq DESC, checkpoint DESC LIMIT 1`,args:[scope.tenantId,scope.sessionId,scope.tenantId,scope.sessionId,scope.runId]})).rows
    const row=rows[0], result:FinalResult|undefined=row?.final_result ? JSON.parse(String(row.final_result)) : undefined
    const assetId=result?.items.at(-1)?.assetId
    if (!assetId || !result) throw new Error('当前会话没有已生成的原图，请添加要修改的图片。')
    const { item,bytes }=await this.verifiedAsset(scope.tenantId,scope.sessionId,result.runId,assetId,ctx.history)
    ownedScope(ctx)
    if (item.kind!=='image'||!(item.mimeType==='image/png'||item.mimeType==='image/jpeg'||item.mimeType==='image/webp')) throw new Error('上一张图不支持编辑，请添加 PNG、JPEG 或 WebP 原图。')
    return {name:item.name,mimeType:item.mimeType,bytes,sourceImage:{runId:result.runId,assetId:item.assetId}}
  }

  /** An attachment may carry a canvas hint, but only this session's published immutable bytes establish lineage. */
  async sourceForImageReference(ctx: AgentContext, locator: NonNullable<ImageReference['sourceImage']>, bytes: Buffer): Promise<ImageReference['sourceImage']> {
    const resolved = await this.verifiedImageReference(ctx, locator, bytes)
    return resolved?.sourceImage
  }

  /** Verify a canvas reference and also return any canonical sourceAttachment already published on that verified input snapshot. */
  async verifiedImageReference(
    ctx: AgentContext,
    locator: NonNullable<ImageReference['sourceImage']>,
    bytes: Buffer
  ): Promise<{ sourceImage: NonNullable<ImageReference['sourceImage']>; sourceAttachment?: NonNullable<ImageReference['sourceAttachment']>; isInput: boolean } | undefined> {
    const scope = ownedScope(ctx)
    try {
      const { result, item } = await this.authorizeAsset(scope.tenantId, scope.sessionId, locator.runId, locator.assetId, ctx.history)
      const verified = await this.verifiedAsset(scope.tenantId, scope.sessionId, locator.runId, locator.assetId, ctx.history)
      ownedScope(ctx)
      if (verified.item.kind !== 'image' || verified.item.size !== bytes.length || verified.item.sha256 !== digest(bytes)) return undefined
      const isInput = !result.items.some(output => output.assetId === item.assetId)
      return {
        sourceImage: { ...(verified.item.sourceImage ?? locator) },
        ...(verified.item.sourceAttachment ? { sourceAttachment: { ...verified.item.sourceAttachment } } : {}),
        isInput
      }
    } catch { return undefined }
  }

  private async publishedImageResults(scope: Scope): Promise<FinalResult[]> {
    const db = this.db
    await ready(db)
    const rows = (await db.execute({ sql: `SELECT run_id,final_result FROM (
      SELECT b.run_id,b.final_result,r.seq,1 AS checkpoint FROM generated_image_batches b JOIN root_runs r ON r.tenant_id=b.tenant_id AND r.session_id=b.session_id AND r.run_id=b.run_id
      WHERE b.tenant_id=? AND b.session_id=? AND b.attempt_id=json_extract(r.state,'$.attemptId')
      UNION ALL SELECT f.run_id,f.final_result,r.seq,0 FROM final_result_manifests f JOIN root_runs r ON r.tenant_id=f.tenant_id AND r.session_id=f.session_id AND r.run_id=f.run_id
      WHERE f.tenant_id=? AND f.session_id=? AND json_extract(f.final_result,'$.presentation')='generated-image' AND json_extract(r.state,'$.status')='succeeded' AND f.attempt_id=json_extract(r.state,'$.attemptId'))
      ORDER BY (run_id=?) DESC, seq DESC, checkpoint DESC`, args: [scope.tenantId, scope.sessionId, scope.tenantId, scope.sessionId, scope.runId] })).rows
    const seen = new Set<string>(), results: FinalResult[] = []
    for (const row of rows) {
      const runId = String(row?.run_id ?? '')
      if (!runId || seen.has(runId) || !row?.final_result) continue
      seen.add(runId)
      try {
        results.push(JSON.parse(String(row.final_result)) as FinalResult)
      } catch { /* ignore malformed historical record */ }
    }
    return results
  }

  private async verifiedPublishedAttachmentIdentity(
    ctx: AgentContext,
    scope: Scope,
    matcher: (binding: NonNullable<FinalResultItem['sourceAttachment']>) => boolean,
    bytes: Buffer,
    mimeType: string
  ): Promise<ImageReference['sourceAttachment']> {
    const targetHash = digest(bytes)
    const results = await this.publishedImageResults(scope)
    let canonical: NonNullable<ImageReference['sourceAttachment']> | undefined
    for (const result of results) {
      for (const candidate of result.imageInputs ?? []) {
        const binding = candidate.sourceAttachment
        if (!binding || !matcher(binding)) continue
        try {
          const { item } = await this.verifiedAsset(scope.tenantId, scope.sessionId, result.runId, candidate.assetId, ctx.history)
          ownedScope(ctx)
          if (!item.sourceAttachment) continue
          if (item.kind !== 'image' || item.size !== bytes.length || item.mimeType !== mimeType || item.sha256 !== targetHash) {
            return undefined
          }
          if (!canonical) {
            canonical = { ...item.sourceAttachment }
          } else if (canonical.messageId !== item.sourceAttachment.messageId || canonical.attachmentId !== item.sourceAttachment.attachmentId) {
            return undefined
          }
        } catch { /* ignore revoked or unreadable historical entry */ }
      }
    }
    return canonical
  }

  private async messageOwnsUniqueAttachment(
    ctx: AgentContext,
    scope: Scope,
    messageId: string,
    attachmentId: string
  ): Promise<boolean> {
    const message = await ctx.history.getMessageById(messageId, scope.tenantId, scope.sessionId)
    ownedScope(ctx)
    if (message?.role !== 'user' || !Array.isArray(message.metadata?.attachments)) return false
    const matches = message.metadata.attachments.filter(
      (entry: unknown): entry is { attachmentId?: unknown } =>
        Boolean(entry && typeof entry === 'object' && (entry as { attachmentId?: unknown }).attachmentId === attachmentId)
    )
    return matches.length === 1
  }

  /** Reuse a canonical published sourceAttachment only after verifying immutable bytes against this session's published inputs. */
  async sourceForAttachmentReference(
    ctx: AgentContext,
    claim: NonNullable<ImageReference['sourceAttachment']>,
    bytes: Buffer,
    mimeType: string
  ): Promise<ImageReference['sourceAttachment']> {
    const scope = ownedScope(ctx)
    const exact = await this.verifiedPublishedAttachmentIdentity(
      ctx,
      scope,
      binding => binding.messageId === claim.messageId && binding.attachmentId === claim.attachmentId,
      bytes,
      mimeType
    )
    if (exact) return exact
    if (!(await this.messageOwnsUniqueAttachment(ctx, scope, claim.messageId, claim.attachmentId))) {
      return undefined
    }
    return await this.verifiedPublishedAttachmentIdentity(
      ctx,
      scope,
      binding => binding.attachmentId === claim.attachmentId,
      bytes,
      mimeType
    )
  }

  /** Match a bound workspace file back to this session's verified generated image lineage when its immutable bytes still match. */
  async sourceForWorkspacePath(ctx: AgentContext, canonicalPath: string, bytes: Buffer): Promise<ImageReference['sourceImage']> {
    const scope = ownedScope(ctx)
    const targetHash = digest(bytes)
    const normalize = (value: string) => {
      const resolved = canonicalFilePathSync(value)
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
    const normalizedTarget = normalize(canonicalPath)
    const results = await this.publishedImageResults(scope)
    for (const result of results) {
      if (!result.items?.length) continue
      for (let i = result.items.length - 1; i >= 0; i--) {
        const candidate = result.items[i]
        if (candidate.kind !== 'image' || candidate.size !== bytes.length || candidate.sha256 !== targetHash) continue
        try {
          if (normalize(candidate.path) !== normalizedTarget) continue
          const { item } = await this.verifiedAsset(scope.tenantId, scope.sessionId, result.runId, candidate.assetId, ctx.history)
          ownedScope(ctx)
          if (item.kind === 'image' && item.size === bytes.length && item.sha256 === targetHash) {
            return { runId: result.runId, assetId: item.assetId }
          }
        } catch { /* ignore revoked or unreadable historical entry */ }
      }
    }
    return undefined
  }

  /** Match a cross-turn workspace referencePath back to a session attachment's canonical sourceAttachment without guessing on ambiguous or legacy records. */
  async sourceAttachmentForWorkspacePath(
    ctx: AgentContext,
    canonicalPath: string,
    bytes: Buffer,
    mimeType: string,
    resolveHistoryPath: (rawPath: string) => Promise<string | undefined>
  ): Promise<ImageReference['sourceAttachment']> {
    const scope = ownedScope(ctx)
    const normalize = (value: string) => {
      const resolved = canonicalFilePathSync(value)
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
    const normalizedTarget = normalize(canonicalPath)
    const messages = await ctx.history.getFullHistory(ctx)
    ownedScope(ctx)
    const matchedAttachments = new Map<string, { messageId: string; attachmentId: string }>()
    for (const message of messages) {
      if (message.role !== 'user' || !message.id || !Array.isArray(message.metadata?.attachments)) continue
      const list = message.metadata.attachments as Array<{
        name?: unknown
        attachmentId?: unknown
        sourceImage?: unknown
        sourceAttachment?: { messageId?: unknown; attachmentId?: unknown }
      }>
      for (const entry of list) {
        if (!entry || entry.sourceImage || typeof entry.name !== 'string' || !entry.name.trim()) continue
        const resolved = await resolveHistoryPath(entry.name)
        ownedScope(ctx)
        if (!resolved || normalize(resolved) !== normalizedTarget) continue
        const rawId = typeof entry.attachmentId === 'string' && entry.attachmentId.length > 0 && entry.attachmentId.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(entry.attachmentId)
          ? entry.attachmentId
          : undefined
        if (!rawId) return undefined
        if (list.filter(other => other?.attachmentId === rawId).length !== 1) return undefined
        const claimed = entry.sourceAttachment
        const key = claimed && typeof claimed.messageId === 'string' && typeof claimed.attachmentId === 'string'
          ? claimed.attachmentId
          : rawId
        if (!matchedAttachments.has(key)) {
          matchedAttachments.set(key, {
            messageId: claimed && typeof claimed.messageId === 'string' && claimed.messageId.length > 0 && claimed.messageId.length <= 512
              ? claimed.messageId
              : message.id,
            attachmentId: key
          })
        }
      }
    }
    if (matchedAttachments.size !== 1) return undefined
    const candidate = matchedAttachments.values().next().value!
    const published = await this.sourceForAttachmentReference(ctx, candidate, bytes, mimeType)
    if (published) return published
    // Only bind a never-published historical attachment when that attachmentId has no conflicting published receipt.
    const results = await this.publishedImageResults(scope)
    for (const result of results) {
      for (const input of result.imageInputs ?? []) {
        if (input.sourceAttachment?.attachmentId !== candidate.attachmentId) continue
        try {
          await this.verifiedAsset(scope.tenantId, scope.sessionId, result.runId, input.assetId, ctx.history)
          ownedScope(ctx)
          return undefined
        } catch { /* ignore revoked entry */ }
      }
    }
    return (await this.messageOwnsUniqueAttachment(ctx, scope, candidate.messageId, candidate.attachmentId))
      ? candidate
      : undefined
  }

  private async authorizeAsset(tenantId: string, sessionId: string, runId: string, assetId: string, history: ConversationHistory): Promise<{ result: FinalResult; item: FinalResultItem }> {
    if (![sessionId, runId, assetId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 512)) throw new Error('Invalid result identity')
    const db = this.db
    await ready(db)
    const run = await rootRunStore.get(tenantId, runId)
    if (!run) return this.authorizeOrphanedAsset(tenantId, sessionId, runId, assetId, history)
    if (run.sessionId !== sessionId) throw new Error('Final result is not available')
    const args=[tenantId,sessionId,runId]
    const manifest=(await db.execute({sql:'SELECT final_result,attempt_id FROM final_result_manifests WHERE tenant_id=? AND session_id=? AND run_id=?',args})).rows[0]
    let result:FinalResult|undefined
    if (run.status==='succeeded' && manifest?.final_result && manifest.attempt_id===run.attemptId) {
      const prepared:FinalResult=JSON.parse(String(manifest.final_result))
      if (prepared.items.some(i=>i.assetId===assetId) || prepared.imageInputs?.some(i=>i.assetId===assetId)) {
        const message=await history.getMessageById(prepared.assistantMessageId,tenantId,sessionId)
        if (message?.role==='assistant' && JSON.stringify(message.metadata?.finalResult)===JSON.stringify(prepared)) result=prepared
      }
    }
    if (!result) {
      if (run.status === 'succeeded') throw new Error('Final result is no longer in this conversation')
      // Only the trusted image-output path writes this receipt. Generic deliver_files candidates
      // still require a matching archived assistant answer and successful root completion.
      const saved=(await db.execute({sql:'SELECT final_result,attempt_id,user_message_id FROM generated_image_batches WHERE tenant_id=? AND session_id=? AND run_id=?',args})).rows[0]
      if (!saved?.final_result || saved.attempt_id!==run.attemptId || run.userMessageId!==saved.user_message_id) throw new Error('Final result is not available')
      const batch:FinalResult=JSON.parse(String(saved.final_result))
      const anchor=await history.getMessageById(run.userMessageId,tenantId,sessionId)
      if (anchor?.role!=='user') throw new Error('Final result is no longer in this conversation')
      result=batch
    }
    if (result.sessionId!==sessionId || result.runId!==runId || result.turnId!==run.turnId) throw new Error('Final result identity mismatch')
    return this.finishAssetAuthorization(tenantId, runId, assetId, result)
  }

  /**
   * A missing root run is lost administrative bookkeeping (rollback truncation or
   * regeneration cleanup), not proof the publication was withdrawn — the durable
   * conversation evidence decides, because it is exactly what the replayed history
   * still shows. The manifest path requires the assistant message to still carry the
   * identical finalResult; the trusted image-output path requires its turn's user
   * anchor and answer message to survive. File-rollback revocation still applies via
   * finishAssetAuthorization, and a turn deleted together with its run loses its
   * messages too, so it stays unavailable.
   */
  private async authorizeOrphanedAsset(tenantId: string, sessionId: string, runId: string, assetId: string, history: ConversationHistory): Promise<{ result: FinalResult; item: FinalResultItem }> {
    const db = this.db
    await ready(db)
    const args=[tenantId,sessionId,runId]
    const manifest=(await db.execute({sql:'SELECT final_result,turn_id FROM final_result_manifests WHERE tenant_id=? AND session_id=? AND run_id=?',args})).rows[0]
    if (manifest?.final_result) {
      const prepared:FinalResult=JSON.parse(String(manifest.final_result))
      if (prepared.items.some(i=>i.assetId===assetId) || prepared.imageInputs?.some(i=>i.assetId===assetId)) {
        const message=await history.getMessageById(prepared.assistantMessageId,tenantId,sessionId)
        if (message?.role==='assistant' && JSON.stringify(message.metadata?.finalResult)===JSON.stringify(prepared)
          && manifest.turn_id===prepared.turnId && prepared.sessionId===sessionId && prepared.runId===runId) {
          return this.finishAssetAuthorization(tenantId, runId, assetId, prepared)
        }
      }
    }
    const saved=(await db.execute({sql:'SELECT final_result,turn_id,user_message_id,assistant_message_id FROM generated_image_batches WHERE tenant_id=? AND session_id=? AND run_id=?',args})).rows[0]
    if (saved?.final_result) {
      const batch:FinalResult=JSON.parse(String(saved.final_result))
      if (batch.items.some(i=>i.assetId===assetId) || batch.imageInputs?.some(i=>i.assetId===assetId)) {
        const [anchor, answer]=await Promise.all([
          history.getMessageById(String(saved.user_message_id),tenantId,sessionId),
          history.getMessageById(String(saved.assistant_message_id),tenantId,sessionId),
        ])
        if (anchor?.role==='user' && answer?.role==='assistant' && batch.turnId===String(saved.turn_id)
          && batch.sessionId===sessionId && batch.runId===runId) {
          return this.finishAssetAuthorization(tenantId, runId, assetId, batch)
        }
      }
    }
    throw new Error('Final result is not available')
  }

  private async finishAssetAuthorization(tenantId: string, runId: string, assetId: string, result: FinalResult): Promise<{ result: FinalResult; item: FinalResultItem }> {
    const output=result.items.find(i=>i.assetId===assetId), item=output ?? result.imageInputs?.find(i=>i.assetId===assetId)
    if (!item) throw new Error('Result asset does not belong to this final result')
    const revoked=(await this.revokedAssets(tenantId,[result])).get(runId)
    if (revoked?.has(assetId) || (!output && !hasPublishedInput(result, result.items.filter(entry => !revoked?.has(entry.assetId)), assetId))) throw new Error('Result asset was withdrawn by file rollback')
    return { result, item }
  }

  private async verifiedAsset(tenantId: string, sessionId: string, runId: string, assetId: string, history: ConversationHistory): Promise<{ item: FinalResultItem; bytes: Buffer }> {
    const { item } = await this.authorizeAsset(tenantId, sessionId, runId, assetId, history)
    const bytes = item.mediaAssetId
      ? (await sessionMediaAssets.readVerifiedBuffer(tenantId, sessionId, item.mediaAssetId, MAX_RESULT_ASSET_BYTES)).bytes
      : await this.readBytes(tenantId, item)
    // A concurrent history deletion or run replacement must not complete an old read.
    const current = await this.authorizeAsset(tenantId, sessionId, runId, assetId, history)
    if (current.item.sha256 !== item.sha256) throw new Error('Result asset changed during reading')
    return { item, bytes }
  }

  async readAsset(tenantId: string, sessionId: string, runId: string, assetId: string, history: ConversationHistory): Promise<{
    path: string; content: string; isBinary: boolean; totalSize: number; tooLarge: false; truncated: false; mimeType: string; encoding: 'base64'; sha256: string
  }> {
    const { item, bytes } = await this.verifiedAsset(tenantId, sessionId, runId, assetId, history)
    return { path: item.path, content: bytes.toString('base64'), isBinary: resultAssetIsBinary(bytes, item.path, item.mimeType, item.kind), totalSize: bytes.length, tooLarge: false, truncated: false, mimeType: item.mimeType, encoding: 'base64', sha256: item.sha256 }
  }

  async readAssetThumbnail(tenantId: string, sessionId: string, runId: string, assetId: string, history: ConversationHistory): Promise<StoredImageThumbnail> {
    const { item } = await this.authorizeAsset(tenantId, sessionId, runId, assetId, history)
    if (item.kind !== 'image') {
      throw new ImageThumbnailError('此成果不是图片，无法生成缩略图', 'unsupported')
    }
    const thumb = await this.thumbnails.getOrCreate(tenantId, item.sha256, item.mimeType, async () => (
      item.mediaAssetId
        ? (await sessionMediaAssets.readVerifiedBuffer(tenantId, sessionId, item.mediaAssetId, MAX_RESULT_ASSET_BYTES)).bytes
        : await this.readBytes(tenantId, item)
    ))
    // Re-authorize after reading/generating so concurrent deletion or rollback cannot leak a thumbnail.
    const current = await this.authorizeAsset(tenantId, sessionId, runId, assetId, history)
    if (current.item.sha256 !== item.sha256) throw new Error('Result asset changed during reading')
    return thumb
  }

  /** Read active (non-revoked) published final_result_manifests for selected source runs. */
  async listPublishedForFork(tenantId: string, sessionId: string, runIds: string[]): Promise<Map<string, FinalResult>> {
    const out = new Map<string, FinalResult>()
    if (!runIds.length) return out
    const db = this.db
    await ready(db)
    const rows = await db.execute({
      sql: `SELECT run_id, final_result FROM final_result_manifests
            WHERE tenant_id = ? AND session_id = ? AND final_result IS NOT NULL
              AND run_id IN (SELECT value FROM json_each(?))`,
      args: [tenantId, sessionId, JSON.stringify(runIds)],
    })
    const parsed: FinalResult[] = []
    for (const row of rows.rows) {
      if (!row.final_result) continue
      try {
        const result = JSON.parse(String(row.final_result)) as FinalResult
        if (result?.schemaVersion === 1 && Array.isArray(result.items)) parsed.push(result)
      } catch {
        /* ignore malformed manifest */
      }
    }
    const revoked = await this.revokedAssets(tenantId, parsed)
    for (const result of parsed) {
      const assets = revoked.get(result.runId)
      if (!assets?.size) {
        out.set(result.runId, result)
        continue
      }
      const items = result.items.filter(item => !assets.has(item.assetId))
      const imageInputs = result.imageInputs?.filter(input => hasPublishedInput(result, items, input.assetId))
      out.set(result.runId, {
        ...result,
        items,
        ...(result.imageInputs ? { imageInputs: imageInputs?.length ? imageInputs : undefined } : {}),
      })
    }
    return out
  }

  async insertClonedManifest(
    tenantId: string,
    sessionId: string,
    runId: string,
    turnId: string,
    attemptId: string,
    finalResult: FinalResult,
  ): Promise<void> {
    const db = this.db
    await ready(db)
    await db.execute({
      sql: `INSERT INTO final_result_manifests(tenant_id, session_id, run_id, turn_id, attempt_id, items, final_result)
            VALUES(?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, session_id, run_id) DO UPDATE SET
              turn_id = excluded.turn_id,
              attempt_id = excluded.attempt_id,
              items = excluded.items,
              final_result = excluded.final_result`,
      args: [tenantId, sessionId, runId, turnId, attemptId, JSON.stringify(finalResult.items), JSON.stringify(finalResult)],
    })
  }

  async deleteForSession(tenantId: string, sessionId: string): Promise<void> {
    const db = this.db
    await ready(db)
    await db.batch([
      { sql: 'DELETE FROM final_result_manifests WHERE tenant_id = ? AND session_id = ?', args: [tenantId, sessionId] },
      { sql: 'DELETE FROM generated_image_batches WHERE tenant_id = ? AND session_id = ?', args: [tenantId, sessionId] },
      { sql: 'DELETE FROM generated_media_items WHERE tenant_id = ? AND session_id = ?', args: [tenantId, sessionId] },
      { sql: 'DELETE FROM result_asset_sources WHERE tenant_id = ? AND session_id = ?', args: [tenantId, sessionId] },
    ], 'write')
  }
}

export const finalResults = new FinalResultStore()
