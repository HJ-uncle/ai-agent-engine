import { compressionCoverage, prefixCompactionDigest } from './compression.js'
import type { CompressionPreview, PrefixCompactionAnchor, PrefixCompactionResult } from '../../core/agent-context/types.js'
import type { ConversationArchive, ConversationConditionalAppend, ConversationHistory, ConversationHistoryReadOptions, ConversationToolCallAnchor, Message, AgentContext } from '../../core/agent-context/index.js'
import { getDb } from '../sqlite/db.js'
import type { VisualReceipt } from '../../core/agent-loop/visual-receipt.js'
import { advanceVisualStatements, assertLive, visualEpoch, visualStale, withVisualGuard, type VisualGuard } from './visual-epoch.js'
import { appendSQLiteVisual, cleanupSQLiteVisual, endSQLiteGroup, readSQLiteVisual, visualKey, visualLine, visualScope } from './visual-log.js'
import type { Row } from '@libsql/client'
import { v4 as uuidv4 } from 'uuid'
import { estimateTokens } from '../../core/utils/tokens.js'
import { estimateModelHistoryTokens, estimateModelMessageTokens } from '../../core/utils/model-context.js'
import { toolResultTextLength } from '../../core/utils/multimodal-context.js'
import { CLEARED_TOOL_RESULT, CLEARED_TOOL_EVIDENCE_KEY, clearedToolEvidence, withoutToolEvidence } from '../../core/utils/tool-evidence.js'
import { adaptiveImages } from '../../core/utils/image-policy.js'
import { compactEvidenceText, withVisualEvidence } from '../../core/agent-loop/visual-evidence.js'
import { collectRetainedContext, expandRetainedContextMessages } from '../../core/agent-loop/retained-context.js'
import { compressionSplitIndex, type CompressionOptions } from './compression.js'
import { applyOSMMultiplier } from '../../core/osm.js'
import { serializeMessageMetadata, restoreModelInputContent } from './model-input-content.js'
import { BILLING_USAGE_KEYS } from './usage.js'
import { up as createUsageArchive } from '../sqlite/migrations/025_conversation_usage_archive.js'
import type { Client } from '@libsql/client'
import { createHash } from 'node:crypto'
import { assertCompressionContext, tryEnterCompressionCommit, withHistoryLock, withSessionHistoryLock, withSessionHistoryCompression, awaitCompressionSummary } from './serialization.js'
import { ensureProjectionReceipts, findActiveToolCallAnchor, readProjectionReceipt, validateProjection, writeProjectionReceipt } from './projection-receipts.js'
import { acknowledgeAdmissionUser, readAdmissionSeed, validateAdmissionUser } from '../root-admission/projection.js'
import { admissionError } from '../root-admission/index.js'
const ensureSQLiteDeliverySchema = async (_db: unknown) => {}
const invalidateSQLiteDeliveryStatements = (_scope: unknown) => [] as const
const sqliteHistoryScope = (tenantId: string, sessionId: string) => ({ tenantId, sessionId })
import { currentHistoryMaintenance, maintenancePinnedIds, maintenanceSummaryEvidence, reserveHistoryMaintenance } from '../../core/collaboration/history-maintenance.js'
import { registerSQLiteHistory } from './sqlite-origin.js'
import { windowProcessMessages } from './process-window.js'
import { displayTurn, displayUserIdentity, displayUserTurnIds, selectDisplayTurnIds, type DisplayOptions } from './display-history.js'
import { ensureDisplayHistoryRevision } from './sqlite-display-revision.js'
import type { ConversationDisplayHistory } from '../../core/agent-context/types.js'

type Ctx = { tenantId: string; sessionId: string }
function messageTimeSeconds(message: Message): number {
  const createdAt = message.createdAt ?? Date.now()
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error('Message createdAt must be a nonnegative integer timestamp')
  return createdAt / 1000
}
const usageArchiveReady = new WeakMap<Client, Promise<void>>()
function ensureUsageArchive(db: Client): Promise<void> {
  let pending = usageArchiveReady.get(db)
  if (!pending) {
    pending = createUsageArchive(db).catch(error => { usageArchiveReady.delete(db); throw error })
    usageArchiveReady.set(db, pending)
  }
  return pending
}
function billingCounterSql(key: string): string {
  return key === 'totalTokens'
    ? "COALESCE(json_extract(token_usage, '$.totalTokens'), COALESCE(json_extract(token_usage, '$.promptTokens'), 0) + COALESCE(json_extract(token_usage, '$.completionTokens'), 0))"
    : `json_extract(token_usage, '$.${key}')`
}

// Micro-compaction changes the model projection to a short marker, but the
// original tool output remains part of the user-visible transcript.  Keep the
// payload in message metadata so old SQLite databases need no schema change.
const MICRO_COMPACT_ARCHIVE_KEY = '__aetherMicroCompactArchive'

function restoreMicroCompactedTool(message: Message): Message {
  if (message.role !== 'tool' || message.content !== '[tool result cleared]' || !message.metadata || typeof message.metadata !== 'object') return message
  const metadata = message.metadata as Record<string, unknown>
  const archived = metadata[MICRO_COMPACT_ARCHIVE_KEY]
  if (!archived || typeof archived !== 'object' || typeof (archived as { content?: unknown }).content !== 'string') return message
  const { [MICRO_COMPACT_ARCHIVE_KEY]: _internal, ...visibleMetadata } = metadata
  const original = archived as { content: string; tokens?: number }
  return {
    ...message,
    content: original.content,
    ...(typeof original.tokens === 'number' ? { tokens: original.tokens } : {}),
    metadata: visibleMetadata,
  }
}

function rowToMessage(row: Row, options: { deferBodies?: boolean; deferReasoning?: boolean; sessionId?: string } = {}): Message & { conversationId?: string } {
  const role = row['role'] as string
  let content: any = row['content'] as string
  // tool 消息的 content 是工具输出字符串，永远保持原始字符串，不自动 JSON.parse
  // （read_file 返回 JSON 文本、read_image 返回 JSON 包装都需要保持字符串形式，
  //   由 openai.ts 等 adapter 自行解析处理）
  // 只对 user / assistant 消息做 JSON.parse（它们可能存储了 multipart array）
  if (role !== 'tool') {
    try {
      if (content.startsWith('[') || content.startsWith('{')) {
        content = JSON.parse(content)
      }
    } catch {
      /* ignore if not JSON */
    }
  }
  const tool_call_id = row['tool_call_id'] as string | null
  const tool_call_name = row['tool_call_name'] as string | null  // assistant 发起调用的工具名
  const tool_name = row['tool_name'] as string | null            // tool 结果消息的工具名（显示用）
  const tool_args = row['tool_args'] as string | null
  const tokens = row['tokens']
  const token_usage = row['token_usage'] as string | null
  const created_at = row['created_at']
  const conversation_id = row['conversation_id'] as string | null
  const message_id = row['message_id'] as string | null
  const reasoning_content = row['reasoning_content'] as string | null
  const model_id = row['model_id'] as string | null
  const metadata_raw = row['metadata'] as string | null

  const msg: Message & { conversationId?: string } = {
    ...(message_id ? { id: message_id } : {}),
    role: role as Message['role'],
    content,
    ...(reasoning_content != null ? { reasoningContent: reasoning_content } : {}),
    tokens: tokens != null ? Number(tokens) : 0,
    createdAt: created_at != null ? Number(created_at) * 1000 : 0,
    ...(conversation_id ? { conversationId: conversation_id } : {}),
    ...(model_id ? { modelId: model_id } : {}),
  }
  const deferredBytes = Number(row['deferred_body_bytes'])
  if (options.deferBodies && role === 'tool' && options.sessionId && msg.id && Number.isSafeInteger(deferredBytes) && deferredBytes > 0) {
    msg.content = ''
    msg.deferredBody = { sessionId: options.sessionId, messageId: msg.id, bytes: deferredBytes }
  }
  const deferredReasoningBytes = Number(row['deferred_reasoning_bytes'])
  if (options.deferReasoning && role === 'assistant' && options.sessionId && msg.id && Number.isSafeInteger(deferredReasoningBytes) && deferredReasoningBytes > 0) {
    delete msg.reasoningContent
    msg.deferredReasoning = { sessionId: options.sessionId, messageId: msg.id, bytes: deferredReasoningBytes }
  }

  if (metadata_raw) {
    try {
      msg.metadata = JSON.parse(metadata_raw)
    } catch {
      /* ignore */
    }
  }
  if (token_usage) {
    try {
      msg.usage = JSON.parse(token_usage)
    } catch {
      /* ignore malformed JSON */
    }
  }
  const thoughtSignature = msg.metadata?.providerToolSignature
  if (typeof thoughtSignature === 'string') delete msg.metadata.providerToolSignature
  restoreModelInputContent(msg)
  // Controller bodies are submitted as text, including literal JSON. Their
  // separate provider snapshot must not turn display text into content blocks.
  if (role === 'user' && msg.metadata?.collaborationDelivery?.source === 'user-controller') msg.content = row['content'] as string
  if (tool_call_id) {
    msg.toolCallId = tool_call_id
    msg.toolName = tool_name ?? undefined
  }
  if (tool_args) {
    try {
      const parsed = JSON.parse(tool_args)
      // Only attach toolCall if we also have a valid name.
      // Records written before the tool_call_name column existed have name=NULL
      // → skip constructing toolCall so the adapter won't emit a broken tool_use block.
      const resolvedName = tool_call_name ?? ''
      if (resolvedName) {
        msg.toolCall = {
          id: tool_call_id ?? '',
          name: resolvedName,
          ...(typeof msg.metadata?.planStepId === 'string' ? { planStepId: msg.metadata.planStepId } : {}),
          args: parsed,
          ...(typeof thoughtSignature === 'string' && thoughtSignature ? { thoughtSignature } : {}),
        }
      }
    } catch {
      /* ignore malformed JSON */
    }
  }
  return msg
}

