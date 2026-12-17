import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { Client } from '@libsql/client'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ConversationHistory, Message } from '../../../core/agent-context/types.js'
import type { FinalResult, FinalResultItem } from '../../../core/final-result.js'
import { clearSecurityMode, getExplicitSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { displayTurnOrigin } from '../../../storage/conversation/display-history.js'
import { withHistoryLock } from '../../../storage/conversation/serialization.js'
import { sessionMediaAssets } from '../../../storage/media-assets/index.js'
import { peekMemoryDb, resolveMemoryDbPath } from '../../../storage/memory/db.js'
import { getSessionMemorySettings, setSessionMemoryEnabled } from '../../../storage/memory/settings.js'
import { finalResults } from '../../../storage/results/index.js'
import { rootRunStore, type StoredRun } from '../../../storage/root-runs/index.js'
import { forkLineageStore } from '../../../storage/session/fork-lineage.js'
import { SessionStore } from '../../../storage/session/index.js'
import { ensureSessionToolkitsSchema, getSessionToolkits, persistSessionToolkits } from '../../../storage/session/toolkits.js'
import { getDb } from '../../../storage/sqlite/db.js'
import { workspaceManager } from '../../../workspace/index.js'
import { fail, success } from '../response.js'
import { copyForkAttachments, rebindForkAttachmentLinks, rollbackForkAttachments } from './conversation-fork-attachments.js'

type HistoryMessage = Message & { conversationId?: string; dbId?: number }

export interface ConversationForkRequest {
  sourceSessionId: string
  targetSessionId?: string
  sourceTitle?: string
  anchorMessageId?: string
  anchorTurnId?: string
  anchorRunId?: string
  includeMetadata?: {
    workspace?: boolean
    toolkits?: boolean
    securityMode?: boolean
    memorySettings?: boolean
  }
  requestKey?: string
}

export interface ConversationForkResult {
  sessionId: string
  sourceSessionId: string
  anchor: {
    turnId: string | null
    runId: string | null
    assistantMessageId: string
    mappedTurnId: string | null
    mappedRunId: string | null
    mappedAssistantMessageId: string
  }
  copiedMessages: number
  copiedRuns: number
  inheritedSeqWatermark?: number
  inheritedTurnCount?: number
  compacted: boolean
  forkedAt: number
  workspaceRoot?: string
  modelId?: string
}

class ForkHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: number,
    message: string,
    readonly data: Record<string, unknown> | null = null,
  ) {
    super(message)
    this.name = 'ForkHttpError'
  }
}

const receiptSchemas = new WeakMap<Client, Promise<void>>()

function ensureForkReceiptsSchema(db: Client): Promise<void> {
  let pending = receiptSchemas.get(db)
  if (!pending) {
    pending = db.execute(`CREATE TABLE IF NOT EXISTS conversation_fork_receipts (
      tenant_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, request_key)
    )`).then(() => {}).catch(error => { receiptSchemas.delete(db); throw error })
    receiptSchemas.set(db, pending)
  }
  return pending
}

function isSafeSessionSegment(value: string): boolean {
  if (typeof value !== 'string' || !value || value.length > 200) return false
  if (value === '.' || value === '..') return false
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(value)) return false
  if (/[. ]$/.test(value)) return false
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)) return false
  return true
}

function isCompactSummaryMessage(message: Message): boolean {
  return message.role === 'system' && message.metadata?.isCompactSummary === true
}

function isIncompleteAssistantMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false
  const record = metadata as Record<string, unknown>
  return record.isError === true
    || record.error === true
    || record.partial === true
    || record.interrupted === true
    || record.cancelled === true
    || record.streaming === true
}

function hasUnclosedToolCalls(messages: HistoryMessage[]): boolean {
  const open = new Set<string>()
  for (const msg of messages) {
    if (isCompactSummaryMessage(msg)) continue
    if (msg.role === 'assistant' && msg.toolCall?.id) {
      open.add(msg.toolCall.id)
    } else if (msg.role === 'tool' && msg.toolCallId) {
      open.delete(msg.toolCallId)
    }
  }
  return open.size > 0
}

/**
 * Extract a turn-atomic immutable prefix up to the anchor:
 * - Preserves compaction summaries and system rows
 * - Strips orphan assistant/tool rows that appear before any user message at the
 *   start of the transcript or immediately after a compaction summary boundary
 * - Counts complete user turns included in the inherited prefix
 */
function extractCompleteTurnPrefix(
  messages: HistoryMessage[],
  anchorId?: string,
): { messages: HistoryMessage[]; turnCount: number } {
  const result: HistoryMessage[] = []
  let seenUserSinceBoundary = false
  let turnCount = 0
  for (const msg of messages) {
    if (isCompactSummaryMessage(msg)) {
      result.push(msg)
      seenUserSinceBoundary = false
      continue
    }
    if (msg.role === 'system') {
      result.push(msg)
      continue
    }
    if (msg.role === 'user') {
      seenUserSinceBoundary = true
      turnCount += 1
      result.push(msg)
      continue
    }
    if (seenUserSinceBoundary || (anchorId && msg.id === anchorId)) {
      result.push(msg)
    }
  }
  return { messages: result, turnCount }
}

