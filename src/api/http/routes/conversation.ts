import { schedulerFor } from '../../../core/agent-loop/compaction-scheduler.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { createConversationHistory, routeConversationHistory } from '../../../storage/conversation/factory.js'
import { forkLineageStore } from '../../../storage/session/fork-lineage.js'
import { SessionStore } from '../../../storage/session/index.js'
import { effectiveContextWindow } from '../../../core/context-budget.js'
import { success, fail, paginateArray, successWithPagination } from '../response.js'
import { workspaceManager } from '../../../workspace/index.js'
import { abortActiveChat, stopOwnedSession } from './chat.js'
import fs from 'node:fs'
import { getSubagentStore } from '../../../core/subagent/store.js'
import { getSubagentRunner } from '../../../core/subagent/runner.js'
import { projectPendingSubagents } from '../../../core/subagent/projection.js'
import { subagentRoutes } from './subagent.js'
import { rootRunStore, type CompactionState } from '../../../storage/root-runs/index.js'
import { withHistoryLock, withSessionHistoryLock, invalidateSessionHistory, withSessionHistoryMutation, bindHistoryGeneration, withSessionHistoryCompression, isCompressionPreemptedError } from '../../../storage/conversation/serialization.js'
import type { Message } from '../../../core/agent-context/types.js'
import { commandJobs } from '../../../core/command-jobs/index.js'
import { mediaJobs } from '../../../core/media-jobs/index.js'
import { mcpSessionPool } from '../../../tools/mcp/session-pool.js'
import { boundDisplayPageBytes, compactRecommendationTailPage, displayRunSelectors, dropOldestDisplayTurn, executionRecoveryRuns, publicDisplayPage, DISPLAY_PAGE_BYTE_BUDGET, INITIAL_WINDOW_BYTES, INITIAL_WINDOW_TURNS } from '../initial-display.js'
import { activeStreams } from '../../../core/stream-pipeline/stream-bus.js'
import { publicSessionHistoryMessages } from '../history-projection.js'
import { createAdapterFromResolved, resolveModelConfig, type ResolvedModelConfig } from '../../../core/llm-adapter/resolve-model.js'
import type { CreateAdapterOptions } from '../../../core/llm-adapter/factory.js'
import { compressionSplitIndex } from '../../../storage/conversation/compression.js'
import { InvalidProcessPage } from '../../../storage/conversation/process-window.js'
import { DisplayHistoryAnchorNotFoundError } from '../../../storage/conversation/display-history.js'
import { finalResults } from '../../../storage/results/index.js'
import { ImageThumbnailError } from '../../../storage/results/image-thumbnail.js'
import { ChangeStore, type RevertBatchResult } from '../../../storage/changes/index.js'
import { RollbackJournal } from '../../../storage/changes/rollback-journal.js'
import { registerConversationForkRoute } from './conversation-fork.js'
import { searchConversationSessions, validateConversationSearchInput, type ConversationSearchEvent } from './conversation-search.js'
import { searchConversationSessionsHybrid, HYBRID_INDEX_UNAVAILABLE } from '../../../storage/conversation/hybrid-search.js'
import { isSearchIndexAvailable } from '../../../storage/conversation/search-index-sync.js'
import { getDb } from '../../../storage/sqlite/db.js'

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'

/** Recover legacy sessions without a live adapter; credentials still come from the tenant's model store. */
async function resolveSessionCompactionModel(tenantId: string, sessionId: string, messages: Message[]): Promise<ResolvedModelConfig> {
  const latestRun = (await rootRunStore.list(tenantId, sessionId)).at(-1)
  const stored = latestRun ? await rootRunStore.get(tenantId, latestRun.runId) : null
  const legacyModel = [...messages].reverse().find(message => typeof message.modelId === 'string' && message.modelId)?.modelId
  const model = stored?.modelId || legacyModel
  const overrides: CreateAdapterOptions = {}
  if (typeof stored?.request.modelProvider === 'string' && stored.request.modelProvider) overrides.provider = stored.request.modelProvider
  if (typeof stored?.request.modelBaseUrl === 'string' && stored.request.modelBaseUrl) overrides.baseUrl = stored.request.modelBaseUrl
  return resolveModelConfig({ tenantId, model, ...(Object.keys(overrides).length ? { overrides } : {}) })
}

