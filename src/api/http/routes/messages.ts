import { schedulerFor } from '../../../core/agent-loop/compaction-scheduler.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { createConversationHistory } from '../../../storage/conversation/factory.js'
import { ReActStrategy } from '../../../core/agent-loop/index.js'
import { createPipeline, sseStream } from '../../../core/stream-pipeline/index.js'
import { createAgentContext } from '../../../core/agent-context/index.js'
import { createAdapterFromResolved, resolveModelConfig } from '../../../core/llm-adapter/resolve-model.js'
import type { ApiFormat } from '../../../core/llm-adapter/protocol.js'
import { createRequestLogger } from '../../../observability/index.js'
import { buildSkillsSystemPrompt } from '../../../skills/index.js'
import { buildOfficeExecutionPrompt, needsOfficeHistory } from '../../../core/office-prompt.js'
import type { ToolProfile } from '../../../tools/tool-profile.js'
import { getRequestToolProfile } from '../tool-profile.js'
import { createToolRegistry } from '../../../tools/registry-factory.js'
import { resolveOSMMode, isValidMode, OSM_MODES } from '../../../core/osm.js'
import { prependBootstrapToSystemPrompt } from '../../../core/osm-bootstrap.js'
import { getProjectContextBlock } from '../../../core/project-context.js'
import { tenantConfigStore } from '../../../storage/sqlite/tenant-config.js'
import { estimateTokens } from '../../../core/utils/tokens.js'
import { modelMessageContent } from '../../../core/utils/model-context.js'
import { v4 as uuidv4 } from 'uuid'
import { success, fail } from '../response.js'
import { registerActiveChat, unregisterActiveChat } from './chat.js'
import { z } from 'zod'
import { getSessionMemorySettings, setSessionMemoryScope, type MemoryMode } from '../../../storage/memory/settings.js'
import { buildMemoryRecallBlock, extractAndStoreMemories, reserveMemoryExtraction, maintainMemoryEmbeddings } from '../../../middleware/memory/index.js'
import { buildMemoryRequestContext, MEMORY_REFERENCE_GUIDANCE } from '../../../core/memory-request-context.js'
import { createMemoryUsageObserver } from '../../../middleware/memory/usage.js'
import { workspaceManager } from '../../../workspace/index.js'
import {
  isDisableReasoningEffort,
  normalizeReasoningEffort,
  REASONING_EFFORT_MAX_LENGTH,
  REASONING_EFFORT_PATTERN,
} from '../../../core/model-capabilities/overrides.js'

const ThinkingModeSchema = z.union([
  z.boolean(),
  z.string().trim().min(1).max(REASONING_EFFORT_MAX_LENGTH).regex(REASONING_EFFORT_PATTERN),
])

// ── Validation Schemas ──────────────────────────────────────────────────────
const UpdateMessageSchema = z.object({
  content: z.string().min(1, '内容不能为空'),
  systemPrompt: z.string().optional(),
  maxAskUserCount: z.number().optional(),
  thinkingMode: ThinkingModeSchema.optional(),
  memoryScope: z.enum(['off', 'global', 'session']).optional(),
  metadata: z.any().optional(),
  workspaceRoot: z.string().optional(),
  workspaceBindingEpoch: z.string().optional(),
})

const RegenerateSchema = z.object({
  systemPrompt: z.string().optional(),
  maxAskUserCount: z.number().optional(),
  thinkingMode: ThinkingModeSchema.optional(),
  memoryScope: z.enum(['off', 'global', 'session']).optional(),
  metadata: z.any().optional(),
  workspaceRoot: z.string().optional(),
  workspaceBindingEpoch: z.string().optional(),
})

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'

type WorkspaceExpectation = { root: string; epoch: string }

function workspaceExpectation(body: { workspaceRoot?: string; workspaceBindingEpoch?: string }): WorkspaceExpectation | undefined {
  const hasRoot = body.workspaceRoot !== undefined
  const hasEpoch = body.workspaceBindingEpoch !== undefined
  if (hasRoot !== hasEpoch) throw new Error('workspaceRoot and workspaceBindingEpoch must be provided together')
  return hasRoot ? { root: body.workspaceRoot!, epoch: body.workspaceBindingEpoch! } : undefined
}