// 默认历史窗口：每次实例化时动态读取 env + 应用 OSM 倍率，
// 保证 PUT /settings 热更新（OSM_MODE 切换 / HISTORY_MAX_TOKENS 修改）
// 能在下一个请求立即生效，而不需要重启进程。
// 与 react.ts 的 getToolOutputMaxChars() 策略完全对齐。
//
// 注意：若调用方显式传入 maxTokens（例如单元测试固定 cap），则不走此函数。
function getDefaultHistoryMaxTokens(): number {
  const base = parseInt(process.env.HISTORY_MAX_TOKENS ?? '20000', 10)
  return applyOSMMultiplier('historyMaxTokens', base)
}

// ============================================================================
// 会话级墓碑（Tombstone）
// ----------------------------------------------------------------------------
// 场景：客户端发起 DELETE /sessions/:sessionId 后，正在跑的 SSE 流可能尚未完全
// 终止，strategy.run 内部仍可能 await ctx.history.append(...) 把消息写回 DB，
// 导致下次 listSessions 时该 session "复活"。
//
// 墓碑机制：
//   - clear() 同时设置墓碑（默认 5 秒）
//   - append() 在写入前检查，若命中墓碑则丢弃本次写入
//   - 5 秒后自动失效，新的合法 chat 不受影响
// ============================================================================
const TOMBSTONE_TTL_MS = 5_000
const sessionTombstones = new Map<string, number>()

function tombstoneKey(tenantId: string, sessionId: string): string {
  return `${tenantId}:${sessionId}`
}

function setTombstone(tenantId: string, sessionId: string, ttlMs: number = TOMBSTONE_TTL_MS): void {
  sessionTombstones.set(tombstoneKey(tenantId, sessionId), Date.now() + ttlMs)
  // 顺手清理过期墓碑，避免 Map 无限增长
  const now = Date.now()
  for (const [k, expireAt] of sessionTombstones) {
    if (expireAt <= now) sessionTombstones.delete(k)
  }
}

function isTombstoned(tenantId: string, sessionId: string): boolean {
  const key = tombstoneKey(tenantId, sessionId)
  const expireAt = sessionTombstones.get(key)
  if (!expireAt) return false
  if (expireAt <= Date.now()) {
    sessionTombstones.delete(key)
    return false
  }
  return true
}

export class SQLiteConversationHistory implements ConversationHistory {
  private readonly maxTokens: number

  /**
   * @param maxTokens 显式传入时原样使用（单元测试固定 cap 的场景）；
   *                  不传时每次实例化都动态读取 env + 应用 Superpower 倍率，
   *                  确保 PUT /settings 热更新能立即生效。
   */
  constructor(maxTokens?: number) {
    this.maxTokens = maxTokens ?? getDefaultHistoryMaxTokens()
    registerSQLiteHistory(this, getDb(), rowToMessage)
  }

  async appendAdmissionUser(message: Message, ctx: Ctx, anchor: import('../root-admission/projection.js').AdmissionMessageAnchor): Promise<string> {
    // Admission can already hold this session's generation lease. The seed, message
    // and acknowledgement all belong to that session; do not upgrade to a tenant lock.
    return withSessionHistoryLock(ctx.tenantId, ctx.sessionId, async () => {
      const db = getDb(), seed = await readAdmissionSeed(db, ctx, anchor.rootRunId)
      validateAdmissionUser(message, seed, anchor)
      await this.append(message, ctx)
      const row = (await db.execute({ sql: 'SELECT role,content,conversation_id FROM conversations WHERE tenant_id=? AND session_id=? AND message_id=?', args: [ctx.tenantId, ctx.sessionId, anchor.userMessageId] })).rows[0]
      // rowToMessage auto-parses JSON-looking strings. Admission instead
      // verifies exact raw storage bytes against the captured original type.
      const content = typeof seed.message.content === 'string' ? seed.message.content : JSON.stringify(seed.message.content)
      if (!row || row.role !== 'user' || row.conversation_id !== anchor.turnId || row.content !== content) admissionError('ADMISSION_USER_PROJECTION_CONFLICT', 503)
      if (getDb() !== db) admissionError('ADMISSION_DATASOURCE_CHANGED', 503)
      await acknowledgeAdmissionUser(db, ctx, seed)
      return anchor.userMessageId
    })
  }

  async append(message: Message & { conversationId?: string }, ctx: Ctx): Promise<string> {
    // 墓碑期内丢弃写入：防止已被 DELETE 的会话被尚未终止的流式回写"复活"
    if (isTombstoned(ctx.tenantId, ctx.sessionId)) {
      return message.id ?? uuidv4()
    }
    const createdAt = messageTimeSeconds(message), db = getDb()
    await ensureUsageArchive(db)
    const messageId = message.id ?? uuidv4()
    await db.execute({
      sql: `INSERT INTO conversations
              (tenant_id, session_id, conversation_id, message_id, role, content, reasoning_content, tool_call_id, tool_call_name, tool_name, tool_args, tokens, token_usage, model_id, metadata, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE tenant_id=? AND session_id=? AND message_id=?)
              AND NOT EXISTS (SELECT 1 FROM conversation_usage_archive WHERE tenant_id=? AND session_id=? AND message_id=?)`,
      args: [
        ctx.tenantId,
        ctx.sessionId,
        (message as { conversationId?: string }).conversationId ?? null,
        messageId,
        message.role,
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
        message.reasoningContent ?? null,
        message.toolCallId ?? message.toolCall?.id ?? null,
        message.toolCall?.name ?? null,
        message.toolName ?? null,
        message.toolCall ? JSON.stringify(message.toolCall.args) : null,
        message.tokens ?? 0,
        message.usage ? JSON.stringify(message.usage) : null,
        message.modelId ?? null,
        serializeMessageMetadata(message.toolCall?.thoughtSignature ? { ...message, metadata: { ...message.metadata, providerToolSignature: message.toolCall.thoughtSignature } } : message),
        createdAt,
        ctx.tenantId, ctx.sessionId, messageId,
        ctx.tenantId, ctx.sessionId, messageId,
      ],
    })
    return messageId
  }

  async getHistory(ctx: Ctx & { inheritContext?: boolean }): Promise<Message[]> {
    const cleanMessages = await this.getRawMessages(ctx)
    
    // If inheritContext is false, only return the most recent user message (current new message)
    // This ensures the AI doesn't see previous conversation history
    if (ctx.inheritContext === false) {
      // Find the last user message (the current new message)
      for (let i = cleanMessages.length - 1; i >= 0; i--) {
        if (cleanMessages[i].role === 'user') {
          return [cleanMessages[i]]
        }
      }
      return []
    }
    
    return this.applyTokenWindow(cleanMessages)
  }