function buildRequestFingerprint(body: ConversationForkRequest): string {
  const canonical = {
    sourceSessionId: body.sourceSessionId,
    targetSessionId: body.targetSessionId ?? null,
    anchorMessageId: body.anchorMessageId ?? null,
    anchorTurnId: body.anchorTurnId ?? null,
    anchorRunId: body.anchorRunId ?? null,
    includeMetadata: {
      workspace: body.includeMetadata?.workspace !== false,
      toolkits: body.includeMetadata?.toolkits !== false,
      securityMode: body.includeMetadata?.securityMode !== false,
      memorySettings: body.includeMetadata?.memorySettings !== false,
    },
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

async function readForkReceipt(
  db: Client,
  tenantId: string,
  requestKey: string,
): Promise<{ fingerprint: string; response: ConversationForkResult } | null> {
  await ensureForkReceiptsSchema(db)
  const row = (await db.execute({
    sql: 'SELECT fingerprint, response FROM conversation_fork_receipts WHERE tenant_id = ? AND request_key = ? LIMIT 1',
    args: [tenantId, requestKey],
  })).rows[0]
  if (!row) return null
  return {
    fingerprint: String(row.fingerprint),
    response: JSON.parse(String(row.response)) as ConversationForkResult,
  }
}

async function saveForkReceipt(
  db: Client,
  tenantId: string,
  requestKey: string,
  fingerprint: string,
  response: ConversationForkResult,
): Promise<void> {
  await ensureForkReceiptsSchema(db)
  await db.execute({
    sql: `INSERT OR IGNORE INTO conversation_fork_receipts (tenant_id, request_key, fingerprint, response, created_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [tenantId, requestKey, fingerprint, JSON.stringify(response), Date.now()],
  })
}

async function remapFinalResultItem(
  item: FinalResultItem,
  opts: {
    tenantId: string
    sourceSessionId: string
    targetSessionId: string
    runIdMap: Map<string, string>
    messageIdMap: Map<string, string>
    resultAssetIdMap: Map<string, string>
    mediaAssetIdMap: Map<string, string>
  },
): Promise<FinalResultItem> {
  const mappedAssetId = opts.resultAssetIdMap.get(item.assetId) ?? randomUUID()
  opts.resultAssetIdMap.set(item.assetId, mappedAssetId)

  let mappedMediaAssetId = item.mediaAssetId
  if (item.mediaAssetId) {
    const cached = opts.mediaAssetIdMap.get(item.mediaAssetId)
    if (cached) {
      mappedMediaAssetId = cached
    } else {
      const cloned = await sessionMediaAssets.cloneRecordForSession(
        opts.tenantId,
        opts.sourceSessionId,
        item.mediaAssetId,
        opts.targetSessionId,
        {
          ...(item.sourceImage?.runId && opts.runIdMap.has(item.sourceImage.runId)
            ? { sourceResultRunId: opts.runIdMap.get(item.sourceImage.runId) }
            : {}),
          sourceResultAssetId: mappedAssetId,
        },
      )
      if (cloned) {
        opts.mediaAssetIdMap.set(item.mediaAssetId, cloned.assetId)
        mappedMediaAssetId = cloned.assetId
      }
    }
  }

  const next: FinalResultItem = {
    ...structuredClone(item),
    id: mappedAssetId,
    assetId: mappedAssetId,
    ...(mappedMediaAssetId ? { mediaAssetId: mappedMediaAssetId } : {}),
  }
  if (next.sourceImage) {
    next.sourceImage = {
      runId: opts.runIdMap.get(next.sourceImage.runId) ?? next.sourceImage.runId,
      assetId: opts.resultAssetIdMap.get(next.sourceImage.assetId) ?? next.sourceImage.assetId,
    }
  }
  if (next.sourceAttachment) {
    next.sourceAttachment = {
      ...next.sourceAttachment,
      messageId: opts.messageIdMap.get(next.sourceAttachment.messageId) ?? next.sourceAttachment.messageId,
    }
  }
  return next
}

async function remapFinalResult(
  source: FinalResult,
  opts: {
    tenantId: string
    sourceSessionId: string
    targetSessionId: string
    runIdMap: Map<string, string>
    turnIdMap: Map<string, string>
    messageIdMap: Map<string, string>
    resultAssetIdMap: Map<string, string>
    mediaAssetIdMap: Map<string, string>
  },
): Promise<FinalResult> {
  const remappedInputs: FinalResultItem[] | undefined = source.imageInputs
    ? await Promise.all(source.imageInputs.map(input => remapFinalResultItem(input, opts)))
    : undefined

  const remappedItems: FinalResultItem[] = []
  for (const item of source.items) {
    const mapped = await remapFinalResultItem(item, opts)
    if (mapped.imageFrame) {
      mapped.imageFrame = {
        ...mapped.imageFrame,
        inputAssetIds: mapped.imageFrame.inputAssetIds.map(id => opts.resultAssetIdMap.get(id) ?? id),
      }
    }
    remappedItems.push(mapped)
  }

  return {
    ...structuredClone(source),
    sessionId: opts.targetSessionId,
    runId: opts.runIdMap.get(source.runId) ?? source.runId,
    turnId: opts.turnIdMap.get(source.turnId) ?? source.turnId,
    assistantMessageId: opts.messageIdMap.get(source.assistantMessageId) ?? source.assistantMessageId,
    items: remappedItems,
    ...(remappedInputs ? { imageInputs: remappedInputs } : {}),
  }
}

export async function registerConversationForkRoute(
  fastify: FastifyInstance,
  history: ConversationHistory,
  getTenantId: (req: FastifyRequest) => string,
) {
  fastify.post<{ Body: ConversationForkRequest }>('/conversation/fork', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['sourceSessionId'],
        properties: {
          sourceSessionId: { type: 'string', minLength: 1, maxLength: 200 },
          targetSessionId: { type: 'string', minLength: 1, maxLength: 200 },
          sourceTitle: { type: 'string', maxLength: 200 },
          anchorMessageId: { type: 'string', minLength: 1, maxLength: 200 },
          anchorTurnId: { type: 'string', minLength: 1, maxLength: 200 },
          anchorRunId: { type: 'string', minLength: 1, maxLength: 200 },
          requestKey: { type: 'string', minLength: 1, maxLength: 200 },
          includeMetadata: {
            type: 'object',
            additionalProperties: false,
            properties: {
              workspace: { type: 'boolean' },
              toolkits: { type: 'boolean' },
              securityMode: { type: 'boolean' },
              memorySettings: { type: 'boolean' },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body
    const tenantId = getTenantId(request)
    const { sourceSessionId, anchorMessageId, anchorTurnId, anchorRunId, requestKey } = body
    const includeWorkspace = body.includeMetadata?.workspace !== false
    const includeToolkits = body.includeMetadata?.toolkits !== false
    const includeSecurityMode = body.includeMetadata?.securityMode !== false
    const includeMemorySettings = body.includeMetadata?.memorySettings !== false

    if (!anchorMessageId && !anchorTurnId && !anchorRunId) {
      return reply.code(400).send(fail(40001, '至少需要提供 anchorMessageId、anchorTurnId 或 anchorRunId 之一'))
    }
    if (!isSafeSessionSegment(sourceSessionId)) {
      return reply.code(400).send(fail(40001, 'sourceSessionId 格式无效'))
    }
    if (body.targetSessionId !== undefined && !isSafeSessionSegment(body.targetSessionId)) {
      return reply.code(400).send(fail(40001, 'targetSessionId 格式无效'))
    }

    const targetSessionId = body.targetSessionId ?? randomUUID()
    if (targetSessionId === sourceSessionId) {
      return reply.code(400).send(fail(40001, 'targetSessionId 不能与 sourceSessionId 相同'))
    }

    const fingerprint = requestKey ? buildRequestFingerprint(body) : undefined

    try {
      const outcome = await withHistoryLock(tenantId, async (): Promise<{ result: ConversationForkResult; replayed: boolean }> => {
        const db = getDb()
        if (requestKey && fingerprint) {
          const existing = await readForkReceipt(db, tenantId, requestKey)
          if (existing) {
            if (existing.fingerprint !== fingerprint) {
              throw new ForkHttpError(409, 40900, 'requestKey 已被不同参数的分支请求占用', { code: 'REQUEST_KEY_CONFLICT' })
            }
            return { result: existing.response, replayed: true }
          }
        }

        const targetHasHistory = history.hasSessionHistory
          ? await history.hasSessionHistory({ tenantId, sessionId: targetSessionId })
          : (await history.getFullHistory({ tenantId, sessionId: targetSessionId })).length > 0
        const targetHasRuns = await rootRunStore.hasSessionRuns(tenantId, targetSessionId)
        if (targetHasHistory || targetHasRuns) {
          throw new ForkHttpError(409, 40900, '目标会话已存在，无法覆盖写入', { code: 'TARGET_SESSION_EXISTS' })
        }

        const fullHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId }) as HistoryMessage[]
        const storedRuns = await rootRunStore.listStored(tenantId, sourceSessionId)
        if (fullHistory.length === 0 && storedRuns.length === 0) {
          throw new ForkHttpError(404, 40400, '源会话不存在或没有可分支的历史记录', { code: 'SOURCE_SESSION_NOT_FOUND' })
        }

        const sourceCompacted = fullHistory.some(isCompactSummaryMessage)
        const runsById = new Map(storedRuns.map(run => [run.runId, run]))
        const runsByTurnId = new Map(storedRuns.map(run => [run.turnId, run]))
        const runsByAssistantId = new Map(storedRuns.map(run => [run.assistantMessageId, run]))

        let sourceHistory: HistoryMessage[] = fullHistory
        let archiveHistoryCache: HistoryMessage[] | null = null
        const loadArchiveHistory = async (): Promise<HistoryMessage[]> => {
          if (archiveHistoryCache !== null) return archiveHistoryCache
          if (typeof history.getArchive !== 'function') {
            archiveHistoryCache = []
            return archiveHistoryCache
          }
          const archive = await history.getArchive({ tenantId, sessionId: sourceSessionId })
          archiveHistoryCache = (archive.messages as HistoryMessage[]).filter(m => !isCompactSummaryMessage(m))
          return archiveHistoryCache
        }

        const findByMessageId = (messages: HistoryMessage[], messageId: string, runForAssistant?: StoredRun): number => {
          const direct = messages.findIndex(m => m.id === messageId)
          if (direct >= 0) return direct
          for (let i = messages.length - 1; i >= 0; i--) {
            const msg = messages[i]
            if (msg.role === 'assistant' && !msg.toolCall && msg.metadata?.assistantSegmentId === messageId) {
              return i
            }
          }
          if (runForAssistant) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i]
              if (msg.role === 'assistant' && msg.conversationId === runForAssistant.turnId && !msg.toolCall) {
                return i
              }
            }
          }
          return -1
        }

        const findByRunOrTurn = (messages: HistoryMessage[], run?: StoredRun, turnId?: string | null): number => {
          if (run) {
            const byAssistant = messages.findIndex(m => m.role === 'assistant' && m.id === run.assistantMessageId)
            if (byAssistant >= 0) return byAssistant
          }
          if (turnId) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i]
              if (msg.role === 'assistant' && msg.conversationId === turnId && !msg.toolCall) {
                return i
              }
            }
          }
          return -1
        }

        // 1. Validate explicit anchorRunId / anchorTurnId references
        let resolvedRun: StoredRun | undefined
        if (anchorRunId) {
          resolvedRun = runsById.get(anchorRunId)
          if (!resolvedRun) {
            throw new ForkHttpError(404, 40400, '未找到指定的 anchorRunId', { code: 'ANCHOR_NOT_FOUND' })
          }
        }
        if (anchorTurnId) {
          const turnRun = runsByTurnId.get(anchorTurnId)
          if (resolvedRun && resolvedRun.turnId !== anchorTurnId) {
            throw new ForkHttpError(400, 40001, 'anchorRunId 与 anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (!resolvedRun && turnRun) {
            resolvedRun = turnRun
          }
        }

        // 2. Locate anchorMessageId (if provided), falling back to archived pre-compaction history when needed
        let anchorMsgIndex = -1
        if (anchorMessageId) {
          const runForAssistant = runsByAssistantId.get(anchorMessageId)
          if (runForAssistant) {
            if (resolvedRun && resolvedRun.runId !== runForAssistant.runId) {
              throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorRunId/anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
            }
            if (anchorTurnId && runForAssistant.turnId !== anchorTurnId) {
              throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
            }
            if (runForAssistant.status !== 'succeeded') {
              throw new ForkHttpError(409, 40902, '目标回复尚未完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
            }
          }

          anchorMsgIndex = findByMessageId(fullHistory, anchorMessageId, runForAssistant)
          if (anchorMsgIndex < 0) {
            const archiveHistory = await loadArchiveHistory()
            const archiveIndex = findByMessageId(archiveHistory, anchorMessageId, runForAssistant)
            if (archiveIndex >= 0) {
              sourceHistory = archiveHistory
              anchorMsgIndex = archiveIndex
            }
          }
          if (anchorMsgIndex < 0) {
            if (sourceCompacted && runForAssistant) {
              throw new ForkHttpError(409, 40901, '该回复已被上下文压缩折叠，无法从此节点分支', { code: 'ANCHOR_BEFORE_COMPACTION' })
            }
            throw new ForkHttpError(404, 40400, '未找到指定的 anchorMessageId', { code: 'ANCHOR_NOT_FOUND' })
          }
          if (runForAssistant && !resolvedRun) {
            resolvedRun = runForAssistant
          }

          const anchorMsg = sourceHistory[anchorMsgIndex]
          if (anchorMsg.role !== 'assistant') {
            throw new ForkHttpError(400, 40001, '只能从助手回复节点创建分支', { code: 'ANCHOR_NOT_ASSISTANT' })
          }

          const msgTurnId = anchorMsg.conversationId ?? (typeof anchorMsg.metadata?.turnId === 'string' ? anchorMsg.metadata.turnId : undefined)
          const msgRunId = typeof anchorMsg.metadata?.rootRunId === 'string' ? anchorMsg.metadata.rootRunId : undefined
          if (anchorTurnId && msgTurnId && msgTurnId !== anchorTurnId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (anchorRunId && msgRunId && msgRunId !== anchorRunId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorRunId 不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (resolvedRun && msgTurnId && resolvedRun.turnId !== msgTurnId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与目标轮次不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (resolvedRun && !msgTurnId && resolvedRun.assistantMessageId !== anchorMessageId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与目标轮次不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (!resolvedRun) {
            resolvedRun = (msgRunId ? runsById.get(msgRunId) : undefined)
              ?? (msgTurnId ? runsByTurnId.get(msgTurnId) : undefined)
              ?? runsByAssistantId.get(anchorMessageId)
          }
        }

        // 3. Resolve turnId and cutoff index when anchorMessageId was omitted
        const resolvedTurnId = resolvedRun?.turnId
          ?? anchorTurnId
          ?? (anchorMsgIndex >= 0 ? sourceHistory[anchorMsgIndex].conversationId : undefined)
          ?? null

        if (anchorMsgIndex < 0) {
          if (resolvedRun && resolvedRun.status !== 'succeeded') {
            throw new ForkHttpError(409, 40902, '目标回复尚未完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
          }
          anchorMsgIndex = findByRunOrTurn(fullHistory, resolvedRun, resolvedTurnId)
          if (anchorMsgIndex < 0) {
            const archiveHistory = await loadArchiveHistory()
            const archiveIndex = findByRunOrTurn(archiveHistory, resolvedRun, resolvedTurnId)
            if (archiveIndex >= 0) {
              sourceHistory = archiveHistory
              anchorMsgIndex = archiveIndex
            }
          }
          if (anchorMsgIndex < 0) {
            if (sourceCompacted && (resolvedRun || anchorTurnId)) {
              throw new ForkHttpError(409, 40901, '该回复已被上下文压缩折叠，无法从此节点分支', { code: 'ANCHOR_BEFORE_COMPACTION' })
            }
            if (resolvedRun) {
              throw new ForkHttpError(409, 40902, '目标轮次缺少已完成的助手回复，无法分支', { code: 'ANCHOR_NOT_COMPLETED' })
            }
            throw new ForkHttpError(404, 40400, '未找到指定的分支锚点', { code: 'ANCHOR_NOT_FOUND' })
          }
        }

        const anchorMsg = sourceHistory[anchorMsgIndex]
        if (resolvedRun && resolvedRun.status !== 'succeeded') {
          throw new ForkHttpError(409, 40902, '目标回复尚未完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
        }
        if (isIncompleteAssistantMetadata(anchorMsg.metadata)) {
          throw new ForkHttpError(409, 40902, '目标回复未正常完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
        }
        if (anchorMsg.toolCall) {
          throw new ForkHttpError(409, 40902, '不能从工具调用中间消息创建分支，请选择已完成的助手回复', { code: 'ANCHOR_NOT_COMPLETED' })
        }

        // Extract turn-atomic immutable prefix up through the resolved anchor message.
        const extractedPrefix = extractCompleteTurnPrefix(
          sourceHistory.slice(0, anchorMsgIndex + 1),
          anchorMsg.id,
        )
        const prefixMessages = extractedPrefix.messages
        const inheritedTurnCount = extractedPrefix.turnCount
        const compacted = prefixMessages.some(isCompactSummaryMessage)
        if (hasUnclosedToolCalls(prefixMessages)) {
          throw new ForkHttpError(409, 40902, '锚点轮次存在未闭合的工具调用，无法创建分支', { code: 'ANCHOR_UNCLOSED_TOOL_CALL' })
        }

        // Select completed/historical runs covered by the forked prefix (never include later or active runs).
        const copiedTurnIds = new Set<string>()
        for (const msg of prefixMessages) {
          if (msg.conversationId) copiedTurnIds.add(msg.conversationId)
          if (typeof msg.metadata?.turnId === 'string') copiedTurnIds.add(msg.metadata.turnId)
        }
        if (resolvedTurnId) copiedTurnIds.add(resolvedTurnId)

        const selectedRuns = storedRuns.filter(run => {
          if (resolvedRun && run.seq > resolvedRun.seq) return false
          if (!copiedTurnIds.has(run.turnId)) return false
          if (run.status === 'running' || run.status === 'waiting') return false
          return true
        })

        // 4. Build full ID remap tables
        const turnIdMap = new Map<string, string>()
        const runIdMap = new Map<string, string>()
        const attemptIdMap = new Map<string, string>()
        const messageIdMap = new Map<string, string>()
        const toolCallIdMap = new Map<string, string>()
        const resultAssetIdMap = new Map<string, string>()
        const mediaAssetIdMap = new Map<string, string>()

        const mapTurnId = (id: string): string => {
          let next = turnIdMap.get(id)
          if (!next) { next = randomUUID(); turnIdMap.set(id, next) }
          return next
        }
        const mapRunId = (id: string): string => {
          let next = runIdMap.get(id)
          if (!next) { next = randomUUID(); runIdMap.set(id, next) }
          return next
        }
        const mapAttemptId = (id: string): string => {
          let next = attemptIdMap.get(id)
          if (!next) { next = randomUUID(); attemptIdMap.set(id, next) }
          return next
        }
        const mapMessageId = (id: string): string => {
          let next = messageIdMap.get(id)
          if (!next) { next = randomUUID(); messageIdMap.set(id, next) }
          return next
        }
        const mapToolCallId = (id: string): string => {
          let next = toolCallIdMap.get(id)
          if (!next) { next = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`; toolCallIdMap.set(id, next) }
          return next
        }

        // Reserve peer IDs before any run or attachment can reference them.
        for (const msg of prefixMessages) {
          if (msg.id && displayTurnOrigin(msg) === 'peer') messageIdMap.set(msg.id, `peer:${randomUUID()}`)
        }
        const runByTurn = new Map(selectedRuns.map(run => [run.turnId, run.runId]))

        // Pre-populate run/turn/message IDs so cross-references (e.g. sourceImage, sourceAttachment) resolve deterministically.
        for (const run of selectedRuns) {
          mapRunId(run.runId)
          mapTurnId(run.turnId)
          mapAttemptId(run.attemptId)
          mapMessageId(run.userMessageId)
          mapMessageId(run.assistantMessageId)
        }
        for (const msg of prefixMessages) {
          if (msg.id) mapMessageId(msg.id)
          if (msg.conversationId) mapTurnId(msg.conversationId)
          if (typeof msg.metadata?.turnId === 'string') mapTurnId(msg.metadata.turnId)
          if (typeof msg.metadata?.rootRunId === 'string') mapRunId(msg.metadata.rootRunId)
          if (typeof msg.metadata?.attemptId === 'string') mapAttemptId(msg.metadata.attemptId)
          if (typeof msg.metadata?.assistantSegmentId === 'string') mapMessageId(msg.metadata.assistantSegmentId)
          if (msg.toolCall?.id) mapToolCallId(msg.toolCall.id)
          if (msg.toolCallId) mapToolCallId(msg.toolCallId)
        }

        // Load active (non-revoked) published final_result_manifests for selected runs.
        const publishedResults = await finalResults.listPublishedForFork(
          tenantId,
          sourceSessionId,
          selectedRuns.map(r => r.runId),
        )

        // Track side effects so any failure rolls back completely.
        let historyWritten = false
        let runsWritten = false
        let resultsWritten = false
        let mediaWritten = false
        let bindingWritten = false
        let workspaceBound = false
        let securityModeWritten = false
        let memoryOverrideWritten = false
        let lineageWritten = false

        const sessionStore = new SessionStore()
        const sourceWorkspace = { tenantId, sessionId: sourceSessionId }
        const targetWorkspace = { tenantId, sessionId: targetSessionId }
        const writtenAttachments: string[] = []

        try {
          const remappedManifests: Array<{ runId: string; turnId: string; attemptId: string; finalResult: FinalResult }> = []
          const remappedMessages: HistoryMessage[] = []
          const firstNonSummaryCreatedAt = prefixMessages.find(m => !isCompactSummaryMessage(m) && typeof m.createdAt === 'number')?.createdAt

          for (const msg of prefixMessages) {
            const cloned: HistoryMessage = structuredClone(msg)
            delete cloned.dbId

            const origId = msg.id ?? randomUUID()
            cloned.id = mapMessageId(origId)

            if (isCompactSummaryMessage(cloned)) {
              cloned.metadata = { isCompactSummary: true }
              if (typeof cloned.createdAt !== 'number') {
                cloned.createdAt = firstNonSummaryCreatedAt !== undefined ? Math.max(0, firstNonSummaryCreatedAt - 1) : Date.now()
              }
              delete cloned.conversationId
              remappedMessages.push(cloned)
              continue
            }

            if (cloned.conversationId) {
              cloned.conversationId = mapTurnId(cloned.conversationId)
            }
            if (cloned.toolCall) {
              cloned.toolCall = {
                ...cloned.toolCall,
                id: mapToolCallId(cloned.toolCall.id),
              }
            }
            if (cloned.toolCallId) {
              cloned.toolCallId = mapToolCallId(cloned.toolCallId)
            }

            if (cloned.metadata && typeof cloned.metadata === 'object') {
              const meta = cloned.metadata as Record<string, unknown>
              if (typeof meta.rootRunId === 'string') meta.rootRunId = mapRunId(meta.rootRunId)
              const delivery = cloned.metadata.collaborationDelivery
              if (cloned.id.startsWith('peer:') && delivery?.version === 1 && typeof delivery.rootRunId === 'string' && delivery.rootRunId) {
                // Old forks remapped only the outer run; early deliveries lacked it entirely.
                // Invocation and mailbox IDs identify the historical receipt, not the cloned run.
                const turnId = msg.conversationId ?? msg.metadata?.turnId
                const root = msg.metadata?.rootRunId ?? (typeof turnId === 'string' ? runByTurn.get(turnId) : undefined)
                const mappedRoot = mapRunId(typeof root === 'string' ? root : delivery.rootRunId)
                // Only move an existing root recipient; never manufacture one for legacy or conflicting receipts.
                if (delivery.source === 'peer-agent' && delivery.recipientParticipantId === `root:${delivery.rootRunId}`) {
                  delivery.recipientParticipantId = `root:${mappedRoot}`
                }
                meta.rootRunId = mappedRoot
                delivery.rootRunId = mappedRoot
              }
              if (typeof meta.runId === 'string') meta.runId = mapRunId(meta.runId)
              if (typeof meta.turnId === 'string') meta.turnId = mapTurnId(meta.turnId)
              if (typeof meta.attemptId === 'string') meta.attemptId = mapAttemptId(meta.attemptId)
              if (typeof meta.executionAttemptId === 'string') meta.executionAttemptId = mapAttemptId(meta.executionAttemptId)
              if (typeof meta.assistantSegmentId === 'string') meta.assistantSegmentId = mapMessageId(meta.assistantSegmentId)
              if (meta.executionContinuation && typeof meta.executionContinuation === 'object') {
                const cont = meta.executionContinuation as Record<string, unknown>
                if (typeof cont.attemptId === 'string') cont.attemptId = mapAttemptId(cont.attemptId)
                if (typeof cont.previousAttemptId === 'string') cont.previousAttemptId = mapAttemptId(cont.previousAttemptId)
                if (typeof cont.assistantAnchorId === 'string') cont.assistantAnchorId = mapMessageId(cont.assistantAnchorId)
                if (typeof cont.rootRunId === 'string') cont.rootRunId = mapRunId(cont.rootRunId)
                if (typeof cont.turnId === 'string') cont.turnId = mapTurnId(cont.turnId)
                if (typeof cont.sessionId === 'string') cont.sessionId = targetSessionId
              }

              // Clone user attachment media assets into target session so uploaded media remains accessible.
              if (Array.isArray(meta.attachments)) {
                for (const entry of meta.attachments) {
                  if (!entry || typeof entry !== 'object') continue
                  const rec = entry as Record<string, unknown>
                  if (typeof rec.mediaAssetId === 'string' && rec.mediaAssetId) {
                    const cached = mediaAssetIdMap.get(rec.mediaAssetId)
                    if (cached) {
                      rec.mediaAssetId = cached
                    } else {
                      const clonedMedia = await sessionMediaAssets.cloneRecordForSession(
                        tenantId,
                        sourceSessionId,
                        rec.mediaAssetId,
                        targetSessionId,
                      )
                      if (clonedMedia) {
                        mediaWritten = true
                        mediaAssetIdMap.set(rec.mediaAssetId, clonedMedia.assetId)
                        rec.mediaAssetId = clonedMedia.assetId
                      }
                    }
                  }
                  if (rec.sourceAttachment && typeof rec.sourceAttachment === 'object') {
                    const sa = rec.sourceAttachment as Record<string, unknown>
                    if (typeof sa.messageId === 'string' && messageIdMap.has(sa.messageId)) {
                      sa.messageId = messageIdMap.get(sa.messageId)
                    }
                  }
                  if (rec.sourceImage && typeof rec.sourceImage === 'object') {
                    const si = rec.sourceImage as Record<string, unknown>
                    if (typeof si.runId === 'string' && runIdMap.has(si.runId)) {
                      si.runId = runIdMap.get(si.runId)
                    }
                    if (typeof si.assetId === 'string' && resultAssetIdMap.has(si.assetId)) {
                      si.assetId = resultAssetIdMap.get(si.assetId)
                    }
                  }
                }
              }

              // Remap finalResult metadata and schedule matching final_result_manifests insert.
              const rawFinal = meta.finalResult as FinalResult | undefined
              if (rawFinal && rawFinal.schemaVersion === 1 && Array.isArray(rawFinal.items)) {
                const sourceFinal = publishedResults.get(rawFinal.runId) ?? rawFinal
                const prevMediaCount = mediaAssetIdMap.size
                const remappedFinal = await remapFinalResult(sourceFinal, {
                  tenantId,
                  sourceSessionId,
                  targetSessionId,
                  runIdMap,
                  turnIdMap,
                  messageIdMap,
                  resultAssetIdMap,
                  mediaAssetIdMap,
                })
                if (mediaAssetIdMap.size > prevMediaCount) mediaWritten = true
                meta.finalResult = remappedFinal

                const sourceRun = runsById.get(sourceFinal.runId)
                if (sourceRun && sourceRun.status === 'succeeded') {
                  remappedManifests.push({
                    runId: mapRunId(sourceRun.runId),
                    turnId: mapTurnId(sourceRun.turnId),
                    attemptId: mapAttemptId(sourceRun.attemptId),
                    finalResult: remappedFinal,
                  })
                }
              }
            }

            remappedMessages.push(cloned)
          }

          // Remap StoredRuns
          const remappedRuns: StoredRun[] = selectedRuns.map(run => {
            const nextRun: StoredRun = {
              schemaVersion: 1,
              runId: mapRunId(run.runId),
              sessionId: targetSessionId,
              turnId: mapTurnId(run.turnId),
              userMessageId: mapMessageId(run.userMessageId),
              assistantMessageId: mapMessageId(run.assistantMessageId),
              seq: 0,
              version: 1,
              attemptId: mapAttemptId(run.attemptId),
              status: run.status,
              modelId: run.modelId,
              ...(run.actualModelId ? { actualModelId: run.actualModelId } : {}),
              workspacePaths: [...run.workspacePaths],
              createdAt: run.createdAt,
              ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
              updatedAt: run.updatedAt,
              ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
              ...(run.stopReason !== undefined ? { stopReason: run.stopReason } : {}),
              ...(run.error ? { error: structuredClone(run.error) } : {}),
              ...(run.imageBatch ? { imageBatch: structuredClone(run.imageBatch) } : {}),
              pending: [],
              request: structuredClone(run.request ?? {}),
            }
            return nextRun
          })

          const copiedAttachments = await copyForkAttachments(remappedMessages, sourceWorkspace, targetWorkspace, writtenAttachments)
          const rebindLinks = (text: string) => rebindForkAttachmentLinks(text, sourceSessionId, targetSessionId, copiedAttachments)
          if (copiedAttachments.size) {
            for (const msg of remappedMessages) {
              if (isCompactSummaryMessage(msg)) continue
              if (typeof msg.content === 'string') msg.content = rebindLinks(msg.content)
              else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                  if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') part.text = rebindLinks(part.text)
                }
              }
            }
          }

          // 5. Persist target history atomically
          if (history.writeForkedSession) {
            await history.writeForkedSession({ tenantId, sessionId: targetSessionId }, remappedMessages)
          } else {
            for (const msg of remappedMessages) {
              await history.append(msg, { tenantId, sessionId: targetSessionId })
            }
          }
          historyWritten = true

          // 6. Persist cloned root runs & final result manifests
          if (remappedRuns.length > 0) {
            await rootRunStore.insertClonedRuns(tenantId, targetSessionId, remappedRuns)
            runsWritten = true
          }
          for (const manifest of remappedManifests) {
            await finalResults.insertClonedManifest(
              tenantId,
              targetSessionId,
              manifest.runId,
              manifest.turnId,
              manifest.attemptId,
              manifest.finalResult,
            )
            resultsWritten = true
          }

          // 7. Copy session metadata (binding, workspace, toolkits, securityMode, memorySettings)
          const sourceBinding = await sessionStore.getBinding(sourceSessionId, tenantId)
          if (sourceBinding) {
            await sessionStore.bindAgent(targetSessionId, tenantId, sourceBinding.agentId, sourceBinding.metadata)
            bindingWritten = true
          }

          let workspaceRoot: string | undefined
          if (includeWorkspace) {
            const boundDir = workspaceManager.getBoundDirectory({ tenantId, sessionId: sourceSessionId })
            if (boundDir) {
              const snapshot = await workspaceManager.bindSnapshotAsync({ tenantId, sessionId: targetSessionId }, boundDir)
              workspaceRoot = snapshot.root
              workspaceBound = true
            }
          }

          if (includeToolkits) {
            const toolkits = await getSessionToolkits(tenantId, sourceSessionId, db)
            if (toolkits.length > 0) {
              await ensureSessionToolkitsSchema(db)
              await persistSessionToolkits(db, tenantId, targetSessionId, { toolkits })
              bindingWritten = true
            }
          }

          if (includeSecurityMode) {
            const explicitMode = getExplicitSecurityMode(tenantId, sourceSessionId)
            if (explicitMode) {
              setSecurityMode(tenantId, targetSessionId, explicitMode)
              securityModeWritten = true
            }
          }

          if (includeMemorySettings) {
            const memoryDbPath = resolveMemoryDbPath()
            const hasMemoryDb = Boolean(peekMemoryDb()) || (memoryDbPath !== 'file::memory:' && fs.existsSync(memoryDbPath))
            if (hasMemoryDb) {
              const settings = await getSessionMemorySettings(tenantId, sourceSessionId)
              if (settings.sessionOverride !== null) {
                await setSessionMemoryEnabled(tenantId, targetSessionId, settings.sessionOverride)
                memoryOverrideWritten = true
              }
            }
          }

          const anchorOriginalId = anchorMsg.id ?? ''
          const modelId = resolvedRun?.actualModelId
            ?? resolvedRun?.modelId
            ?? [...remappedMessages].reverse().find(m => typeof m.modelId === 'string' && m.modelId)?.modelId
          const forkedAt = Date.now()
          const mappedTurnId = resolvedTurnId ? mapTurnId(resolvedTurnId) : null
          const mappedRunId = resolvedRun ? mapRunId(resolvedRun.runId) : null
          const mappedAssistantMessageId = mapMessageId(anchorOriginalId)
          const rawSourceTitle = typeof body.sourceTitle === 'string' ? body.sourceTitle.trim().replace(/\s+/g, ' ').slice(0, 120) : ''

          const inheritedSeqWatermark = remappedMessages.length

          await forkLineageStore.record(tenantId, {
            sessionId: targetSessionId,
            sourceSessionId,
            ...(rawSourceTitle ? { sourceTitle: rawSourceTitle } : {}),
            ...(resolvedTurnId ? { sourceTurnId: resolvedTurnId } : {}),
            ...(resolvedRun?.runId ? { sourceRunId: resolvedRun.runId } : {}),
            ...(anchorOriginalId ? { sourceAssistantMessageId: anchorOriginalId } : {}),
            ...(mappedTurnId ? { mappedTurnId } : {}),
            ...(mappedRunId ? { mappedRunId } : {}),
            ...(mappedAssistantMessageId ? { mappedAssistantMessageId } : {}),
            inheritedSeqWatermark,
            inheritedTurnCount,
            forkedAt,
          })
          lineageWritten = true

          const result: ConversationForkResult = {
            sessionId: targetSessionId,
            sourceSessionId,
            anchor: {
              turnId: resolvedTurnId,
              runId: resolvedRun?.runId ?? null,
              assistantMessageId: anchorOriginalId,
              mappedTurnId,
              mappedRunId,
              mappedAssistantMessageId,
            },
            copiedMessages: remappedMessages.length,
            copiedRuns: remappedRuns.length,
            inheritedSeqWatermark,
            inheritedTurnCount,
            compacted,
            forkedAt,
            ...(workspaceRoot ? { workspaceRoot } : {}),
            ...(modelId ? { modelId } : {}),
          }

          if (requestKey && fingerprint) {
            await saveForkReceipt(db, tenantId, requestKey, fingerprint, result)
          }

          return { result, replayed: false }
        } catch (error) {
          // Best-effort rollback of any partial target state
          await rollbackForkAttachments(targetWorkspace, writtenAttachments)
          if (lineageWritten) await forkLineageStore.deleteForSession(tenantId, targetSessionId).catch(() => {})
          if (resultsWritten) await finalResults.deleteForSession(tenantId, targetSessionId).catch(() => {})
          if (mediaWritten) await sessionMediaAssets.deleteForSession(tenantId, targetSessionId).catch(() => {})
          if (runsWritten) await rootRunStore.deleteTurns(tenantId, targetSessionId).catch(() => {})
          if (historyWritten) await history.clear({ tenantId, sessionId: targetSessionId }, { tombstone: false }).catch(() => {})
          if (bindingWritten) await sessionStore.clearBinding(targetSessionId, tenantId).catch(() => {})
          if (workspaceBound) {
            try { workspaceManager.clearBinding({ tenantId, sessionId: targetSessionId }) } catch { /* ignore */ }
          }
          if (securityModeWritten) clearSecurityMode(tenantId, targetSessionId)
          if (memoryOverrideWritten) await setSessionMemoryEnabled(tenantId, targetSessionId, null).catch(() => {})
          throw error
        }
      })

      return reply.code(outcome.replayed ? 200 : 201).send(success(outcome.result))
    } catch (error) {
      if (error instanceof ForkHttpError) {
        return reply.code(error.statusCode).send(fail(error.errorCode, error.message, error.data))
      }
      const statusCode = (error as { statusCode?: number })?.statusCode
      if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
        return reply.code(statusCode).send(fail(statusCode * 100, (error as Error).message))
      }
      throw error
    }
  })
}