export async function autoCompactSession(tenantId: string, sessionId: string, logger: any, parent?: ResolvedModelConfig, options: {
  onCommit?: () => void
  runId?: string
  onCompaction?: (state: CompactionState) => void | Promise<void>
  signal?: AbortSignal
} = {}) {
  const history = bindHistoryGeneration(createConversationHistory(), tenantId, sessionId)
  const messages = await history.getHistory({ tenantId, sessionId })
  if (messages.length <= 1) return

  // 专职模型路由：如果配置了 LLM_SUMMARIZE_MODEL，优先使用它
  const { buildCompactSummarizeFn } = await import('../../../core/agent-loop/compact-prompt.js')

  // Post-turn maintenance keeps recent complete exchanges through the storage's common commit path.
  return withSessionHistoryCompression({ tenantId, sessionId, signal: options.signal }, async signal => {
  options = { ...options, signal }
  const eligible = await withSessionHistoryLock(tenantId, sessionId, async () => {
    // A new turn may already be running when maintenance gets its lock.
    // Leave that turn's context alone; its loop owns compaction.
    if ((await rootRunStore.list(tenantId, sessionId)).some(run => run.status === 'running' || run.status === 'waiting')) return false
    const currentMessages = await history.getFullHistory({ tenantId, sessionId })
    return compressionSplitIndex(currentMessages, 6) !== 0 ? currentMessages : null
  })
  if (!eligible) return
  const { CompactionMetrics } = await import('../../../core/agent-loop/compaction-metrics.js')
  const metrics = new CompactionMetrics(logger, options.runId)
  const commit = metrics.commit('post_turn')
  const stats = await (async () => {
    const startedAt = Date.now()
    const notify = async (state: CompactionState) => {
      try { await options.onCompaction?.(state) }
      catch (error) { logger.warn?.({ error }, 'Could not publish auto-compaction state') }
    }
    try {
      options.signal?.throwIfAborted()
      await notify({ phase: 'running', startedAt })
      const mainModel = parent ?? await resolveSessionCompactionModel(tenantId, sessionId, eligible)
      const summarizeModel = process.env.LLM_SUMMARIZE_MODEL?.trim()
      const resolved = summarizeModel ? await resolveModelConfig({ tenantId, model: summarizeModel, parent: mainModel }) : mainModel
      const llm = createAdapterFromResolved(resolved)
      logger.info({ model: llm.model }, 'Starting background auto-compaction')
      const compressionContext = { tenantId, sessionId, signal: options.signal, compressionReceipt: commit.receipt }
      const result = await history.compress(compressionContext, buildCompactSummarizeFn(llm, {
        onRequestAttempt: metrics.attempts('post_turn'),
        archiveAvailable: history.retainsArchive === true, contextWindow: effectiveContextWindow(resolved.capabilities.contextWindow, undefined, { modelWindowConfigured: resolved.contextWindowConfigured }), signal: options.signal,
      }), 6)
      commit.end(result)
      if (commit.receipt.covered) options.onCommit?.()
      await notify({ phase: 'succeeded', startedAt, finishedAt: Date.now(), beforeTokens: result.preTokens, afterTokens: result.postTokens })
      return result
    } catch (error) {
      const preempted = isCompressionPreemptedError(error)
      const conflict = (error as { code?: string } | null)?.code === 'HISTORY_COMPRESSION_CONFLICT'
      commit.end(undefined, undefined, conflict, preempted)
      await notify({
        phase: 'failed',
        startedAt,
        finishedAt: Date.now(),
        error: preempted ? '已由新消息中断，原历史未改动' : error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  })()

  if (!stats) return
  logger.info({ originalTokens: stats.preTokens, compressedTokens: stats.postTokens }, 'Auto-compaction finished')
  return stats
  }, { preemptible: true })
}

export async function conversationRoutes(fastify: FastifyInstance) {
  const history = routeConversationHistory(fastify.server)
  fastify.get<{ Querystring: { sessionId?: string; runId?: string; assetId?: string } }>('/conversation/result-asset', async (request, reply) => {
    const { sessionId, runId, assetId } = request.query
    if (!sessionId || !runId || !assetId) return reply.code(200).send(fail(40001, 'sessionId, runId and assetId are required'))
    try { return reply.code(200).send(success(await finalResults.readAsset(getTenantId(request), sessionId, runId, assetId, history))) }
    catch { return reply.code(200).send(fail(40400, 'Final result asset is unavailable or no longer belongs to this conversation')) }
  })
  fastify.get<{ Querystring: { sessionId?: string; runId?: string; assetId?: string } }>('/conversation/result-asset/thumbnail', async (request, reply) => {
    const { sessionId, runId, assetId } = request.query
    if (!sessionId || !runId || !assetId) return reply.code(400).send(fail(40001, 'sessionId, runId and assetId are required'))
    try {
      const thumb = await finalResults.readAssetThumbnail(getTenantId(request), sessionId, runId, assetId, history)
      return reply
        .code(200)
        .header('Content-Type', thumb.mimeType)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Image-Width', String(thumb.width))
        .header('X-Image-Height', String(thumb.height))
        .header('X-Thumb-Width', String(thumb.thumbWidth))
        .header('X-Thumb-Height', String(thumb.thumbHeight))
        .send(thumb.bytes)
    } catch (error) {
      if (error instanceof ImageThumbnailError) {
        const status = error.reason === 'decoder_unavailable' ? 503 : 422
        return reply.code(status).send(fail(status * 100, error.message))
      }
      return reply.code(404).send(fail(40400, 'Final result asset is unavailable or no longer belongs to this conversation'))
    }
  })
  await subagentRoutes(fastify)

  async function removeChildRuns(tenantId: string, sessionId: string, parentMessageIds?: Set<string>, parentTurnIds?: Set<string>): Promise<void> {
    // Compaction can hide a dispatch from the current message projection. A
    // complete removed turn still owns its children through the durable ID.
    const runs = (await getSubagentStore().listRunsForParent(tenantId, sessionId)).filter(run =>
      !parentMessageIds || parentMessageIds.has(run.parentMessageId) || parentTurnIds?.has(run.parentConversationId))
    if (parentMessageIds) await getSubagentStore().deleteRuns(tenantId, runs.map(run => run.runId))
    else await getSubagentStore().deleteRunsForParent(tenantId, sessionId)
    // Resuming a child reuses its transcript. Only remove an unreferenced
    // transcript; a surviving invocation must keep its reusable context.
    const retainedChildSessions = new Set(await getSubagentStore().listChildSessionIds(tenantId))
    for (const childSessionId of new Set(runs.map(run => run.childSessionId))) {
      if (retainedChildSessions.has(childSessionId)) continue
      invalidateSessionHistory(tenantId, childSessionId)
      await history.clear({ tenantId, sessionId: childSessionId })
    }
  }

  type TurnMessage = Message & { conversationId?: string }
  const messageIds = (messages: Message[]) => new Set(messages.flatMap(message => message.id ? [message.id] : []))

  async function interruptSession(tenantId: string, sessionId: string, reason: string): Promise<string[]> {
    invalidateSessionHistory(tenantId, sessionId)
    abortActiveChat(tenantId, sessionId, reason)
    const active = (await rootRunStore.list(tenantId, sessionId)).filter(run => run.status === 'running' || run.status === 'waiting')
    return active.map(run => run.turnId)
  }

  /** The lease prevents new roots; child completion must run outside the history lock. */
  async function mutateHistory<T>(tenantId: string, sessionId: string, reason: string,
    select: () => Promise<TurnMessage[] | null>, apply: (messages: TurnMessage[], interruptedTurns: string[]) => Promise<T>): Promise<T | null> {
    return withSessionHistoryMutation(tenantId, sessionId, async () => {
      const initial = await withHistoryLock(tenantId, async () => {
        if (await select() === null) return null
        return interruptSession(tenantId, sessionId, reason)
      })
      if (initial === null) return null
      schedulerFor(fastify.server).invalidate(tenantId, sessionId)
      await stopOwnedSession(tenantId, sessionId, reason)
      await getSubagentRunner().cancelRunsForParent(tenantId, sessionId)
      await commandJobs.cancelScope({ tenantId, sessionId }, reason)
      await mediaJobs.cancelSession(tenantId, sessionId)
      return withHistoryLock(tenantId, async () => {
        // Re-read after child settlement: no stale message/turn snapshot may drive deletion.
        const messages = await select()
        if (messages === null) return null
        const interrupted = await interruptSession(tenantId, sessionId, reason)
        return apply(messages, [...new Set([...initial, ...interrupted])])
      })
    })
  }

  async function selectMessages(tenantId: string, sessionId: string, messageId: string, truncate = false): Promise<TurnMessage[] | null> {
    const messages = await history.getFullHistory({ tenantId, sessionId }) as TurnMessage[]
    const from = messages.findIndex(message => message.id === messageId)
    return from < 0 ? null : truncate ? messages.slice(from) : [messages[from]]
  }

  // GET /conversation/sessions  — 列出该租户下所有有对话记录的 session
  fastify.get<{ Querystring: { current?: number; pageSize?: number } }>('/conversation/sessions', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { current, pageSize } = request.query
    const [sessions, lineage] = await Promise.all([
      history.listSessions(tenantId),
      forkLineageStore.listForTenant(tenantId),
    ])
    const existingIds = new Set(sessions.map(item => item.sessionId))
    const enriched = sessions.map(item => {
      const origin = lineage.origins.get(item.sessionId)
      const children = lineage.childrenBySource.get(item.sessionId)
      const forkCount = children ? children.filter(child => existingIds.has(child.sessionId)).length : 0
      return {
        ...item,
        ...(origin ? { forkOrigin: { ...origin, sourceExists: existingIds.has(origin.sourceSessionId) } } : {}),
        ...(forkCount > 0 ? { forkCount } : {}),
      }
    })
    return reply.code(200).send(paginateArray(enriched, current, pageSize))
  })

  // GET /conversation/history?sessionId=xxx  — 查询 session 的所有历史消息
  fastify.get<{ Querystring: { sessionId: string; current?: number; pageSize?: number } }>('/conversation/history', async (request, reply) => {
    const { sessionId, current, pageSize } = request.query
    const tenantId = getTenantId(request)
    if (!sessionId) {
      return reply.code(200).send(fail(40001, '参数验证失败：sessionId 不能为空'))
    }
    await projectPendingSubagents(history, tenantId)
    const messages = await history.getFullHistory({ tenantId, sessionId })
    const subagentRuns = await getSubagentStore().listRunsForParent(tenantId, sessionId)
    const jobs = await commandJobs.list({ tenantId, sessionId })
    for (const message of messages) {
      const run = subagentRuns.find(item => item.parentToolCallId === message.toolCallId)
      if (run) message.metadata = { ...message.metadata, subagent: run, success: run.status === 'succeeded', error: run.error?.message }
      const job = jobs.find(item => item.toolCallId && item.toolCallId === message.toolCallId && item.ownerSessionId === sessionId)
      if (job) message.metadata = { ...message.metadata, commandJob: job }
    }
    const sessionUsage = await history.getSessionUsage({ tenantId, sessionId })
    
    const response = paginateArray(await publicSessionHistoryMessages(tenantId, messages, sessionId), current, pageSize)
    response.metadata = { sessionUsage, subagentRuns, runs: await rootRunStore.list(tenantId, sessionId), commandJobs: jobs }
    
    return reply.code(200).send(response)
  })

  // Read one durable history row by identity. Actions such as retry/truncate
  // must not fall back to materializing a whole long transcript just to resolve
  // the clicked message; the full history route remains the compatibility path.
  fastify.get<{ Querystring: { sessionId?: string; messageId?: string } }>('/conversation/message', async (request, reply) => {
    const { sessionId, messageId } = request.query
    if (typeof sessionId !== 'string' || !sessionId || typeof messageId !== 'string' || !messageId)
      return reply.code(400).send(fail(40001, 'sessionId and messageId are required'))
    const tenantId = getTenantId(request)
    const message = await history.getMessageById(messageId, tenantId, sessionId)
    if (!message || message.id !== messageId) return reply.code(404).send(fail(40400, 'Message not found'))
    const [visible] = await publicSessionHistoryMessages(tenantId, [message], sessionId)
    if (!visible) return reply.code(404).send(fail(40400, 'Message not found'))
    return reply.send(success(visible))
  })

  fastify.get<{ Querystring: { sessionId?: string; messageId?: string } }>('/conversation/message-body', async (request, reply) => {
    const { sessionId, messageId } = request.query
    if (typeof sessionId !== 'string' || !sessionId || typeof messageId !== 'string' || !messageId)
      return reply.code(400).send(fail(40001, 'sessionId and messageId are required'))
    const tenantId = getTenantId(request)
    const message = await history.getMessageById(messageId, tenantId, sessionId)
    const [visible] = message && ['user', 'assistant', 'tool'].includes(message.role) && message.id === messageId
      ? await publicSessionHistoryMessages(tenantId, [message], sessionId) : []
    if (!visible) return reply.code(404).send(fail(40400, 'Message not found'))
    return reply.send(success(visible))
  })

  // Display history is independent of the compact model projection, including during a live run.
  fastify.get<{ Querystring: { sessionId?: string; anchorMessageId?: string; limit?: string; groupRootFollowups?: string; groupSteers?: string; initialDisplay?: string; displayMode?: string; processPage?: string; tailOnly?: string; recommendationTail?: string; includeTurns?: string; indexRevision?: string; indexMutationRevision?: string } }>('/conversation/display', async (request, reply) => {
    const { sessionId, anchorMessageId } = request.query
    const limit = request.query.limit === undefined ? 2 : Number(request.query.limit)
    if (!sessionId || !Number.isSafeInteger(limit) || limit < 1 || limit > 20 || anchorMessageId === '')
      return reply.code(400).send(fail(40001, 'sessionId 不能为空，limit 必须是 1 到 20 的整数'))
    const windowed = request.query.displayMode === 'window' && request.query.initialDisplay === '1'
    const tailOnly = request.query.tailOnly === '1'
    const recommendationTail = request.query.recommendationTail === '1'
    if (recommendationTail && !tailOnly)
      return reply.code(400).send(fail(40001, '推荐尾部摘要仅支持配合后台预读使用'))
    if (tailOnly && (!windowed || anchorMessageId || limit > INITIAL_WINDOW_TURNS || request.query.processPage !== undefined))
      return reply.code(400).send(fail(40001, '后台预读仅支持最近的首屏窗口'))
    const processPage = request.query.processPage === undefined ? undefined : Number(request.query.processPage)
    if (processPage !== undefined && (!windowed || !anchorMessageId || limit !== 1 || !Number.isSafeInteger(processPage) || processPage < 0 || request.query.processPage === ''))
      return reply.code(400).send(fail(40001, '过程分页需要指定单轮和有效页码'))
    const flagValues = request.query.initialDisplay === '1' ? ['true', 'false', '1'] : ['true', 'false']
    if (request.query.groupRootFollowups !== undefined && !flagValues.includes(request.query.groupRootFollowups))
      return reply.code(400).send(fail(40001, 'groupRootFollowups 必须是 true 或 false'))
    if (request.query.groupSteers !== undefined && !flagValues.includes(request.query.groupSteers))
      return reply.code(400).send(fail(40001, 'groupSteers 必须是 true 或 false'))
    if (!history.getDisplayHistory) return reply.code(501).send(fail(50101, '当前历史后端不支持完整对话展示'))
    const tenantId = getTenantId(request)
    try {
      await projectPendingSubagents(history, tenantId)
      const key = `${tenantId}:${sessionId}`
      const bus = activeStreams.get(key)
      const lightweight = request.query.initialDisplay === '1' &&
        (!bus || (bus.finished && bus.matchesCompletedRun(await rootRunStore.latest(tenantId, sessionId)))) &&
        !(await rootRunStore.hasUnfinished(tenantId, sessionId)) && activeStreams.get(key) === bus
      // Optional background work must not fall back to a live, unbounded tool transcript.
      if (tailOnly && !lightweight) return reply.code(409).send(fail(40901, '会话仍在更新，跳过后台预读'))
      const display = await history.getDisplayHistory({ tenantId, sessionId }, { anchorMessageId, limit, deferBodies: lightweight, deferReasoning: lightweight && processPage === undefined,
        ...(lightweight && windowed ? { processPage: processPage ?? 'summary' as const } : {}),
        ...(request.query.groupRootFollowups === 'true' || request.query.groupRootFollowups === '1' ? { groupRootFollowups: true,
          ...(request.query.groupSteers === 'true' || request.query.groupSteers === '1' ? { groupSteers: true } : {}) } : {}) })
      // Tail readers never navigate. Bound the index before building the
      // message-owner map and selecting runs, not only at serialization time.
      const visible = tailOnly ? { ...display, turns: display.turns.slice(-limit) } : display
      const publicPage = await publicDisplayPage(tenantId, sessionId, visible, lightweight)
      const page = lightweight ? boundDisplayPageBytes(publicPage, tailOnly ? INITIAL_WINDOW_BYTES : DISPLAY_PAGE_BYTE_BUDGET, anchorMessageId) : publicPage
      const rootRuns = await rootRunStore.listForDisplay(tenantId, sessionId, displayRunSelectors(page))
      if (tailOnly) {
        if (activeStreams.get(key) !== bus) return reply.code(409).send(fail(40901, '会话已更新，跳过后台预读'))
        // Strip heavy run-ledger fields and drop older loaded turns when turns +
        // rootRuns + JSON envelope push the window over INITIAL_WINDOW_BYTES.
        let tailPage = page
        let tailRuns = executionRecoveryRuns(rootRuns)
        let tail = success({ ...tailPage, tailOnly: true, rootRuns: tailRuns })
        while (Buffer.byteLength(JSON.stringify(tail)) > INITIAL_WINDOW_BYTES && tailPage.loadedTurnIds.length > 1) {
          tailPage = dropOldestDisplayTurn(tailPage)
          tailRuns = executionRecoveryRuns(await rootRunStore.listForDisplay(tenantId, sessionId, displayRunSelectors(tailPage)))
          tail = success({ ...tailPage, tailOnly: true, rootRuns: tailRuns })
        }
        // Opt-in recommendation readers only consume bounded head+tail text of
        // the latest completed reply, so compact oversized single turns instead
        // of forcing the foreground to regenerate suggestions on open.
        if (recommendationTail && Buffer.byteLength(JSON.stringify(tail)) > INITIAL_WINDOW_BYTES) {
          tailPage = compactRecommendationTailPage(tailPage, tailRuns)
          tailRuns = executionRecoveryRuns(await rootRunStore.listForDisplay(tenantId, sessionId, displayRunSelectors(tailPage)))
          tail = success({ ...tailPage, tailOnly: true, rootRuns: tailRuns })
          while (Buffer.byteLength(JSON.stringify(tail)) > INITIAL_WINDOW_BYTES && tailPage.loadedTurnIds.length > 1) {
            tailPage = dropOldestDisplayTurn(tailPage)
            tailRuns = executionRecoveryRuns(await rootRunStore.listForDisplay(tenantId, sessionId, displayRunSelectors(tailPage)))
            tail = success({ ...tailPage, tailOnly: true, rootRuns: tailRuns })
          }
        }
        if (Buffer.byteLength(JSON.stringify(tail)) > INITIAL_WINDOW_BYTES)
          return reply.code(413).send(fail(41301, '最近的回答过大，跳过后台预读'))
        if (activeStreams.get(key) !== bus) return reply.code(409).send(fail(40901, '会话已更新，跳过后台预读'))
        return reply.send(tail)
      }
      const includeTurns = request.query.includeTurns !== '0' || request.query.indexRevision !== display.revision
        || request.query.indexMutationRevision !== display.mutationRevision
      // The navigation index is identical for every page while the revision is
      // stable. Do not serialize thousands of turn previews on every scroll
      // request; the renderer will reuse its validated index and only ingest
      // the selected body page. A stale revision automatically gets a fresh
      // index, so appends/deletes cannot strand the scroll catalog.
      return reply.send(success({ ...page, ...(includeTurns ? { turns: page.turns } : { turns: undefined, turnsOmitted: true }), rootRuns }))
    } catch (error) {
      if (error instanceof InvalidProcessPage) return reply.code(400).send(fail(40001, '此过程页不存在，请刷新会话'))
      if (error instanceof DisplayHistoryAnchorNotFoundError) return reply.code(404).send(fail(40400, error.message))
      throw error
    }
  })

  // GET /conversation/archive?sessionId=xxx — 显式读取压缩前的 JSONL 归档。
  //
  // /conversation/history 保持为模型/快速恢复使用的紧凑投影；归档必须由
  // 用户主动请求，避免把所有旧工具输出重新灌进上下文窗口。SQLite 后端
  // 只能返回其当前事务重建后的可用消息，JSONL 会在这里展开 summary 之前
  // 仍保留在 append-only 文件中的消息。
  fastify.get<{ Querystring: { sessionId: string; current?: number; pageSize?: number } }>('/conversation/archive', async (request, reply) => {
    const { sessionId, current, pageSize } = request.query
    const tenantId = getTenantId(request)
    if (!sessionId) {
      return reply.code(200).send(fail(40001, '参数验证失败：sessionId 不能为空'))
    }
    const getArchive = history.getArchive
    if (typeof getArchive !== 'function') {
      return reply.code(501).send(fail(50101, '当前历史后端不支持归档读取'))
    }
    let page: { offset: number; limit: number } | undefined
    let normalizedCurrent = 1
    if (current != null && pageSize != null) {
      const validation = paginateArray([], current, pageSize)
      if (validation.code !== 200) return reply.code(200).send(validation)
      normalizedCurrent = validation.pagination!.current
      page = { offset: (normalizedCurrent - 1) * validation.pagination!.pageSize, limit: validation.pagination!.pageSize }
    }
    // Keep archive replay as rich as the compact history endpoint: tool rows
    // need their persisted child-run/job metadata for the UI cards to render.
    await projectPendingSubagents(history, tenantId)
    const archive = await getArchive.call(history, { tenantId, sessionId }, page)
    const subagentRuns = await getSubagentStore().listRunsForParent(tenantId, sessionId)
    const jobs = await commandJobs.list({ tenantId, sessionId })
    for (const message of archive.messages) {
      const run = subagentRuns.find(item => item.parentToolCallId === message.toolCallId)
      if (run) message.metadata = { ...message.metadata, subagent: run, success: run.status === 'succeeded', error: run.error?.message }
      const job = jobs.find(item => item.toolCallId && item.toolCallId === message.toolCallId && item.ownerSessionId === sessionId)
      if (job) message.metadata = { ...message.metadata, commandJob: job }
    }
    const total = archive.totalMessageCount ?? archive.messages.length
    const publicMessages = await publicSessionHistoryMessages(tenantId, archive.messages)
    const response = page && archive.totalMessageCount !== undefined
      ? successWithPagination(publicMessages, { current: normalizedCurrent, pageSize: page.limit, total, totalPages: Math.ceil(total / page.limit) })
      : paginateArray(publicMessages, current, pageSize)
    response.metadata = {
      compressed: archive.compressed,
      currentMessageCount: archive.currentMessageCount,
      archiveMessageCount: total,
      ...(archive.archiveRevision ? { archiveRevision: archive.archiveRevision } : {}),
      backend: archive.backend,
      ...(archive.summary ? {
        summary: {
          content: archive.summary.content,
          ...(archive.summary.leafSeq !== undefined ? { leafSeq: archive.summary.leafSeq } : {}),
          ...(archive.summary.preTokens !== undefined ? { preTokens: archive.summary.preTokens } : {}),
          ...(archive.summary.postTokens !== undefined ? { postTokens: archive.summary.postTokens } : {}),
        },
      } : {}),
    }
    return reply.code(200).send(response)
  })

  // POST /conversation/search/stream — 只读扫描对话正文，SSE 推送 start/progress/hit/done/error。
  // 不写入、不触发压缩，仅按租户隔离读取可见历史（默认归档优先）。
  fastify.post('/conversation/search/stream', async (request, reply) => {
    const validation = validateConversationSearchInput(request.body)
    if (!validation.ok) return reply.code(400).send(fail(40001, validation.message))
    const tenantId = getTenantId(request)
    const controller = new AbortController()
    const response = reply.raw
    // 断连立即取消扫描：必须监听 response.close（而非 request.raw.close，
    // Node.js 16+ 在 POST body 读完后会立刻触发 IncomingMessage 的 close 事件，
    // 会导致真实 HTTP 流式扫描在刚发完 start 帧时就被误中断）。
    const onClose = () => { if (!response.writableEnded) controller.abort() }
    response.once('close', onClose)
    reply.hijack()
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })
    const send = (event: ConversationSearchEvent | { type: 'error'; data: { code: number; message: string } }) => {
      if (response.writableEnded || response.destroyed) return
      try { response.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`) } catch { controller.abort() }
    }
    try {
      // 索引可用时优先走混合检索（新鲜索引桶 FTS5 + 未索引桶实时扫描）；
      // 索引探测或查询出错时静默回退纯扫描，对外 SSE 协议不变。
      let handled = false
      let hybridStarted = false
      let hybridAdvanced = false
      const hybridSend = (event: ConversationSearchEvent) => {
        if (event.type === 'start') hybridStarted = true
        else hybridAdvanced = true
        return send(event)
      }
      try {
        const db = getDb()
        const result = await searchConversationSessionsHybrid(db, history, tenantId, validation.value, hybridSend, controller.signal)
        handled = result !== HYBRID_INDEX_UNAVAILABLE
      } catch (error) {
        // Only a failed preflight (start already emitted, no progress/hits yet)
        // can fall back silently; a mid-stream failure is surfaced below.
        if (hybridAdvanced) throw error
      }
      if (!handled) {
        // Hybrid already sent the start frame; suppress the scan's duplicate.
        const scanSend = hybridStarted
          ? (event: ConversationSearchEvent) => (event.type === 'start' ? undefined : send(event))
          : send
        await searchConversationSessions(history, tenantId, validation.value, scanSend, controller.signal)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        send({ type: 'error', data: { code: 50000, message: error instanceof Error ? error.message : String(error) } })
      }
    } finally {
      response.removeListener('close', onClose)
      if (!response.destroyed) response.end()
    }
  })

  // DELETE /conversation/history?sessionId=xxx  — 清空 session 历史
  fastify.delete<{ Querystring: { sessionId: string } }>('/conversation/history', async (request, reply) => {
    const { sessionId } = request.query
    const tenantId = getTenantId(request)
    if (!sessionId) {
      return reply.code(200).send(fail(40001, '参数验证失败：sessionId 不能为空'))
    }
    await mutateHistory(tenantId, sessionId, 'History cleared by user',
      () => history.getFullHistory({ tenantId, sessionId }), async () => {
        await removeChildRuns(tenantId, sessionId)
        await history.clear({ tenantId, sessionId })
        await rootRunStore.deleteTurns(tenantId, sessionId)
      })
    // 注意：Agent 绑定不随历史清空而解除，绑定与会话生命周期一致（仅硬删除 session 时清除）
    return reply.code(200).send(success({ success: true }))
  })

  // DELETE /sessions/:sessionId  — 删除整个 session (硬删除)
  fastify.delete<{ Params: { sessionId: string }, Querystring: { keepWorkspace?: string } }>('/sessions/:sessionId', async (request, reply) => {
    const { sessionId } = request.params
    const { keepWorkspace } = request.query
    const tenantId = getTenantId(request)
    
    if (!sessionId) {
      return reply.code(200).send(fail(40001, '参数验证失败：sessionId 不能为空'))
    }

    await mutateHistory(tenantId, sessionId, 'Session deleted by user',
      () => history.getFullHistory({ tenantId, sessionId }), async () => {
        await mcpSessionPool.disconnectSession(tenantId, sessionId)
        await removeChildRuns(tenantId, sessionId)
        await history.clear({ tenantId, sessionId })
        await rootRunStore.deleteTurns(tenantId, sessionId)
        await new SessionStore().clearBinding(sessionId, tenantId)
        await forkLineageStore.deleteForSession(tenantId, sessionId)

        // Keep the lease through workspace removal so a new root cannot use it mid-delete.
        if (keepWorkspace !== 'true') {
          try {
            const dir = workspaceManager.getPath({ tenantId, sessionId })
            if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
          } catch (e: any) {
            request.log.error(`Failed to cleanup workspace for session ${sessionId}: ${e.message}`)
          }
        }
      })

    return reply.code(200).send(success({ success: true, sessionId }))
  })

  // GET /conversations/:conversationId  — 按 conversationId 查询单轮对话消息
  fastify.get<{ Params: { conversationId: string }, Querystring: { current?: number; pageSize?: number } }>('/conversations/:conversationId', async (request, reply) => {
    const { conversationId } = request.params
    const { current, pageSize } = request.query
    const tenantId = getTenantId(request)

    if (!conversationId) {
      return reply.code(200).send(fail(40001, '参数验证失败：conversationId 不能为空'))
    }

    const messages = await history.getByConversationId(conversationId, tenantId)

    if (messages.length === 0) {
      return reply.code(200).send(fail(40400, `Conversation "${conversationId}" not found`))
    }

    return reply.code(200).send(paginateArray(await publicSessionHistoryMessages(tenantId, messages), current, pageSize))
  })

  // DELETE /conversation/turns/:conversationId — 删除一整轮（该 conversation_id 的所有行）
  fastify.delete<{ Params: { conversationId: string }, Querystring: { sessionId?: string; expectedUserMessageId?: string } }>('/conversation/turns/:conversationId', async (request, reply) => {
    const { conversationId } = request.params
    const { sessionId } = request.query
    const tenantId = getTenantId(request)
    if (!conversationId || !sessionId) return reply.code(400).send(fail(40001, 'conversationId and sessionId are required'))
    const { expectedUserMessageId } = request.query
    if (expectedUserMessageId !== undefined && (typeof expectedUserMessageId !== 'string' || !expectedUserMessageId.trim()))
      return reply.code(400).send(fail(40001, 'expectedUserMessageId 不能为空'))
    let conflict: string | undefined
    const removed = await mutateHistory(tenantId, sessionId, 'Turn deleted by user', async () => {
      // Both checks run under the mutation lease, before stopping anything and again after settlement.
      const runs = await rootRunStore.list(tenantId, sessionId)
      if (runs.some(run => run.turnId !== conversationId && (run.status === 'running' || run.status === 'waiting'))) {
        conflict = '其他轮次正在运行，请稍后重试'
        return null
      }
      if (expectedUserMessageId !== undefined) {
        const targets = runs.filter(run => run.turnId === conversationId || run.userMessageId === expectedUserMessageId)
        const target = targets[0]
        if (targets.length > 1 || (target && (target.turnId !== conversationId || target.userMessageId !== expectedUserMessageId))) {
          conflict = '轮次与用户消息不匹配，请刷新后重试'
          return null
        }
        // The model projection can omit archived roots. Resolve against the same complete display as the client.
        if (!history.getDisplayHistory) { conflict = '当前历史后端无法校验轮次'; return null }
        const options = { anchorMessageId: expectedUserMessageId, limit: 1, groupRootFollowups: true, groupSteers: true }
        try {
          const display = await history.getDisplayHistory({ tenantId, sessionId }, options)
          const turns = display.turns.filter(turn => turn.conversationId === conversationId)
          const messages = display.messages as TurnMessage[]
          const anchor = messages[0]
          const meta = anchor?.metadata
          if (turns.length !== 1 || turns[0].userMessageId !== expectedUserMessageId
            || anchor?.role !== 'user' || anchor.id !== expectedUserMessageId || anchor.conversationId !== conversationId
            || meta?.steer === true || (meta?.rootUserMessageId !== undefined && meta.rootUserMessageId !== expectedUserMessageId)
            || (meta?.turnId !== undefined && meta.turnId !== conversationId)
            || (target && meta?.rootRunId !== undefined && meta.rootRunId !== target.runId)
            || messages.some(message => message.conversationId && message.conversationId !== conversationId)) {
            conflict = '轮次锚点不唯一或已改变，请刷新后重试'
            return null
          }
          return messages.filter(message => message.conversationId === conversationId)
        } catch (error) {
          if (error instanceof DisplayHistoryAnchorNotFoundError) return null
          throw error
        }
      }
      const messages = (await history.getFullHistory({ tenantId, sessionId }) as TurnMessage[]).filter(message => message.conversationId === conversationId)
      return messages.length ? messages : null
    }, async messages => {
      await removeChildRuns(tenantId, sessionId, messageIds(messages), new Set([conversationId]))
      await rootRunStore.deleteTurns(tenantId, sessionId, [conversationId])
      // Include compacted archive rows and billing, while keeping another
      // session safe even if it reused this legacy conversation ID.
      return history.deleteByConversationId(conversationId, tenantId, sessionId)
    })
    if (conflict) return reply.code(409).send(fail(40901, conflict))
    if (removed === null) return reply.code(404).send(fail(40400, 'Turn not found in this session'))
    return reply.code(200).send(success({ success: true, removed }))
  })

  // DELETE /conversation/messages/:messageId — 删除单条消息
  // 配套约定：前端按「轮」操作（用户消息 + 其后的助手回复一起删），
  // 引擎只提供单行删除；删除 assistant/tool 行时前端应连同配对行一起删。
  fastify.delete<{ Params: { messageId: string }, Querystring: { sessionId?: string } }>('/conversation/messages/:messageId', async (request, reply) => {
    const { messageId } = request.params
    const { sessionId } = request.query
    const tenantId = getTenantId(request)
    if (!messageId || !sessionId) return reply.code(400).send(fail(40001, 'messageId and sessionId are required'))
    const removed = await mutateHistory(tenantId, sessionId, 'Message deleted by user',
      () => selectMessages(tenantId, sessionId, messageId), async messages => {
        await removeChildRuns(tenantId, sessionId, messageIds(messages))
        if (messages[0].conversationId) await rootRunStore.deleteTurns(tenantId, sessionId, [messages[0].conversationId])
        await history.deleteMessage(messageId, tenantId)
        return true
      })
    if (removed === null) return reply.code(404).send(fail(40400, 'Message not found in this session'))
    return reply.code(200).send(success({ success: true }))
  })

  // File rollback and history removal share one admission lease. A saved exact
  // scope also survives a lost HTTP response or a crash during history cleanup.
  fastify.post<{ Body: { sessionId: string; messageId: string; requestKey: string; reviewedCommandChangeIds?: string[] } }>('/conversation/rollback', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['sessionId', 'messageId', 'requestKey'], properties: {
      sessionId: { type: 'string', minLength: 1 }, messageId: { type: 'string', minLength: 1 },
      requestKey: { type: 'string', minLength: 1, maxLength: 200 },
      reviewedCommandChangeIds: { type: 'array', items: { type: 'string', minLength: 1 } },
    } } },
  }, async (request, reply) => {
    const { sessionId, messageId, requestKey, reviewedCommandChangeIds } = request.body
    const tenantId = getTenantId(request), journal = new RollbackJournal(), changes = new ChangeStore()
    const result = await withSessionHistoryMutation(tenantId, sessionId, async () => {
      let saved = await journal.get(tenantId, sessionId, messageId, requestKey)
      const complete = (report: RevertBatchResult) => ({ ...report, historyTruncated: true, removedFrom: messageId })
      // In particular, never cancel a new branch just to repeat an old receipt.
      if (saved?.state === 'succeeded') return complete(saved.report!)
      const initialRuns = await rootRunStore.list(tenantId, sessionId)
      if (saved && saved.roots.some(root => initialRuns.some(run => run.runId === root.runId && run.attemptId !== root.attemptId)))
        throw Object.assign(new Error('该轮已开始新的继续执行；请重新预览并确认新的回退请求'), { statusCode: 409 })
      const anchor = initialRuns.find(run => run.userMessageId === messageId)
      if (!saved && !anchor) throw Object.assign(new Error('只能从当前会话的原始用户轮次回退，不能按时间猜测范围'), { statusCode: 400 })
      if (saved && initialRuns.some(run => !saved!.turnIds.includes(run.turnId) && ['running', 'waiting'].includes(run.status))) {
        throw Object.assign(new Error('新分支仍在运行；原回退记录保留，不能中断新分支重放旧请求'), { statusCode: 409 })
      }
      const reason = 'Conversation rolled back by user'
      await withHistoryLock(tenantId, () => interruptSession(tenantId, sessionId, reason))
      await stopOwnedSession(tenantId, sessionId, reason)
      await getSubagentRunner().cancelRunsForParent(tenantId, sessionId)
      await commandJobs.cancelScope({ tenantId, sessionId }, reason)
      await mediaJobs.cancelSession(tenantId, sessionId)
      return withHistoryLock(tenantId, async () => {
        await interruptSession(tenantId, sessionId, reason)
        if (!saved) {
          const runs = await rootRunStore.list(tenantId, sessionId)
          const current = runs.find(run => run.runId === anchor!.runId)
          if (!current) throw Object.assign(new Error('目标轮次已变化，未开始回退'), { statusCode: 409 })
          const preview = await changes.previewRevert(tenantId, { sessionId, fromTurnId: current.turnId, scope: 'all' })
          const selectedRuns = runs.filter(run => run.seq >= current.seq)
          saved = { state: 'pending', turnIds: selectedRuns.map(run => run.turnId),
            roots: selectedRuns.map(run => ({ runId: run.runId, turnId: run.turnId, attemptId: run.attemptId })),
            changeIds: preview.changes.map(change => change.id) }
          await journal.save(tenantId, sessionId, messageId, requestKey, saved)
        }
        if (saved.state === 'pending') {
          const report = saved.changeIds.length
            ? await changes.revertBatch(tenantId, { sessionId, ids: saved.changeIds, scope: 'all', reviewedCommandChangeIds }, { completeScope: true })
            : { results: [], total: 0, reverted: 0, conflicts: 0, unavailable: 0, failed: 0 }
          const finished = report.results.every(item => item.status === 'reverted' || item.status === 'already_reverted')
          saved = { ...saved, report, state: finished ? 'files_reverted' : 'pending' }
          await journal.save(tenantId, sessionId, messageId, requestKey, saved)
          if (!finished) return { ...report, historyTruncated: false }
        }
        // Exact turn tombstones include compacted archive rows and cannot erase
        // a branch appended after an interrupted previous cleanup attempt.
        await removeChildRuns(tenantId, sessionId, new Set(), new Set(saved.turnIds))
        for (const turnId of saved.turnIds) await history.deleteByConversationId(turnId, tenantId, sessionId)
        await rootRunStore.deleteTurns(tenantId, sessionId, saved.turnIds)
        saved = { ...saved, state: 'succeeded' }
        await journal.save(tenantId, sessionId, messageId, requestKey, saved)
        return complete(saved.report!)
      })
    })
    return reply.send(success(result))
  })

  // POST /conversation/truncate — 截断历史：删除指定消息及其之后的所有消息
  // （回退到此处 / 重新发送 / 重新生成的底座）。前端传该消息的 message_id，
  // 引擎先解析出 dbId，再按自增 id > dbId 删除。
  fastify.post<{ Body: { sessionId: string; messageId: string } }>('/conversation/truncate', async (request, reply) => {
    const { sessionId, messageId } = request.body ?? {}
    const tenantId = getTenantId(request)
    if (!sessionId || !messageId) {
      return reply.code(200).send(fail(40001, '参数验证失败：sessionId 与 messageId 不能为空'))
    }
    const removed = await mutateHistory(tenantId, sessionId, 'History truncated by user',
      () => selectMessages(tenantId, sessionId, messageId, true), async (messages, interruptedTurns) => {
        const target = await history.getMessageById(messageId, tenantId, sessionId)
        if (!target) return null
        const turnIds = new Set([...interruptedTurns, ...messages.flatMap(message => message.conversationId ? [message.conversationId] : [])])
        // A root may have claimed its identity before its first message was appended.
        const runs = await rootRunStore.list(tenantId, sessionId)
        const targetRun = runs.find(run => run.turnId === messages[0].conversationId)
        if (targetRun) for (const run of runs) if (run.seq >= targetRun.seq) turnIds.add(run.turnId)
        const completeTurns = new Set(turnIds)
        // Truncating a supplement does not remove earlier dispatches in its
        // root turn; only exact removed message anchors select those children.
        if (targetRun?.userMessageId !== messageId && messages[0].conversationId) completeTurns.delete(messages[0].conversationId)
        await removeChildRuns(tenantId, sessionId, messageIds(messages), completeTurns)
        await history.deleteMessagesAfterId(target.dbId, sessionId, tenantId)
        await history.deleteMessage(messageId, tenantId)
        await rootRunStore.deleteTurns(tenantId, sessionId, [...turnIds])
        return true
      })
    if (removed === null) return reply.code(404).send(fail(40400, 'Message not found in this session'))
    return reply.code(200).send(success({ success: true, removedFrom: messageId }))
  })

  await registerConversationForkRoute(fastify, history, getTenantId)

}