  async appendIfActiveToolCallAnchor(message: Message & { conversationId?: string }, ctx: Ctx,
    anchor: ConversationToolCallAnchor): Promise<ConversationConditionalAppend> {
    const messageId = validateProjection(message, anchor), createdAt = messageTimeSeconds(message), db = getDb()
    await ensureUsageArchive(db)
    await ensureProjectionReceipts(db)
    const tx = await db.transaction('write')
    try {
      const prior = await readProjectionReceipt(tx, ctx, messageId, anchor)
      if (prior?.disposition === 'pending') throw new Error('A pending JSONL projection must be reconciled by its owning backend')
      let disposition: ConversationConditionalAppend['disposition']
      if (prior) disposition = prior.disposition === 'appended' ? 'duplicate' : 'suppressed'
      else {
        const existing = (await tx.execute({ sql: `SELECT conversation_id, role, tool_call_id FROM conversations
          WHERE tenant_id=? AND session_id=? AND message_id=?`, args: [ctx.tenantId, ctx.sessionId, messageId] })).rows[0]
        const archived = (await tx.execute({ sql: `SELECT conversation_id FROM conversation_usage_archive
          WHERE tenant_id=? AND session_id=? AND message_id=?`, args: [ctx.tenantId, ctx.sessionId, messageId] })).rows[0]
        if (existing || archived) {
          if (existing && (existing.role !== message.role || (existing.tool_call_id ?? null) !== (message.toolCallId ?? null)
            || String(existing.conversation_id ?? '') !== anchor.conversationId)
            || archived && String(archived.conversation_id ?? '') !== anchor.conversationId)
            throw new Error('History projection result identity collision')
          disposition = 'duplicate'
        } else if (isTombstoned(ctx.tenantId, ctx.sessionId) || !await findActiveToolCallAnchor(tx, ctx, anchor)) disposition = 'suppressed'
        else {
          // The physical write transaction owns both this predicate and INSERT.
          // A different connection's delete/compaction cannot interleave them.
          await tx.execute({ sql: `INSERT INTO conversations
            (tenant_id, session_id, conversation_id, message_id, role, content, reasoning_content, tool_call_id,
              tool_call_name, tool_name, tool_args, tokens, token_usage, model_id, metadata, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            args: [ctx.tenantId, ctx.sessionId, message.conversationId ?? null, messageId, message.role,
              typeof message.content === 'string' ? message.content : JSON.stringify(message.content), message.reasoningContent ?? null,
              message.toolCallId ?? null, null, message.toolName ?? null, null, message.tokens ?? 0,
              message.usage ? JSON.stringify(message.usage) : null, message.modelId ?? null, serializeMessageMetadata(message),
              createdAt] })
          disposition = 'appended'
        }
        await writeProjectionReceipt(tx, ctx, messageId, anchor, { backend: 'sqlite', disposition: disposition === 'duplicate' ? 'appended' : disposition,
          epoch: 0, anchorSequence: null })
      }
      await tx.commit()
      return { messageId, disposition }
    } catch (error) {
      // A committed transaction may lose its ACK; do not mask that original
      // persistence failure with a second request to its already closed handle.
      if (!tx.closed) {
        try { await tx.rollback() }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], 'History projection persistence failed and rollback did not complete') }
      }
      throw error
    }
    finally { tx.close() }
  }

  async visualEpoch(ctx: Ctx): Promise<number> {
    const db = getDb()
    endSQLiteGroup(db)
    return visualEpoch(db, visualScope(ctx))
  }

  async readVisual(ctx: Ctx, key: string, guard?: VisualGuard): Promise<VisualReceipt[]> {
    const db = getDb()
    endSQLiteGroup(db)
    return withVisualGuard(db, ctx, visualScope(ctx), guard, async (tx, address) => {
      const result = await readSQLiteVisual(tx, address, visualKey(key))
      assertLive(guard)
      return result
    })
  }

  async appendVisual(ctx: Ctx, key: string, receipt: VisualReceipt, guard?: VisualGuard): Promise<void> {
    const line = visualLine(key, receipt)
    if (isTombstoned(ctx.tenantId, ctx.sessionId)) return guard ? visualStale() : undefined
    await appendSQLiteVisual(getDb(), ctx, line, guard)
  }

  async getFullHistory(ctx: Ctx, options: ConversationHistoryReadOptions = {}): Promise<Message[]> {
    return this.getRawMessages(ctx, options)
  }
  async hasSessionHistory(ctx: Ctx): Promise<boolean> {
    const db = getDb()
    await ensureUsageArchive(db)
    const [conv, archive] = await Promise.all([
      db.execute({ sql: 'SELECT 1 FROM conversations WHERE tenant_id = ? AND session_id = ? LIMIT 1', args: [ctx.tenantId, ctx.sessionId] }),
      db.execute({ sql: 'SELECT 1 FROM conversation_usage_archive WHERE tenant_id = ? AND session_id = ? LIMIT 1', args: [ctx.tenantId, ctx.sessionId] }),
    ])
    return conv.rows.length > 0 || archive.rows.length > 0
  }

  async writeForkedSession(ctx: Ctx, messages: Array<Message & { conversationId?: string }>): Promise<void> {
    const db = getDb()
    await ensureUsageArchive(db)
    await ensureSQLiteDeliverySchema(db)
    sessionTombstones.delete(tombstoneKey(ctx.tenantId, ctx.sessionId))
    const tx = await db.transaction('write')
    try {
      const existing = await tx.execute({
        sql: `SELECT 1 FROM conversations WHERE tenant_id = ? AND session_id = ?
              UNION ALL
              SELECT 1 FROM conversation_usage_archive WHERE tenant_id = ? AND session_id = ?
              LIMIT 1`,
        args: [ctx.tenantId, ctx.sessionId, ctx.tenantId, ctx.sessionId],
      })
      if (existing.rows.length > 0) {
        throw Object.assign(new Error('Target session already exists'), { statusCode: 409 })
      }
      for (const message of messages) {
        const messageId = message.id ?? uuidv4()
        const createdAt = messageTimeSeconds(message)
        await tx.execute({
          sql: `INSERT INTO conversations
                  (tenant_id, session_id, conversation_id, message_id, role, content, reasoning_content, tool_call_id, tool_call_name, tool_name, tool_args, tokens, token_usage, model_id, metadata, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ctx.tenantId,
            ctx.sessionId,
            message.conversationId ?? null,
            messageId,
            message.role,
            typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            message.reasoningContent ?? null,
            message.toolCallId ?? message.toolCall?.id ?? null,
            message.toolCall?.name ?? null,
            message.toolName ?? null,
            message.toolCall ? JSON.stringify(message.toolCall.args) : null,
            message.tokens ?? 0,
            message.usage ? JSON.stringify(message.usage) : null,
            message.modelId ?? null,
            serializeMessageMetadata(message.toolCall?.thoughtSignature ? { ...message, metadata: { ...message.metadata, providerToolSignature: message.toolCall.thoughtSignature } } : message),
            createdAt,
          ],
        })
      }
      await tx.commit()
    } catch (error) {
      if (!tx.closed) await tx.rollback()
      throw error
    } finally {
      tx.close()
    }
  }

  async getActiveToolCallAnchor(ctx: Ctx, key: ConversationToolCallAnchor): Promise<ConversationToolCallAnchor | null> {
    return findActiveToolCallAnchor(getDb(), ctx, key)
  }

  /**
   * SQLite compaction is a transactional rebuild, so rows summarized in a
   * previous compaction are no longer recoverable from this backend.  Expose
   * the current durable projection through the same archive contract so the
   * API remains backend-neutral; JSONL can additionally expand its retained
   * append-only transcript.
   */
  async getArchive(ctx: Ctx): Promise<ConversationArchive> {
    // getFullHistory is the compact model projection.  Restore any tool
    // output retained by micro-compaction only for this explicit user archive.
    const messages = (await this.getFullHistory(ctx)).map(restoreMicroCompactedTool)
    const summaryMessage = messages.find((message) => {
      const metadata = message.metadata as Record<string, unknown> | undefined
      return message.role === 'system' && metadata?.isCompactSummary === true
    })
    return {
      messages,
      compressed: Boolean(summaryMessage),
      ...(summaryMessage && typeof summaryMessage.content === 'string'
        ? { summary: { content: summaryMessage.content } }
        : {}),
      currentMessageCount: messages.length,
      backend: 'sqlite',
    }
  }

  async getDisplayHistory(ctx: Ctx, options: DisplayOptions = {}): Promise<ConversationDisplayHistory> {
    selectDisplayTurnIds([], { limit: options.limit })
    const db = getDb()
    await ensureDisplayHistoryRevision(db)
    await db.execute({ sql: `INSERT INTO conversation_display_revisions (tenant_id,session_id,identity)
      VALUES (?,?,lower(hex(randomblob(16)))) ON CONFLICT(tenant_id,session_id) DO NOTHING`, args: [ctx.tenantId, ctx.sessionId] })
    const tx = await db.transaction('read')
    try {
      // Reading rows and mutation counter in the same transaction prevents a stale cache authority.
      const threshold = 16 * 1024, reasoningThreshold = 1024
      const sql = options.deferBodies === true || options.deferReasoning === true
        ? `SELECT id,message_id,role,
             ${options.deferBodies === true ? `CASE WHEN role='tool' AND length(CAST(content AS BLOB)) >= ${threshold} THEN '' ELSE content END` : 'content'} AS content,
             ${options.deferBodies === true ? `CASE WHEN role='tool' AND length(CAST(content AS BLOB)) >= ${threshold} THEN length(CAST(content AS BLOB)) ELSE NULL END` : 'NULL'} AS deferred_body_bytes,
             ${options.deferReasoning === true ? `CASE WHEN role='assistant' AND length(CAST(reasoning_content AS BLOB)) >= ${reasoningThreshold} THEN '' ELSE reasoning_content END` : 'reasoning_content'} AS reasoning_content,
             ${options.deferReasoning === true ? `CASE WHEN role='assistant' AND length(CAST(reasoning_content AS BLOB)) >= ${reasoningThreshold} THEN length(CAST(reasoning_content AS BLOB)) ELSE NULL END` : 'NULL'} AS deferred_reasoning_bytes,
             tool_call_id,tool_call_name,tool_name,tool_args,tokens,token_usage,model_id,metadata,created_at,conversation_id
           FROM conversations WHERE tenant_id=? AND session_id=? ORDER BY created_at ASC,id ASC`
        : `SELECT * FROM conversations WHERE tenant_id=? AND session_id=? ORDER BY created_at ASC,id ASC`
      const result = await tx.execute({ sql, args: [ctx.tenantId, ctx.sessionId] })
      const marker = (await tx.execute({ sql: `SELECT identity,revision FROM conversation_display_revisions WHERE tenant_id=? AND session_id=?`,
        args: [ctx.tenantId, ctx.sessionId] })).rows[0]
      const all = result.rows.map(row => {
        const message = restoreMicroCompactedTool(rowToMessage(row, options.deferBodies === true || options.deferReasoning === true
          ? { deferBodies: options.deferBodies === true, deferReasoning: options.deferReasoning === true, sessionId: ctx.sessionId } : undefined))
        return { ...message, id: message.id || `sqlite-row:${row.id}` }
      })
      const userMessages = all.filter(message => message.role === 'user')
      const userTurns = displayUserTurnIds(userMessages.map(displayUserIdentity), options.groupRootFollowups,
        options.groupSteers && !ctx.sessionId.startsWith('subagent-'))
      const turns = userMessages.filter(message => userTurns.get(message.id!) === message.id).map(displayTurn)
      const loadedTurnIds = selectDisplayTurnIds(turns.map(turn => turn.userMessageId), options, userTurns)
      const selected = new Set(loadedTurnIds), messages: Message[] = []
      let currentUser: string | undefined, completeness: ConversationDisplayHistory['completeness'] = 'complete'
      for (const message of all) {
        if (message.role === 'system' && message.metadata?.isCompactSummary) { completeness = 'sqlite_compacted'; continue }
        if (message.role === 'user') currentUser = userTurns.get(message.id!)
        if (selected.has(currentUser ?? '')) messages.push(message)
      }
      const mutationRevision = `${String(marker.identity)}:${String(marker.revision)}`
      const revision = createHash('sha256').update(mutationRevision).update(JSON.stringify(all)).digest('hex')
      await tx.commit()
      return { schemaVersion: 1, ...(options.groupRootFollowups ? { grouping: 'root' as const } : {}),
        turns, messages: options.processPage === undefined ? messages : windowProcessMessages(messages, loadedTurnIds, options.processPage),
        loadedTurnIds, revision, mutationRevision, backend: 'sqlite', completeness }
    } catch (error) { if (!tx.closed) await tx.rollback(); throw error }
    finally { tx.close() }
  }

  private async getRawMessages(ctx: Ctx, options: ConversationHistoryReadOptions = {}): Promise<Message[]> {
    const db = getDb()
    await ensureUsageArchive(db)
    const threshold = 16 * 1024, reasoningThreshold = 1024
    const sql = options.deferBodies === true || options.deferReasoning === true
      ? `SELECT id,message_id,role,
           ${options.deferBodies === true ? `CASE WHEN role='tool' AND length(CAST(content AS BLOB)) >= ${threshold} THEN '' ELSE content END` : 'content'} AS content,
           ${options.deferBodies === true ? `CASE WHEN role='tool' AND length(CAST(content AS BLOB)) >= ${threshold} THEN length(CAST(content AS BLOB)) ELSE NULL END` : 'NULL'} AS deferred_body_bytes,
           ${options.deferReasoning === true ? `CASE WHEN role='assistant' AND length(CAST(reasoning_content AS BLOB)) >= ${reasoningThreshold} THEN '' ELSE reasoning_content END` : 'reasoning_content'} AS reasoning_content,
           ${options.deferReasoning === true ? `CASE WHEN role='assistant' AND length(CAST(reasoning_content AS BLOB)) >= ${reasoningThreshold} THEN length(CAST(reasoning_content AS BLOB)) ELSE NULL END` : 'NULL'} AS deferred_reasoning_bytes,
           tool_call_id,tool_call_name,tool_name,tool_args,tokens,token_usage,model_id,metadata,created_at,conversation_id
         FROM conversations WHERE tenant_id=? AND session_id=? ORDER BY created_at ASC,id ASC`
      : `SELECT * FROM conversations WHERE tenant_id=? AND session_id=? ORDER BY created_at ASC,id ASC`
    const result = await db.execute({ sql, args: [ctx.tenantId, ctx.sessionId] })
    const allRows = result.rows
    const allMessages = allRows.map(row => rowToMessage(row, options.deferBodies === true || options.deferReasoning === true ? { deferBodies: options.deferBodies === true, deferReasoning: options.deferReasoning === true, sessionId: ctx.sessionId } : undefined))

    // 清理孤立的模型消息，但读取历史不能丢失已产生的调用用量。
    // ⚠️ 注意：绝不能在“找不到 user 消息”时删除整个会话！
    //    压缩（compress）后会话可能只剩 system 摘要 + assistant 反馈，此时没有 user 行；
    //    若在此执行 DELETE 会把整个会话历史永久清空（历史数据丢失事故的根因）。
    //    因此仅当存在 user 消息时，清理 user 之前的孤立 non-user 行；否则保留原样返回。
    const firstUserIdx = allRows.findIndex((r) => r['role'] === 'user')
    if (firstUserIdx === -1) {
      return allMessages
    }
    if (firstUserIdx > 0) {
      // 仅删除 assistant/tool 类型的前缀孤立行；system 摘要合法保留
      const orphanIds = allRows
        .slice(0, firstUserIdx)
        .filter((r) => r['role'] !== 'system')
        .map((r) => r['id'] as number)
      if (orphanIds.length > 0) {
        const firstUser = allRows[firstUserIdx]
        const prefix = `tenant_id=? AND session_id=? AND role<>'system'
          AND (created_at<? OR (created_at=? AND id<?))`
        const args = [ctx.tenantId, ctx.sessionId, firstUser.created_at, firstUser.created_at, firstUser.id]
        // Preserve billing and remove its model row in one transaction; lazy
        // JSONL migration can subsequently carry the hidden usage receipt.
        await db.batch([{
          sql: `INSERT INTO conversation_usage_archive
            (tenant_id, session_id, message_id, conversation_id, row_id, token_usage)
            SELECT tenant_id, session_id, message_id, conversation_id, id, token_usage FROM conversations
            WHERE ${prefix} AND token_usage IS NOT NULL
            ON CONFLICT(tenant_id, session_id, message_id) DO UPDATE SET
              conversation_id=excluded.conversation_id, row_id=excluded.row_id, token_usage=excluded.token_usage`,
          args,
        }, { sql: `DELETE FROM conversations WHERE ${prefix}`, args }], 'write')
      }
    }
    // 过滤掉 firstUserIdx 之前的 assistant/tool 孤立行，保留 system 前缀
    if (firstUserIdx > 0) {
      const systemPrefix = allMessages.slice(0, firstUserIdx).filter((m) => m.role === 'system')
      return [...systemPrefix, ...allMessages.slice(firstUserIdx)]
    }
    return allMessages
  }

  /** 按 conversationId 查询单轮对话的所有消息 */
  async getByConversationId(conversationId: string, tenantId: string): Promise<(Message & { conversationId?: string })[]> {
    const db = getDb()
    const result = await db.execute({
      sql: `SELECT message_id, role, content, reasoning_content, tool_call_id, tool_call_name, tool_name, tool_args, tokens, token_usage, created_at, conversation_id, metadata
            FROM conversations
            WHERE conversation_id = ? AND tenant_id = ?
            ORDER BY created_at ASC, id ASC`,
      args: [conversationId, tenantId],
    })
    return result.rows.map(row => rowToMessage(row))
  }

  /** 获取单条消息 */
  async getMessageById(messageId: string, tenantId: string, sessionId?: string): Promise<(Message & { conversationId?: string; dbId: number }) | null> {
    const db = getDb()
    const result = await db.execute({
      sql: `SELECT id, message_id, role, content, reasoning_content, tool_call_id, tool_call_name, tool_name, tool_args, tokens, token_usage, created_at, conversation_id, metadata
            FROM conversations
            WHERE message_id = ? AND tenant_id = ?${sessionId === undefined ? '' : ' AND session_id = ?'}`,
      args: [messageId, tenantId, ...(sessionId === undefined ? [] : [sessionId])],
    })
    if (result.rows.length === 0) return null
    const row = result.rows[0]
    return { ...rowToMessage(row), dbId: Number(row['id']) }
  }

  /** 硬删除指定消息 */
  async deleteMessage(messageId: string, tenantId: string): Promise<void> {
    const db = getDb()
    await ensureUsageArchive(db)
    await ensureSQLiteDeliverySchema(db)
    await db.batch([{
      sql: `DELETE FROM conversations WHERE message_id = ? AND tenant_id = ?`,
      args: [messageId, tenantId],
    }, { sql: 'DELETE FROM conversation_usage_archive WHERE message_id=? AND tenant_id=?', args: [messageId, tenantId] }], 'write')
  }

  /** 更新消息内容（用于编辑功能） */
  async updateMessageContent(messageId: string, tenantId: string, content: string | any[], tokens: number, metadata?: any): Promise<void> {
    const db = getDb()
    await ensureSQLiteDeliverySchema(db)
    await db.batch([...invalidateSQLiteDeliveryStatements({
      sql: 'SELECT tenant_id,session_id FROM conversations WHERE tenant_id=? AND message_id=?', args: [tenantId, messageId],
    }), {
      sql: `UPDATE conversations SET content = ?, tokens = ?, metadata = ? WHERE message_id = ? AND tenant_id = ?`,
      args: [
        typeof content === 'string' ? content : JSON.stringify(content), 
        tokens, 
        serializeMessageMetadata({ metadata: withoutToolEvidence(metadata) }),
        messageId, 
        tenantId
      ],
    }], 'write')
  }

  /** 硬删除指定ID之后的消息 */
  async deleteMessagesAfterId(id: number, sessionId: string, tenantId: string): Promise<void> {
    const db = getDb()
    endSQLiteGroup(db)
    await ensureUsageArchive(db)
    await ensureSQLiteDeliverySchema(db)
    const scope = visualScope({ tenantId, sessionId })
    const [, reset] = await db.batch([...advanceVisualStatements(scope), ...invalidateSQLiteDeliveryStatements(sqliteHistoryScope(tenantId, sessionId)), {
      sql: `DELETE FROM conversation_usage_archive WHERE tenant_id=? AND session_id=? AND
        (row_id>? OR message_id IN (SELECT message_id FROM conversations WHERE tenant_id=? AND session_id=? AND id>?))`,
      args: [tenantId, sessionId, id, tenantId, sessionId, id],
    }, {
      sql: `DELETE FROM conversations WHERE tenant_id = ? AND session_id = ? AND id > ?`,
      args: [tenantId, sessionId, id],
    }], 'write')
    await cleanupSQLiteVisual(db, scope, Number(reset.rows[0]?.retired))
  }

  /** 硬删除一整轮对话（同一 conversation_id 的所有行） */
  async deleteByConversationId(conversationId: string, tenantId: string, sessionId?: string): Promise<number> {
    const db = getDb()
    await ensureUsageArchive(db)
    await ensureSQLiteDeliverySchema(db)
    const filter = `conversation_id=? AND tenant_id=?${sessionId === undefined ? '' : ' AND session_id=?'}`
    const args = sessionId === undefined ? [conversationId, tenantId] : [conversationId, tenantId, sessionId]
    const before = await db.execute({ sql: `SELECT COUNT(*) as cnt FROM conversations WHERE ${filter}`, args })
    const count = Number(before.rows[0]?.['cnt'] ?? 0)
    await db.batch([...invalidateSQLiteDeliveryStatements({
      sql: `SELECT tenant_id,session_id FROM conversations WHERE ${filter}
        UNION SELECT tenant_id,session_id FROM conversation_usage_archive WHERE ${filter}`,
      args: [...args, ...args],
    }), {
      sql: `DELETE FROM conversations WHERE ${filter}`, args,
    }, { sql: `DELETE FROM conversation_usage_archive WHERE ${filter}`, args }], 'write')
    return count
  }

  /**
   * 滑动窗口裁剪：当历史 tokens 超过 maxTokens 时，
   * 从最旧的消息开始丢弃（保留最近的对话上下文）。
   * system 消息（摘要）始终保留在开头。
   * 所有消息内容保持原文，不做截断（工具输出等大内容靠丢弃旧消息来控制总量）。
   */
  private applyTokenWindow(messages: Message[]): Message[] {
    // 1. 统计所有消息的 token 数
    const total = messages.reduce((sum, m) => sum + (m.tokens ?? estimateTokens(m.content)), 0)
    if (total <= this.maxTokens) return messages

    // 2. 分离开头的 system 消息（摘要），对剩余消息做滑动窗口
    let systemPrefix: Message[] = []
    let rest = messages
    if (messages.length > 0 && messages[0].role === 'system') {
      systemPrefix = [messages[0]]
      rest = messages.slice(1)
    }

    // 3. 从最旧的消息开始丢弃，直到 token 数满足限制（至少保留最后 2 条）
    let windowTokens = total - systemPrefix.reduce((s, m) => s + (m.tokens ?? estimateTokens(m.content)), 0)
    let startIdx = 0
    while (startIdx < rest.length - 2 && windowTokens > this.maxTokens) {
      windowTokens -= (rest[startIdx].tokens ?? estimateTokens(rest[startIdx].content))
      startIdx++
    }

    return [...systemPrefix, ...rest.slice(startIdx)]
  }

  /**
   * Returns the session-wide total usage (sum of all messages' token_usage JSON).
   * This is used by the frontend to show the "lifetime" consumption of the session,
   * even when some messages have been windowed out of the active context.
   */
  async getSessionUsage(ctx: Ctx, conversationId?: string): Promise<Record<string, number>> {
    const totals = await this.getUsageTotals(ctx, conversationId)
    return conversationId === undefined ? totals.sessionUsage : totals.turnUsage
  }

  /** Read session and turn counters from one SQL snapshot. */
  async getUsageTotals(ctx: Ctx, conversationId?: string): Promise<{ sessionUsage: Record<string, number>; turnUsage: Record<string, number> }> {
    const db = getDb()
    await ensureUsageArchive(db)
    const fields = BILLING_USAGE_KEYS.flatMap(key => [
      `COALESCE(SUM(CAST(${billingCounterSql(key)} AS INTEGER)), 0) AS ${key}`,
      `COALESCE(SUM(CASE WHEN same_turn=1 THEN CAST(${billingCounterSql(key)} AS INTEGER) ELSE 0 END), 0) AS turn_${key}`,
    ]).join(', ')
    const rs = await db.execute({
      sql: `SELECT ${fields} FROM (
        SELECT token_usage, CASE WHEN conversation_id=? THEN 1 ELSE 0 END AS same_turn FROM (
          SELECT token_usage, conversation_id FROM conversations WHERE tenant_id=? AND session_id=?
          UNION ALL
          SELECT a.token_usage, a.conversation_id FROM conversation_usage_archive a
          WHERE a.tenant_id=? AND a.session_id=? AND NOT EXISTS (
            SELECT 1 FROM conversations c WHERE c.tenant_id=a.tenant_id AND c.session_id=a.session_id AND c.message_id=a.message_id
          )
        )
      )`,
      args: [conversationId ?? null, ctx.tenantId, ctx.sessionId, ctx.tenantId, ctx.sessionId],
    })
    const row = rs.rows[0]
    return {
      sessionUsage: Object.fromEntries(BILLING_USAGE_KEYS.map(key => [key, Number(row?.[key] ?? 0)])),
      turnUsage: Object.fromEntries(BILLING_USAGE_KEYS.map(key => [key, Number(row?.[`turn_${key}`] ?? 0)])),
    }
  }

  /** Compact SQLite calls migrate as billing-only receipts, never model input. */
  async getArchivedUsage(ctx: Ctx): Promise<Array<{ messageId: string; conversationId?: string; usage: Record<string, number>; dbId: number }>> {
    const db = getDb()
    await ensureUsageArchive(db)
    const rows = await db.execute({ sql: `SELECT a.* FROM conversation_usage_archive a
      WHERE a.tenant_id=? AND a.session_id=? AND NOT EXISTS (
        SELECT 1 FROM conversations c WHERE c.tenant_id=a.tenant_id AND c.session_id=a.session_id AND c.message_id=a.message_id)
      ORDER BY a.row_id ASC`, args: [ctx.tenantId, ctx.sessionId] })
    return rows.rows.map(row => ({ messageId: String(row.message_id), dbId: Number(row.row_id),
      ...(row.conversation_id ? { conversationId: String(row.conversation_id) } : {}), usage: JSON.parse(String(row.token_usage)) }))
  }

  async clear(ctx: Ctx, options?: { tombstone?: boolean }): Promise<void> {
    const db = getDb()
    endSQLiteGroup(db)
    await ensureUsageArchive(db)
    await ensureSQLiteDeliverySchema(db)
    // 默认设置墓碑：阻止后续 N 秒内的 append（防止正在跑的 SSE 流回写"复活"会话）。
    // 调用方若要在删除后立即重建历史（如 compress），应传 { tombstone: false }，
    // 否则紧随其后的 append 会被墓碑静默丢弃，导致重建内容丢失。
    if (options?.tombstone !== false) {
      setTombstone(ctx.tenantId, ctx.sessionId)
    }
    const scope = visualScope(ctx)
    const [, reset] = await db.batch([...advanceVisualStatements(scope), ...invalidateSQLiteDeliveryStatements(sqliteHistoryScope(ctx.tenantId, ctx.sessionId)), {
      sql: 'DELETE FROM conversations WHERE tenant_id = ? AND session_id = ?',
      args: [ctx.tenantId, ctx.sessionId],
    }, { sql: 'DELETE FROM conversation_usage_archive WHERE tenant_id=? AND session_id=?', args: [ctx.tenantId, ctx.sessionId] }], 'write')
    await cleanupSQLiteVisual(db, scope, Number(reset.rows[0]?.retired))
  }

  /** 列出该租户下所有有历史消息的 session，按最新消息时间倒序 */
  async listSessions(tenantId: string): Promise<Array<{
    sessionId: string;
    lastMessage: string;
    lastAt: number;
    messageCount: number;
    /** 首条用户消息原文（可能含附件结构 JSON），前端做纯文本化 + 截断作为标题 */
    title?: string;
    /** 最后一条助手消息原文，前端提取纯文本作为副标题 */
    lastReply?: string;
    agentId?: string | null;
    metadata?: any;
    totalUsage?: Record<string, number>;
  }>> {
    const { getSubagentStore } = await import('../../core/subagent/store.js')
    const childSessions = new Set(await getSubagentStore().listChildSessionIds(tenantId))
    const db = getDb()
    await ensureUsageArchive(db)
    const billed = await db.execute({ sql: `SELECT session_id, ${BILLING_USAGE_KEYS.map(key =>
      `COALESCE(SUM(CAST(${billingCounterSql(key)} AS INTEGER)), 0) AS ${key}`).join(', ')}
      FROM (SELECT session_id, token_usage FROM conversations WHERE tenant_id=?
        UNION ALL SELECT a.session_id, a.token_usage FROM conversation_usage_archive a WHERE a.tenant_id=?
        AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.tenant_id=a.tenant_id AND c.session_id=a.session_id AND c.message_id=a.message_id))
      GROUP BY session_id`, args: [tenantId, tenantId] })
    const billingBySession = new Map(billed.rows.map(row => [String(row.session_id),
      Object.fromEntries(BILLING_USAGE_KEYS.map(key => [key, Number(row[key] ?? 0)]))]))
    const rs = await db.execute({
      sql: `SELECT c.session_id,
                   s.agent_id,
                   s.metadata,
                   COUNT(*) as cnt,
                   MAX(c.created_at) as last_at,
                   (SELECT content FROM conversations c2
                    WHERE c2.tenant_id = c.tenant_id AND c2.session_id = c.session_id
                      AND c2.role IN ('user','assistant')
                    ORDER BY c2.created_at DESC LIMIT 1) as last_msg,
                   (SELECT content FROM conversations c3
                    WHERE c3.tenant_id = c.tenant_id AND c3.session_id = c.session_id
                      AND c3.role = 'user'
                    ORDER BY c3.created_at ASC LIMIT 1) as first_user_msg,
                   (SELECT content FROM conversations c4
                    WHERE c4.tenant_id = c.tenant_id AND c4.session_id = c.session_id
                      AND c4.role = 'assistant'
                    ORDER BY c4.created_at DESC LIMIT 1) as last_assistant_msg
            FROM conversations c
            LEFT JOIN sessions s ON s.session_id = c.session_id AND s.tenant_id = c.tenant_id
            WHERE c.tenant_id = ? AND c.role IN ('user','assistant') AND c.session_id NOT LIKE 'subagent-%'
            GROUP BY c.session_id
            ORDER BY last_at DESC`,
      args: [tenantId],
    })
    return rs.rows.filter(row => !childSessions.has(String(row['session_id']))).map((row) => {
      let metadata = undefined
      if (row['metadata']) {
        try {
          metadata = JSON.parse(String(row['metadata']))
        } catch { /* ignore */ }
      }

      return {
        sessionId:    String(row['session_id']),
        agentId:      row['agent_id'] ? String(row['agent_id']) : null,
        metadata:     metadata,
        lastMessage:  String(row['last_msg'] ?? '').slice(0, 50),
        title:        row['first_user_msg'] ? String(row['first_user_msg']) : undefined,
        lastReply:    row['last_assistant_msg'] ? String(row['last_assistant_msg']) : undefined,
        lastAt:       Number(row['last_at']) * 1000,
        messageCount: Number(row['cnt']),
        totalUsage: billingBySession.get(String(row.session_id))
      }
    })
  }

  /**
   * Returns the windowed token count — i.e. the sum of tokens for the messages
   * that getHistory() would actually return after the sliding-window cap.
   * This is what the agent loop should use for budget checks.
   */
  async getTokenCount(ctx: Ctx): Promise<number> {
    const windowed = await this.getHistory(ctx)
    return windowed.reduce((sum, m) => sum + (m.tokens ?? estimateTokens(m.content)), 0)
  }

  /**
   * Returns the raw total token count across ALL stored messages before any
   * windowing is applied. Used to decide when to compress.
   */
  async getRawTokenCount(ctx: Ctx): Promise<number> {
    const db = getDb()
    const result = await db.execute({
      sql: `SELECT COALESCE(SUM(tokens), 0) as total
            FROM conversations
            WHERE tenant_id = ? AND session_id = ?`,
      args: [ctx.tenantId, ctx.sessionId],
    })
    const row = result.rows[0]
    return row ? Number(row['total']) : 0
  }

  private async readCompression(ctx: Ctx & { signal?: AbortSignal }, keepRecent: number | CompressionOptions) {
    const db = getDb()
    await ensureSQLiteDeliverySchema(db)
    const maintenance = currentHistoryMaintenance(db, ctx, 'sqlite')
    const readStatement = {
      sql: `SELECT *
            FROM conversations
            WHERE tenant_id = ? AND session_id = ?
            ORDER BY created_at ASC, id ASC`,
      args: [ctx.tenantId, ctx.sessionId],
    }
    const digest = (rows: Row[]) => createHash('sha256').update(JSON.stringify(rows,
      (_key, value) => typeof value === 'bigint' ? String(value) : value)).digest('hex')
    const prepared = await withHistoryLock(ctx.tenantId, async () => {
      assertCompressionContext(ctx)
      await ensureUsageArchive(db)
      const result = await db.execute(readStatement)
      const allMessages = result.rows.map(row => rowToMessage(row))
      const tokensBefore = estimateModelHistoryTokens(allMessages)
      const splitIdx = compressionSplitIndex(allMessages, keepRecent)
      const pinned = maintenance ? await maintenancePinnedIds(allMessages, maintenance) : new Set<string>()
      const agentIds = Object.hasOwn(result.rows[0] ?? {}, 'agent_id')
        ? new Map(result.rows.map(row => [String(row.message_id ?? ''), row.agent_id])) : undefined
      const olderMessages = allMessages.slice(0, splitIdx).filter(message => !pinned.has(message.id ?? ''))
      const recentMessages = allMessages.filter((message, index) => index >= splitIdx || pinned.has(message.id ?? ''))
      const retiredRows = result.rows.filter((row, index) => index < splitIdx && !pinned.has(String(row.message_id)))
      const pinnedRows = result.rows.filter(row => pinned.has(String(row.message_id)))
      const floorSeq = result.rows.reduce((max, row, index) =>
        allMessages[index]?.metadata?.isCompactSummary ? Math.max(max, Number(row.id)) : max, 0)
      const leafSeq = retiredRows.reduce((max, row) => Math.max(max, Number(row.id)), 0)
      return { pinned: [...pinned], tokensBefore, olderMessages, recentMessages, retiredRows, pinnedRows,
        floorSeq, leafSeq, revision: digest(result.rows), agentIds }
    })
    const coverage = compressionCoverage(ctx, 'sqlite', prepared.olderMessages, prepared.pinned)
    const leafMessageId = prepared.olderMessages.at(-1)?.id
    const anchor: PrefixCompactionAnchor | undefined = coverage && leafMessageId && prepared.retiredRows.length
      ? {
          backend: 'sqlite',
          coverage,
          prefixDigest: prefixCompactionDigest([
            'sqlite', ctx.tenantId, ctx.sessionId, prepared.floorSeq, prepared.leafSeq,
            prepared.pinned, prepared.retiredRows, prepared.pinnedRows,
          ]),
          leafMessageId,
          leafSeq: prepared.leafSeq,
          retainedUuids: prepared.pinned,
          olderCount: prepared.olderMessages.length,
          floorSeq: prepared.floorSeq,
        }
      : undefined
    const preview: CompressionPreview = {
      source: maintenanceSummaryEvidence(prepared.olderMessages, maintenance),
      coverage,
      ...(anchor ? { anchor } : {}),
    }
    return { db, maintenance, digest, readStatement, prepared, preview }
  }

  async previewCompression(ctx: Ctx & { signal?: AbortSignal }, options: CompressionOptions) {
    return (await this.readCompression(ctx, options)).preview
  }

  async installPrefixCompaction(
    ctx: Ctx & { signal?: AbortSignal; compressionReceipt?: { covered?: number } },
    input: { preview: CompressionPreview; summary: string },
  ): Promise<PrefixCompactionResult> {
    const anchor = input.preview.anchor
    if (!anchor || anchor.backend !== 'sqlite' || !anchor.olderCount || !anchor.leafMessageId) {
      return { installed: false, reason: 'empty' }
    }
    return withSessionHistoryCompression(ctx, async signal => {
      ctx = { ...ctx, signal }
      const db = getDb()
      await ensureSQLiteDeliverySchema(db)
      const maintenance = currentHistoryMaintenance(db, ctx, 'sqlite')
      const readStatement = {
        sql: `SELECT *
              FROM conversations
              WHERE tenant_id = ? AND session_id = ?
              ORDER BY created_at ASC, id ASC`,
        args: [ctx.tenantId, ctx.sessionId],
      }
      const digest = (rows: Row[]) => createHash('sha256').update(JSON.stringify(rows,
        (_key, value) => typeof value === 'bigint' ? String(value) : value)).digest('hex')
      return withHistoryLock(ctx.tenantId, async () => {
        assertCompressionContext(ctx)
        await ensureUsageArchive(db)
        const tx = await db.transaction('write')
        try {
          assertCompressionContext(ctx)
          const currentRows = (await tx.execute(readStatement)).rows
          const currentMessages = currentRows.map(row => rowToMessage(row))
          const latestSummarySeq = currentRows.reduce((max, row, index) =>
            currentMessages[index]?.metadata?.isCompactSummary ? Math.max(max, Number(row.id)) : max, 0)
          if (latestSummarySeq > anchor.floorSeq) {
            await tx.rollback()
            return { installed: false, reason: 'already_compacted' }
          }
          const currentPinned = maintenance ? [...await maintenancePinnedIds(currentMessages, maintenance)] : []
          if (currentPinned.length !== anchor.retainedUuids.length
            || currentPinned.some((id, index) => id !== anchor.retainedUuids[index])) {
            await tx.rollback()
            return { installed: false, reason: 'maintenance_conflict' }
          }
          const pinnedSet = new Set(anchor.retainedUuids)
          const currentPrefixRows = currentRows.filter(row => Number(row.id) <= anchor.leafSeq && !pinnedSet.has(String(row.message_id)))
          const currentPinnedRows = currentRows.filter(row => pinnedSet.has(String(row.message_id)))
          const currentPrefixMessages = currentPrefixRows.map(row => rowToMessage(row))
          if (!currentPrefixRows.length || currentPrefixRows.length !== anchor.olderCount) {
            await tx.rollback()
            return { installed: false, reason: 'prefix_mutated' }
          }
          const currentCoverage = compressionCoverage(ctx, 'sqlite', currentPrefixMessages, anchor.retainedUuids)
          const currentPrefixDigest = prefixCompactionDigest([
            'sqlite', ctx.tenantId, ctx.sessionId, latestSummarySeq, anchor.leafSeq,
            anchor.retainedUuids, currentPrefixRows, currentPinnedRows,
          ])
          if (currentCoverage !== anchor.coverage || currentPrefixDigest !== anchor.prefixDigest) {
            await tx.rollback()
            return { installed: false, reason: 'prefix_mutated' }
          }
          if (maintenance) {
            try { await maintenance.check(tx) } catch {
              await tx.rollback()
              return { installed: false, reason: 'maintenance_conflict' }
            }
          } else {
            for (const statement of invalidateSQLiteDeliveryStatements(sqliteHistoryScope(ctx.tenantId, ctx.sessionId))) {
              await tx.execute(statement)
            }
          }
          const tailRows = currentRows.filter(row => Number(row.id) > anchor.leafSeq || pinnedSet.has(String(row.message_id)))
          const tailMessages = tailRows.map(row => rowToMessage(row))
          const preTokens = estimateModelHistoryTokens(currentMessages)
          const { summary: summaryContent, visualEvidence } = withVisualEvidence(input.summary, currentPrefixMessages)
          const retainedContext = collectRetainedContext(currentPrefixMessages, {
            contextWindow: (ctx as Partial<AgentContext>).modelCaps?.contextWindow,
            preTokens,
          })
          const summaryTokens = estimateTokens(summaryContent)
          const leafCreatedAtSec = Number(currentPrefixRows.at(-1)?.created_at ?? Date.now() / 1000)
          const firstTailCreatedAtSec = tailRows.length
            ? Math.min(...tailRows.map(row => Number(row.created_at ?? leafCreatedAtSec)))
            : undefined
          const summaryCreatedAtSec = firstTailCreatedAtSec !== undefined
            ? Math.min(leafCreatedAtSec, firstTailCreatedAtSec - 0.001)
            : leafCreatedAtSec
          const summaryMsg: Message = {
            role: 'system',
            content: summaryContent,
            tokens: summaryTokens,
            metadata: {
              isCompactSummary: true,
              ...(visualEvidence && { visualEvidence }),
              ...(retainedContext && { retainedContext }),
            },
            createdAt: Math.max(0, Math.round(summaryCreatedAtSec * 1000)),
          }
          const beforeRevision = digest(currentRows)
          await tx.execute({ sql: `INSERT INTO conversation_usage_archive
            (tenant_id, session_id, message_id, conversation_id, row_id, token_usage)
            SELECT tenant_id, session_id, message_id, conversation_id, id, token_usage FROM conversations
            WHERE tenant_id=? AND session_id=? AND message_id IS NOT NULL AND token_usage IS NOT NULL
            ON CONFLICT(tenant_id, session_id, message_id) DO UPDATE SET
              conversation_id=excluded.conversation_id, row_id=excluded.row_id, token_usage=excluded.token_usage`,
            args: [ctx.tenantId, ctx.sessionId] })
          const retiredIds = JSON.stringify(currentPrefixRows.map(row => Number(row.id)))
          await tx.execute({
            sql: `DELETE FROM conversations WHERE tenant_id=? AND session_id=? AND id IN (SELECT value FROM json_each(?))`,
            args: [ctx.tenantId, ctx.sessionId, retiredIds],
          })
          const hasAgentId = Object.hasOwn(currentRows[0] ?? {}, 'agent_id')
          await tx.execute({
            sql: `INSERT INTO conversations
                  (tenant_id, session_id, conversation_id, ${hasAgentId ? 'agent_id,' : ''} message_id, role, content, reasoning_content, tool_call_id, tool_call_name, tool_name, tool_args, tokens, token_usage, model_id, metadata, created_at)
                  VALUES (?, ?, ?, ${hasAgentId ? '?,' : ''} ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              ctx.tenantId,
              ctx.sessionId,
              null,
              ...(hasAgentId ? [null] : []),
              uuidv4(),
              summaryMsg.role,
              summaryContent,
              null,
              null,
              null,
              null,
              null,
              summaryTokens,
              null,
              null,
              serializeMessageMetadata(summaryMsg),
              summaryCreatedAtSec,
            ],
          })
          if (maintenance) {
            await maintenance.check(tx)
            await reserveHistoryMaintenance(tx, maintenance, {
              kind: 'summary',
              before: beforeRevision,
              after: digest((await tx.execute(readStatement)).rows),
              retiredRowIds: JSON.parse(retiredIds),
              retained: tailMessages.map(message => message.id),
            }, true)
          }
          assertCompressionContext(ctx)
          await tx.commit()
          if (ctx.compressionReceipt) ctx.compressionReceipt.covered = currentPrefixRows.length
          const postTokens = estimateModelHistoryTokens(expandRetainedContextMessages([summaryMsg, ...tailMessages]))
          return { installed: true, preTokens, postTokens, suffixCount: tailMessages.length }
        } catch (e) {
          await tx.rollback()
          throw e
        }
      })
    })
  }


  /**
   * Compress stored history by LLM-summarising older messages.
   *
   * 保留策略（对齐 Claude Code）：
   * - 数值参数 `keepRecent`（旧）：按条数保留最近 N 条原文
   * - `{ keepRecentTokens }`：按模型输入预算保留完整工具交换
   *
   * 重建包在事务里：clear + append 任一失败整体回滚，不留「历史已删摘要未写」的半重建状态。
   */
  async compress(
    ctx: Ctx & { signal?: AbortSignal; compressionReceipt?: { covered?: number } },
    summarizeFn: (messages: Message[], evidence?: CompressionPreview['evidence'], coverage?: string) => Promise<string>,
    keepRecent: number | CompressionOptions = 6,
  ): Promise<{ preTokens: number; postTokens: number }> {
    return withSessionHistoryCompression(ctx, async signal => {
    ctx = { ...ctx, signal }
    const { db, maintenance, digest, readStatement, prepared, preview } = await this.readCompression(ctx, keepRecent)
    const { tokensBefore, recentMessages } = prepared
    if (ctx.compressionReceipt) ctx.compressionReceipt.covered = prepared.olderMessages.length
    if (!prepared.olderMessages.length) return { preTokens: tokensBefore, postTokens: tokensBefore }
    const digestText = await awaitCompressionSummary(() => summarizeFn(preview.source, undefined, preview.coverage), ctx.signal)
    const { summary: summaryContent, visualEvidence } = withVisualEvidence(digestText, prepared.olderMessages)
    const retainedContext = collectRetainedContext(prepared.olderMessages, {
      contextWindow: (ctx as Partial<AgentContext>).modelCaps?.contextWindow,
      preTokens: tokensBefore,
    })
    const summaryTokens = estimateTokens(summaryContent)
    return withHistoryLock(ctx.tenantId, async () => {
    assertCompressionContext(ctx)
    // 事务化重建：clear + summary + recent，任一失败整体回滚。
    // ⚠️ 不经 this.clear()：它是独立连接的非事务删除，失败时已无法回滚。
    // Keep the summary before the retained rows while preserving their original timestamps.
    const summaryMsg: Message = { role: 'system', content: summaryContent, tokens: summaryTokens,
      metadata: {
        isCompactSummary: true,
        ...(visualEvidence && { visualEvidence }),
        ...(retainedContext && { retainedContext }),
      },
      createdAt: prepared.olderMessages.at(-1)?.createdAt ?? Date.now() }
    const rebuilt: Message[] = [summaryMsg, ...recentMessages]
    const tx = await db.transaction('write')
    try {
      assertCompressionContext(ctx)
      // Compare all mutable fields inside the same physical write transaction
      // as the rebuild; another connection cannot edit after this check.
      if (digest((await tx.execute(readStatement)).rows) !== prepared.revision)
        throw Object.assign(new Error('History changed during summary generation; original history was preserved'), { code: 'HISTORY_COMPRESSION_CONFLICT' })
      if (maintenance) await maintenance.check(tx)
      // Cross the non-cancellable commit point right before any write statement
      // (including delivery invalidation) so preemption during read checks rolls back cleanly.
      tryEnterCompressionCommit(ctx)
      if (!maintenance) for (const statement of invalidateSQLiteDeliveryStatements(sqliteHistoryScope(ctx.tenantId, ctx.sessionId))) await tx.execute(statement)
      await tx.execute({ sql: `INSERT INTO conversation_usage_archive
        (tenant_id, session_id, message_id, conversation_id, row_id, token_usage)
        SELECT tenant_id, session_id, message_id, conversation_id, id, token_usage FROM conversations
        WHERE tenant_id=? AND session_id=? AND message_id IS NOT NULL AND token_usage IS NOT NULL
        ON CONFLICT(tenant_id, session_id, message_id) DO UPDATE SET
          conversation_id=excluded.conversation_id, row_id=excluded.row_id, token_usage=excluded.token_usage`,
        args: [ctx.tenantId, ctx.sessionId] })
      const retiredIds = JSON.stringify(prepared.retiredRows.map(row => Number(row.id)))
      await tx.execute({ sql: `DELETE FROM conversations WHERE tenant_id=? AND session_id=?${maintenance ? ' AND id IN (SELECT value FROM json_each(?))' : ''}`,
        args: maintenance ? [ctx.tenantId, ctx.sessionId, retiredIds] : [ctx.tenantId, ctx.sessionId] })
      // A privileged compaction retains physical rows. Readable UUIDs never
      // authenticate a replacement copy of the original seed or peer record.
      for (const msg of maintenance ? [summaryMsg] : rebuilt) {
        await tx.execute({
          sql: `INSERT INTO conversations
                (tenant_id, session_id, conversation_id, ${prepared.agentIds ? 'agent_id,' : ''} message_id, role, content, reasoning_content, tool_call_id, tool_call_name, tool_name, tool_args, tokens, token_usage, model_id, metadata, created_at)
                VALUES (?, ?, ?, ${prepared.agentIds ? '?,' : ''} ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ctx.tenantId,
            ctx.sessionId,
            (msg as { conversationId?: string }).conversationId ?? null,
             ...(prepared.agentIds ? [prepared.agentIds.get(msg.id ?? '') ?? null] : []),
            msg.id ?? uuidv4(),
            msg.role,
            typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
            msg.reasoningContent ?? null,
            msg.toolCallId ?? msg.toolCall?.id ?? null,
            msg.toolCall?.name ?? null,
            msg.toolName ?? null,
            msg.toolCall ? JSON.stringify(msg.toolCall.args) : null,
            msg.tokens ?? 0,
            msg.usage ? JSON.stringify(msg.usage) : null,
            msg.modelId ?? null,
            serializeMessageMetadata(msg),
            (msg.createdAt ?? Date.now()) / 1000,
          ],
        })
      }
      if (maintenance) {
        await maintenance.check(tx)
        await reserveHistoryMaintenance(tx, maintenance, { kind: 'summary', before: prepared.revision,
          after: digest((await tx.execute(readStatement)).rows), retiredRowIds: JSON.parse(retiredIds),
          retained: recentMessages.map(message => message.id) }, true)
      }
      assertCompressionContext(ctx)
      await tx.commit()
    } catch (e) {
      await tx.rollback()
      throw e
    }

    const tokensAfter = estimateModelHistoryTokens(expandRetainedContextMessages(rebuilt))
    console.log(`[history] compress: ${tokensBefore} → ${tokensAfter} tokens (freed ${tokensBefore - tokensAfter})`)
    return { preTokens: tokensBefore, postTokens: tokensAfter }
    })
    })
  }