import { StreamBus, activeStreams, busToIterable } from '../../../core/stream-pipeline/stream-bus.js'

export async function messagesRoutes(fastify: FastifyInstance) {
  const history = createConversationHistory()

  // 1. 查询消息的 token 消耗量
  fastify.get<{ Params: { messageId: string } }>('/messages/:messageId/tokens', async (request, reply) => {
    const { messageId } = request.params
    const tenantId = getTenantId(request)

    const message = await history.getMessageById(messageId, tenantId)

    if (!message) {
      return reply.code(200).send(fail(40400, 'Message not found'))
    }

    return reply.code(200).send(success({ messageId, tokens: message.tokens }))
  })

  // 查询会话的 token 总和
  fastify.get<{ Params: { sessionId: string } }>('/sessions/:sessionId/tokens', async (request, reply) => {
    const { sessionId } = request.params
    const tenantId = getTenantId(request)

    const totalTokens = await history.getRawTokenCount({ tenantId, sessionId })
    return reply.code(200).send(success({ sessionId, totalTokens }))
  })

  // 2. 硬删除消息（幂等：找不到也返回 success，避免前端 store 与 DB 双向卡死）
  //    删除策略（按优先级）：
  //    a. 先按 message_id 找到消息 → 若有 conversation_id 删整轮，否则删单条
  //    b. 若 message_id 未命中，尝试把参数当 conversation_id 删整轮（幽灵块兜底）
  //    c. 以上均未命中 → 视为已删，幂等返回 success
  fastify.delete<{ Params: { messageId: string } }>('/messages/:messageId', async (request, reply) => {
    const { messageId } = request.params
    const tenantId = getTenantId(request)

    if (getRequestToolProfile(request) === 'code') return reply.code(409).send(fail(40900, 'Code sessions use /conversation/turns or /conversation/messages'))
    const message = await history.getMessageById(messageId, tenantId)

    if (message) {
      // ── a. 按 message_id 找到了 ──────────────────────────────────────
      const convId = (message as any).conversationId as string | undefined
      if (convId) {
        // 删整轮（含 user 行与 tool/assistant 行）；SQLite 后端删整轮后 user 行由 deleteMessage 兜底
        await history.deleteByConversationId(convId, tenantId)
        await history.deleteMessage(messageId, tenantId)
      } else {
        await history.deleteMessage(messageId, tenantId)
      }
      return reply.code(200).send(success({ success: true, messageId }))
    }

    // ── b. 尝试当作 conversation_id 删整轮（前端幽灵块只有 conversationId）
    const removed = await history.deleteByConversationId(messageId, tenantId)
    if (removed > 0) {
      return reply.code(200).send(success({ success: true, messageId }))
    }

    // ── c. 找不到 → 幂等成功（消息已被其他操作删除，前端可安全清理 store）
    return reply.code(200).send(success({ success: true, messageId, alreadyGone: true }))
  })

  // 辅助函数：运行 AI pipeline
  async function runAIForSession(
    sessionId: string,
    tenantId: string,
    requestId: string,
    systemPrompt: string | undefined,
    reply: any,
    maxAskUserCount: number | undefined,
    newMessageContent?: string,
    thinkingMode?: boolean | string,
    effectiveModel?: string,
    metadata?: any,
    toolProfile: ToolProfile = 'general',
    requestedMemoryScope?: MemoryMode,
    expectedWorkspace?: WorkspaceExpectation,
  ) {
    const reqLogger = createRequestLogger(requestId, tenantId, sessionId)
    // Legacy edit/regenerate requests must use the same selected workspace as
    // /chat. Falling back to the Engine process cwd here would make a workspace
    // switch appear to work in chat while silently loading the wrong MCP/skills
    // and AE.md for the next edit.
    const workspaceBinding = workspaceManager.bindingReadGuard({ tenantId, sessionId }, expectedWorkspace && {
      root: expectedWorkspace.root,
      epoch: expectedWorkspace.epoch,
    })
    const workspaceRoot = workspaceBinding.snapshot.root

    // The legacy edit/regenerate endpoint shares the same session as /chat.
    // Resolve its persisted memory policy as well, otherwise memory tools
    // would silently fall back to global memory (and code sessions would lose
    // an explicitly enabled session scope).
    if (requestedMemoryScope !== undefined) {
      await setSessionMemoryScope(tenantId, sessionId, requestedMemoryScope)
    }
    const memorySettings = await getSessionMemorySettings(tenantId, sessionId, toolProfile)
    const effectiveMemoryScope = memorySettings.effectiveScope
    const effectiveMemoryScopes = memorySettings.effectiveScopes

    // ── 租户专属默认身份注入 ────────────────────────────────────────────────────
    const tenantIdentity = await tenantConfigStore.get(tenantId, 'default_identity')
    let effectiveSystemPrompt = systemPrompt
    if (tenantIdentity) {
      effectiveSystemPrompt = effectiveSystemPrompt 
        ? `${tenantIdentity}\n\n${effectiveSystemPrompt}`
        : tenantIdentity
    }

    workspaceBinding.assertCurrent()

    // Build tool registry（统一工厂，含所有内置工具 + MCP + Skills）
    const { registry, externalSkills, toolCategories } = await createToolRegistry({
      toolProfile,
      memoryScope: effectiveMemoryScope,
      memoryScopes: effectiveMemoryScopes,
      securityContext: { tenantId, sessionId, toolProfile },
      workspaceRoot,
    })

    const ctx = createAgentContext({
      toolProfile,
      sessionId,
      tenantId,
      memoryScope: effectiveMemoryScope,
      memoryScopes: effectiveMemoryScopes,
      workspacePaths: [workspaceRoot],
      projectRoot: workspaceRoot,
      cwd: workspaceRoot,
      tools: registry,
      history,
      logger: reqLogger,
      requestId,
    })
    const memoryUsage = createMemoryUsageObserver(reqLogger)

    const skillsPrompt = buildSkillsSystemPrompt(externalSkills)
    // ── 项目上下文（AE.md）注入（与 chat 路由保持一致）─────────────────────────
    const projectContextBlock = getProjectContextBlock(workspaceRoot, workspaceRoot)
    const finalSystemPrompt = prependBootstrapToSystemPrompt(
      [effectiveSystemPrompt, skillsPrompt, projectContextBlock].filter(Boolean).join('\n\n'),
      reqLogger,
    )

    // RAG for new message if provided
    let ragPrompt = ''
    if (newMessageContent) {
      const { searchChunks } = await import('../../../storage/knowledge/kb-repo.js')
      const ragChunks = await searchChunks(tenantId, newMessageContent, 3)
      if (ragChunks.length > 0) {
        const context = ragChunks
          .map((c, i) => `[${i + 1}] (from: ${c.filename})\n${c.content}`)
          .join('\n\n')
        ragPrompt = `\n\n---\n# Relevant Knowledge Base Context\n\nUse the following retrieved context to answer the user's question:\n\n${context}\n---`
      }
    }
    let currentModelName = effectiveModel ?? process.env.LLM_PRIMARY_MODEL ?? process.env.LLM_MODEL ?? '当前配置的AI'
    let memoryRecallBlock = ''

    let finalThinkingConfig: Record<string, unknown> | null = null
    let finalResponseThinkingField: string | null = null
    let modelApiKey: string | undefined = undefined
    let modelBaseUrl: string | undefined = undefined
    let modelProvider: string | undefined = undefined
    let modelApiFormat: ApiFormat | undefined

    const { ModelGatewayStore, resolveModelGatewayCredential } = await import('../../../storage/models/model-gateways.js')
    const { ModelsStore } = await import('../../../storage/sqlite/models.js')
    const gatewayStore = new ModelGatewayStore()
    const modelsStore = new ModelsStore()
    const { findModelForUse } = await import('../../../storage/models/credential-view.js')
    const gatewayModel = await gatewayStore.getModelById(currentModelName, tenantId)
    if (gatewayModel && !gatewayModel.isEnabled) {
      reply.code(409).send(fail(40900, '所选网关模型已不可用，请重新选择模型。'))
      return
    }
    let gatewayCredential: Awaited<ReturnType<typeof resolveModelGatewayCredential>> | undefined
    let modelInfo: Awaited<ReturnType<typeof findModelForUse>>
    try {
      if (gatewayModel) gatewayCredential = await resolveModelGatewayCredential(gatewayStore.store, gatewayModel)
      else modelInfo = await findModelForUse(modelsStore, tenantId, currentModelName)
    } catch (error) {
      const { ModelCredentialError } = await import('../../../utils/encryption.js')
      if (error instanceof ModelCredentialError) {
        reqLogger.warn({ code: error.code }, 'Selected model credential is unavailable')
        reply.code(503).send(fail(50301, error.message, { reason: error.code }))
        return
      }
      throw error
    }
    const selectedRecord = gatewayModel ?? modelInfo
    if (selectedRecord?.modelId) {
      currentModelName = selectedRecord.modelId
    }
    const whitelists = await modelsStore.getWhitelists()
    const whitelistInfo = whitelists.find(m => m.modelId === currentModelName)

    if (gatewayModel) {
      if (gatewayCredential?.apiKey) modelApiKey = gatewayCredential.apiKey
      if (gatewayModel.baseUrl) modelBaseUrl = gatewayModel.baseUrl
      if (gatewayModel.provider) modelProvider = gatewayModel.provider
      modelApiFormat = gatewayModel.apiFormat
    } else if (modelInfo) {
      if (modelInfo.apiKey) modelApiKey = modelInfo.apiKey
      if (modelInfo.baseUrl) modelBaseUrl = modelInfo.baseUrl
      if (modelInfo.provider) modelProvider = modelInfo.provider
      modelApiFormat = modelInfo.apiFormat
    }

    const normalizedEffort = typeof thinkingMode === 'string'
      ? normalizeReasoningEffort(thinkingMode)
      : undefined
    const explicitDisableEffort = normalizedEffort !== undefined && isDisableReasoningEffort(normalizedEffort)
    const requestedEffort = normalizedEffort && !explicitDisableEffort ? normalizedEffort : undefined
    const thinkingEnabled = thinkingMode === false || explicitDisableEffort
      ? false
      : thinkingMode === true || requestedEffort !== undefined
        ? true
        : undefined

    if (thinkingEnabled === true && whitelistInfo && whitelistInfo.thinkingMode) {
      finalThinkingConfig = whitelistInfo.thinkingConfig
      finalResponseThinkingField = whitelistInfo.responseThinkingField
    }

    // Legacy edit/regenerate requests use the same persisted memory boundary as
    // /chat. Regeneration keeps the original user message rather than appending
    // a new one, but still needs that message as the scoped retrieval query.
    const officeHistory = newMessageContent === undefined || needsOfficeHistory(newMessageContent)
      ? await history.getHistory(ctx) : undefined
    let memoryQuery = newMessageContent
    if (effectiveMemoryScopes.length > 0 && memoryQuery === undefined && officeHistory) {
      const lastUser = [...officeHistory].reverse().find(message => message.role === 'user')
      const content = lastUser ? modelMessageContent(lastUser) : undefined
      memoryQuery = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : undefined
    }
    if (effectiveMemoryScopes.length > 0 && memoryQuery) {
      memoryRecallBlock = await buildMemoryRecallBlock(tenantId, memoryQuery, {
        model: currentModelName,
        apiKey: modelApiKey,
        baseUrl: modelBaseUrl,
        provider: modelProvider,
        apiFormat: modelApiFormat,
        onRequestAttempt: memoryUsage.observe,
      }, { sessionId, scopes: effectiveMemoryScopes })
    }

    const officeExecutionPrompt = buildOfficeExecutionPrompt(toolProfile, registry, externalSkills, {
      text: newMessageContent ?? '', attachments: metadata?.attachments, history: officeHistory,
    })
    const pureSystemPromptForMessages = finalSystemPrompt + '\n\n' + MEMORY_REFERENCE_GUIDANCE + officeExecutionPrompt + `
---
# 智能交互规则
1. 当你需要澄清用户的意图、确认关键操作或提供选择时，请调用 \`ask_user\` 工具。调用该工具后，系统将自动暂停执行，并向用户展示交互式选择界面，等待用户回复后再继续。
2. 在向用户回复的文本中提及工具时，使用清晰的中文名称，例如写入文件、读取文件。
3. 当用户询问你的模型身份时，必须如实告知你是 ${currentModelName} 模型，不得声称是其他模型（如Claude或GPT）。
`
    const fullSystemPrompt = pureSystemPromptForMessages
    const systemPromptTokens = estimateTokens(pureSystemPromptForMessages)
    const ragTokens = estimateTokens(ragPrompt)
    const skillTokens = estimateTokens(skillsPrompt)

    // Tool definitions: estimate separately for builtin vs MCP
    const allToolsList = registry.listForModel?.() ?? registry.list()
    const builtinToolNamesSet = new Set(toolCategories.builtinTools)
    const mcpToolNamesSet = new Set(toolCategories.mcpTools)
    const builtinToolDefsText = allToolsList.filter(t => builtinToolNamesSet.has(t.name))
      .map(t => `${t.name}: ${t.description} ${JSON.stringify(t.parameters ?? {})}`)
      .join('\n')
    const mcpToolDefsText = allToolsList.filter(t => mcpToolNamesSet.has(t.name))
      .map(t => `${t.name}: ${t.description} ${JSON.stringify(t.parameters ?? {})}`)
      .join('\n')
    const builtinToolsTokens = estimateTokens(builtinToolDefsText)
    const mcpToolsTokens = estimateTokens(mcpToolDefsText)
    const systemToolsTokens = builtinToolsTokens + mcpToolsTokens

    const conversationId = uuidv4()

    // If newMessageContent is not provided, we pass null to avoid appending a new user message
    const prompt = newMessageContent ?? null

    const abortController = new AbortController()
    const streamBus = new StreamBus(abortController, { retainOnDisconnect: true })
    const streamKey = `${tenantId}:${sessionId}`
    activeStreams.set(streamKey, streamBus)

    // ── 客户端断开检测：断开不应终止后台任务 ────────────────────────────────
    let aborted = false
    const onClientClose = () => {
      if (aborted) return
      aborted = true
      // Keep the durable stream discoverable so a reconnect can replay it.
    }
    reply.raw.on('close', onClientClose)
    reply.raw.on('aborted', onClientClose)

    async function* runAgent(): AsyncIterable<string> {
      const memoryReservation = reserveMemoryExtraction({ tenantId, sessionId, memoryScopes: effectiveMemoryScopes })
      let memoryExtractionScheduled = false
      // ★ 注册到全局 cancel 表，使 POST /chat/cancel 能中止此流（regenerate/edit 场景）
      registerActiveChat(tenantId, sessionId, abortController)
      try {
        ctx.resolvedModel = await resolveModelConfig({ tenantId, model: selectedRecord?.id ?? effectiveModel, overrides: {
          apiKey: modelApiKey, baseUrl: modelBaseUrl, provider: modelProvider, apiFormat: modelApiFormat,
          thinkingEnabled, reasoningEffort: requestedEffort, thinkingConfig: finalThinkingConfig,
          responseThinkingField: finalResponseThinkingField,
        } })
        ctx.modelName = ctx.resolvedModel.model
        ctx.modelCaps = ctx.resolvedModel.capabilities
        const defaultModelEffort = normalizeReasoningEffort(ctx.resolvedModel.capabilities.defaultReasoningEffort)
        const defaultModelEffortDisabled = defaultModelEffort !== undefined && isDisableReasoningEffort(defaultModelEffort)
        const effectiveThinkingEnabled =
          thinkingEnabled === false || (thinkingEnabled === undefined && defaultModelEffortDisabled)
            ? false
            : thinkingEnabled
        const effectiveReasoningEffort =
          effectiveThinkingEnabled === false || !ctx.resolvedModel.capabilities.thinking
            ? undefined
            : requestedEffort
              ?? (!defaultModelEffortDisabled ? defaultModelEffort : undefined)
              ?? normalizeReasoningEffort(process.env.REASONING_EFFORT)
              ?? ctx.resolvedModel.reasoningEffort
        const llm = createAdapterFromResolved(ctx.resolvedModel)
        const strategy = new ReActStrategy(llm, {
          systemPrompt: fullSystemPrompt || undefined,
          requestContext: [buildMemoryRequestContext(memoryRecallBlock), ragPrompt.trim()].filter(Boolean).join('\n\n') || undefined,
          temperature: ctx.resolvedModel.capabilities.defaultTemperature,
          modelMaxOutputTokens: ctx.resolvedModel.capabilities.maxOutputTokens,
          includeStreamUsage: ctx.resolvedModel.capabilities.streamUsage,
          extraParams: ctx.resolvedModel.capabilities.extraParams,
          unboundedCode: false,
          conversationId,
          promptBreakdown: { systemPromptTokens, systemToolsTokens, skillTokens, ragTokens, builtinToolsTokens, mcpToolsTokens },
          thinkingEnabled: effectiveThinkingEnabled,
          reasoningEffort: effectiveReasoningEffort,
          thinkingConfig: finalThinkingConfig,
          responseThinkingField: finalResponseThinkingField,
          metadata: metadata,
        })
        const pipeline = createPipeline([])
        // ★ 把 ctx 的 signal 替换为受 cancel 控制的 abortController.signal
        ctx.signal = abortController.signal

        yield* pipeline.pipe(strategy.run(prompt, ctx))
        if (memoryReservation) {
          memoryExtractionScheduled = true
          setImmediate(() => {
            void ctx.history.getByConversationId(conversationId, tenantId).then((messages) => extractAndStoreMemories({
              extractionTracker: memoryReservation,
              sourceTurnId: conversationId,
              messages: messages.map((m: any) => ({
                role: m.role as string,
                content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
                toolCall: m.toolCall, toolCallId: m.toolCallId, metadata: m.metadata,
              })),
              sessionId, tenantId, memoryScopes: effectiveMemoryScopes,
              llm: { model: currentModelName, apiKey: modelApiKey, baseUrl: modelBaseUrl, provider: modelProvider, apiFormat: modelApiFormat,
                signal: ctx.signal, onRequestAttempt: memoryUsage.observe },
              minImportance: 0.3,
            })).then(() => maintainMemoryEmbeddings(tenantId, { sessionId, scopes: effectiveMemoryScopes }, ctx.signal))
              .catch((error) => reqLogger.warn({ err: error }, 'Legacy memory extraction failed silently'))
              .finally(() => memoryReservation.close())
          })
        }
      } catch (err: any) {
        if (abortController.signal.aborted) {
          // 被 cancel 中止，静默退出，不输出错误信息
          return
        }
        reqLogger.error({ err }, 'Agent execution error')
        yield `\n\n[System Error: ${err.message || String(err)}]`
      } finally {
        if (!memoryExtractionScheduled) memoryReservation?.close()
        unregisterActiveChat(tenantId, sessionId, abortController)
      }
    }

    // 后台运行 Agent
    ;(async () => {
      try {
        for await (const chunk of runAgent()) {
          streamBus.push(chunk)
        }
        streamBus.end()
      } catch (err) {
        streamBus.error(err)
      } finally {
        // A completed predecessor must not remove a newer stream for this session.
        setTimeout(() => {
          if (activeStreams.get(streamKey) === streamBus) activeStreams.delete(streamKey)
        }, 60000).unref()
      }
    })()

    await sseStream(busToIterable(streamBus), reply)

  }

  // 3. 编辑用户消息并重新生成响应
  fastify.put<{ Params: { messageId: string } }>('/messages/:messageId', async (request, reply) => {
    const toolProfile = getRequestToolProfile(request)
    const { messageId } = request.params
    const tenantId = getTenantId(request)

    const result = UpdateMessageSchema.safeParse(request.body)
    if (!result.success) {
      const firstError = result.error.errors[0]
      return reply.code(200).send(fail(40001, `参数验证失败：${firstError.message}`))
    }

    const { content, systemPrompt, maxAskUserCount, thinkingMode, memoryScope, metadata } = result.data

    const message = await history.getMessageById(messageId, tenantId)
    if (!message) {
      return reply.code(200).send(fail(40400, 'Message not found'))
    }
    if (message.role !== 'user') {
      return reply.code(200).send(fail(40000, 'Only user messages can be edited'))
    }

    // 获取 session_id
    const db = (await import('../../../storage/sqlite/db.js')).getDb()
    const dbResult = await db.execute({
      sql: 'SELECT session_id FROM conversations WHERE message_id = ? AND tenant_id = ?',
      args: [messageId, tenantId]
    })
    const sessionId = dbResult.rows[0]?.session_id as string

    if (!sessionId) {
      return reply.code(200).send(fail(50000, 'Session not found for message'))
    }

    let expectedWorkspace: WorkspaceExpectation | undefined
    try { expectedWorkspace = workspaceExpectation(result.data) }
    catch (error) { return reply.code(409).send(fail(40900, error instanceof Error ? error.message : String(error))) }
    try { workspaceManager.bindingReadGuard({ tenantId, sessionId }, expectedWorkspace).assertCurrent() }
    catch (error) { return reply.code(409).send(fail(40900, error instanceof Error ? error.message : String(error))) }

    // 更新消息内容，重置 tokens，更新 metadata（如果有）
    const estimatedTokens = estimateTokens(content)
    await history.updateMessageContent(messageId, tenantId, content, estimatedTokens, metadata ?? message.metadata)

    // 硬删除该消息之后的所有消息
    schedulerFor(fastify.server).invalidate(tenantId, sessionId)
    await history.deleteMessagesAfterId(message.dbId, sessionId, tenantId)

    // Then run AI to generate a response for the updated history
    const requestId = uuidv4()
    await runAIForSession(sessionId, tenantId, requestId, systemPrompt, reply, maxAskUserCount, content, thinkingMode, undefined, metadata ?? message.metadata, toolProfile, memoryScope, expectedWorkspace)
  })

  // 4. 重新生成最后一条 AI 回复
  fastify.post<{ Params: { messageId: string } }>('/messages/:messageId/regenerate', async (request, reply) => {
    const toolProfile = getRequestToolProfile(request)
    const { messageId } = request.params
    const tenantId = getTenantId(request)

    const result = RegenerateSchema.safeParse(request.body)
    if (!result.success) {
      const firstError = result.error.errors[0]
      return reply.code(200).send(fail(40001, `参数验证失败：${firstError.message}`))
    }

    const { systemPrompt, maxAskUserCount, thinkingMode, memoryScope, metadata } = result.data

    const message = await history.getMessageById(messageId, tenantId)
    if (!message) {
      return reply.code(200).send(fail(40400, 'Message not found'))
    }
    if (message.role !== 'assistant') {
      return reply.code(200).send(fail(40000, 'Only assistant messages can be regenerated'))
    }

    const db = (await import('../../../storage/sqlite/db.js')).getDb()
    const dbResult = await db.execute({
      sql: 'SELECT session_id FROM conversations WHERE message_id = ? AND tenant_id = ?',
      args: [messageId, tenantId]
    })
    const sessionId = dbResult.rows[0]?.session_id as string

    if (!sessionId) {
      return reply.code(200).send(fail(50000, 'Session not found for message'))
    }

    let expectedWorkspace: WorkspaceExpectation | undefined
    try { expectedWorkspace = workspaceExpectation(result.data) }
    catch (error) { return reply.code(409).send(fail(40900, error instanceof Error ? error.message : String(error))) }
    try { workspaceManager.bindingReadGuard({ tenantId, sessionId }, expectedWorkspace).assertCurrent() }
    catch (error) { return reply.code(409).send(fail(40900, error instanceof Error ? error.message : String(error))) }

    if (message.conversationId) {
      // 删除该轮对话产生的所有非用户消息（包含中间的 tool calls）
      await db.execute({
        sql: `DELETE FROM conversations WHERE tenant_id = ? AND session_id = ? AND conversation_id = ? AND role != 'user'`,
        args: [tenantId, sessionId, message.conversationId]
      })
    } else {
      await history.deleteMessage(messageId, tenantId)
    }
    
    schedulerFor(fastify.server).invalidate(tenantId, sessionId)
    await history.deleteMessagesAfterId(message.dbId, sessionId, tenantId)

    const requestId = uuidv4()
    
    await runAIForSession(sessionId, tenantId, requestId, systemPrompt, reply, maxAskUserCount, undefined, thinkingMode, undefined, metadata, toolProfile, memoryScope, expectedWorkspace)
    return reply
  })
}