  /**
   * Micro-compact：把最近 keepRecent 条消息之前的 tool 结果替换为占位符。
   *
   * 长会话里历史工具结果（读文件/命令输出）是上下文大头，而这些结果对后续推理
   * 通常已无用。不调 LLM、不动对话结构，只改 content + tokens，全量压缩前先跑
   * 一次往往能省下大量空间（对齐 Claude Code 的 micro-compact 思路）。
   */
  async microCompactToolResults(
    ctx: Ctx,
    opts: { keepRecent?: number; keepRecentTools?: number; protectRecentTools?: number; maxChars?: number } = {},
  ): Promise<{ cleared: number; freedTokens: number }> {
    const keepRecent = Number.isFinite(opts.keepRecent) ? Math.max(0, Math.floor(opts.keepRecent!)) : 10
    const keepRecentTools = opts.keepRecentTools !== undefined && Number.isFinite(opts.keepRecentTools)
      ? Math.max(0, Math.floor(opts.keepRecentTools))
      : undefined
    const protectRecentTools = opts.protectRecentTools !== undefined && Number.isFinite(opts.protectRecentTools)
      ? Math.max(0, Math.floor(opts.protectRecentTools))
      : 0
    const maxChars = Number.isFinite(opts.maxChars) && (opts.maxChars ?? 0) > 0 ? Math.floor(opts.maxChars!) : undefined
    const placeholder = CLEARED_TOOL_RESULT
    const db = getDb()
    await ensureSQLiteDeliverySchema(db)

    const maintenance = currentHistoryMaintenance(db, ctx, 'sqlite')

    // 取该会话全部消息（按写入顺序），排除最近 keepRecent 条消息范围内的
    const all = await db.execute({
      sql: `SELECT id, role, content, tokens, metadata, message_id, tool_call_id, tool_name FROM conversations
            WHERE tenant_id = ? AND session_id = ?
            ORDER BY created_at ASC, id ASC`,
      args: [ctx.tenantId, ctx.sessionId],
    })
    const rows = all.rows
    const sourceDigest = maintenance ? createHash('sha256').update(JSON.stringify(rows)).digest('hex') : undefined
    // When the session is shorter than the retention window there is no
    // "old" row to compact.  Infinity used to make `id >= cutoffId` false
    // for every row, so even a short conversation lost all of its tool
    // evidence during the first micro-compact pass.
    const cutoffId = keepRecent === 0 ? Number.POSITIVE_INFINITY : rows.length > keepRecent
      ? Number(rows[rows.length - keepRecent]['id'])
      : Number.NEGATIVE_INFINITY
    const criticalCutoffId = keepRecent === 0 ? Number.POSITIVE_INFINITY : rows.length > keepRecent + 4
      ? Number(rows[rows.length - (keepRecent + 4)]['id'])
      : Number.NEGATIVE_INFINITY
    const criticalTools = new Set(['edit_file', 'write_file', 'delete_file', 'execute_cmd'])
    const toolPositions: number[] = []
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]['role'] === 'tool') toolPositions.push(i)
    }
    const toolRankFromEnd = new Map<number, number>()
    for (let pos = 0; pos < toolPositions.length; pos++) {
      toolRankFromEnd.set(toolPositions[pos], toolPositions.length - 1 - pos)
    }

    const tx = await db.transaction('write')
    let cleared = 0
    let freedTokens = 0
    try {
      if (maintenance) {
        await maintenance.check(tx)
        const current = await tx.execute({ sql: `SELECT id,role,content,tokens,metadata,message_id,tool_call_id,tool_name FROM conversations WHERE tenant_id=? AND session_id=? ORDER BY created_at ASC,id ASC`, args: [ctx.tenantId, ctx.sessionId] })
        if (createHash('sha256').update(JSON.stringify(current.rows)).digest('hex') !== sourceDigest)
          throw new Error('History changed before private micro maintenance')
      }
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        const row = rows[rowIndex]
        const id = Number(row['id'])
        if (row['role'] !== 'tool') continue
        const content = row['content'] as string | null
        if (!content || content === placeholder) continue
        const rankFromEnd = toolRankFromEnd.get(rowIndex) ?? Number.POSITIVE_INFINITY
        const withinCap = maxChars === undefined || toolResultTextLength(content) <= maxChars
        const protectedFromCap = protectRecentTools > 0 && rankFromEnd < protectRecentTools
        const inWindow = keepRecentTools !== undefined ? rankFromEnd < keepRecentTools : id >= cutoffId
        if (inWindow && (withinCap || protectedFromCap)) continue
        const toolName = typeof row['tool_name'] === 'string' ? row['tool_name'] : undefined
        const inCriticalWindow = keepRecentTools !== undefined
          ? (keepRecentTools > 0 && rankFromEnd < keepRecentTools + 4)
          : (keepRecent > 0 && id >= criticalCutoffId)
        if (inCriticalWindow && withinCap && toolName && criticalTools.has(toolName)) continue
        const oldTokens = Number(row['tokens'] ?? 0) || estimateTokens(content)
        let metadata: Record<string, unknown>
        try {
          const parsed = row['metadata'] ? JSON.parse(String(row['metadata'])) : {}
          metadata = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
        } catch {
          metadata = {}
        }
        // Cleared rows were skipped above. If the message was explicitly edited
        // since a prior pass, its current output supersedes the old archive.
        metadata[MICRO_COMPACT_ARCHIVE_KEY] = { content, tokens: oldTokens }
        metadata.outputPreview = content
        const originalMessage = rowToMessage(row)
        metadata[CLEARED_TOOL_EVIDENCE_KEY] = clearedToolEvidence(originalMessage)
        const placeholderTokens = estimateModelMessageTokens({ ...originalMessage, content: placeholder, metadata })
        if (cleared === 0 && !maintenance) {
          for (const statement of invalidateSQLiteDeliveryStatements(sqliteHistoryScope(ctx.tenantId, ctx.sessionId)))
            await tx.execute(statement)
        }
        await tx.execute({
          sql: `UPDATE conversations SET content = ?, tokens = ?, metadata = ? WHERE id = ?`,
          args: [placeholder, placeholderTokens, JSON.stringify(metadata), id],
        })
        cleared++
        freedTokens += Math.max(0, oldTokens - placeholderTokens)
      }
      if (maintenance && cleared) {
        await maintenance.check(tx)
        await reserveHistoryMaintenance(tx, maintenance, { kind: 'micro', cleared,
          sourceRows: rows.map(row => [row.id, row.role]), freedTokens }, true)
      }
      await tx.commit()
    } catch (e) {
      await tx.rollback()
      throw e
    }
    if (cleared > 0) {
      console.log(`[history] micro-compact: cleared ${cleared} tool results, freed ~${freedTokens} tokens`)
    }
    return { cleared, freedTokens }
  }

  async summarize(ctx: AgentContext): Promise<void> {
    const allMessages = await this.getHistory(ctx)

    if (allMessages.length <= 4) return // Nothing to summarize

    const toSummarize = allMessages.slice(0, -4)

    // Build a simple extractive summary without requiring an LLM instance.
    // Callers that want a proper LLM-based summary should override this method.
    const summaryContent = `[Previous conversation summary: ${toSummarize.length} messages exchanged covering: ${toSummarize.map((m) => (adaptiveImages() ? compactEvidenceText(m) : m.content).slice(0, 50)).join('; ')}]`

    await this.compress(ctx, async () => summaryContent, 4)
  }
}
