import Fastify from 'fastify'
import { v4 as uuidv4 } from 'uuid'
import { logger, observeShutdownStage } from '../../observability/index.js'
import { installDesktopAdminChannel, type ParentChannel } from './admin/desktop-session.js'
import { getStartupInstanceTokenState } from '../../auth/instance-token.js'
import { adminRoutes } from './routes/admin.js'
import { isAdminPath } from './admin/surface.js'
import { chatRoutes, hasChatActivity, stopAllOwnedExecutions } from './routes/chat.js'
import { hasActiveFlows } from './routes/flows/flow-routes.js'
import { installUpdateGate } from '../../runtime/update-gate.js'
import { registerUpdateReadiness } from './routes/update-readiness.js'
import { initializeOwnedExecutionStartup } from '../../core/collaboration/execution-owner.js'
import { memoryRoutes } from './routes/memory.js'
import { conversationRoutes } from './routes/conversation.js'
import { taskRoutes } from './routes/tasks.js'
import { toolRoutes } from './routes/tools.js'
import { pluginRoutes } from './routes/plugins.js'
import { metricsRoutes } from './routes/metrics.js'
import { configRoutes } from './routes/config.js'
import { mcpRoutes } from './routes/mcp.js'
import { knowledgeRoutes } from './routes/knowledge.js'
import { messagesRoutes } from './routes/messages.js'
import { agentRoutes } from './routes/agents.js'
import { workspaceRoutes } from './routes/workspace.js'
import { gitRoutes } from './routes/git.js'
import { terminalRoutes } from './routes/terminal.js'
import { terminalManager } from '../../terminal/index.js'
import { settingsRoutes } from './routes/settings.js'
import { modelsRoutes } from './routes/models.js'
import { modelGatewayRoutes } from './routes/model-gateways.js'
import { todoRoutes } from './routes/todos.js'
import { changeRoutes } from './routes/changes.js'
import { cronRoutes } from './routes/cron.js'
import { sessionRoutes } from './routes/sessions.js'
import { sessionPortabilityRoutes } from './routes/session-portability.js'
import { meshLocalRoutes } from './routes/mesh.js'
import { meshService } from '../../mesh/index.js'
import { securityRoutes } from './routes/security.js'
import { lspRoutes } from './routes/lsp.js'
import { codegraphRoutes } from './routes/codegraph.js'
import { performanceRoutes } from './routes/performance.js'
import { deepseekRoutes } from './routes/deepseek.js'
import { accountRoutes } from './routes/accounts.js'
import { externalAccountRoutes } from './routes/account-external.js'
import { authRoutes } from './routes/auth.js'
import { tenantRoutes } from './routes/tenant.js'
import { flowRoutes } from './routes/flows/index.js'
import { skillImportRoutes } from './routes/skill-imports.js'
import { utilityRoutes } from './routes/utility.js'
import { commandJobRoutes } from './routes/command-jobs.js'
import { browserRoutes } from './routes/browser.js'
import { workbenchRoutes } from './routes/workbench.js'
import { mediaRoutes } from './routes/media.js'
import { commandJobs } from '../../core/command-jobs/index.js'
import { mediaJobs } from '../../core/media-jobs/index.js'
import { closeKnowledgeDb } from '../../storage/knowledge/db.js'
import { cronScheduler } from '../../scheduler/cron-scheduler.js'
import { configureRequestAuthentication, isRequestAuthenticationRequired, globalRequestMiddleware, loggingMiddleware, authMiddlewareHook, type RequestAuthenticationStartup } from './middleware.js'
import fastifyWebsocket from '@fastify/websocket'
import fastifyMultipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { fail } from './response.js'

export async function buildServer(startup: RequestAuthenticationStartup = {}, parent?: ParentChannel) {
  // Freeze authentication and instance-token configuration only after the
  // startup configuration chain (env, .aether, managed settings) is complete.
  // Business settings must never mutate this boundary while the server runs.
  configureRequestAuthentication(startup)
  const fastify = Fastify({
    logger: false, // Use pino directly
    genReqId: () => uuidv4(),
    bodyLimit: 100 * 1024 * 1024, // 100MB，支持大文件上传
    // 路由 schema 里存在 type: ['string', 'null'] 之类的联合类型（如 /chat 的 message），
    // ajv 默认 strict 模式不允许，启动时会刷 strictTypes 警告
    ajv: {
      customOptions: {
        allowUnionTypes: true,
      },
    },
  })

  if (startup.desktopOwned && parent) installDesktopAdminChannel(fastify, parent, startup.listenHost === '127.0.0.1' && !isRequestAuthenticationRequired() && getStartupInstanceTokenState() === 'configured')

  // Apply unified request header validation, logging and auth
  fastify.addHook('onRequest', globalRequestMiddleware)
  fastify.addHook('onRequest', loggingMiddleware)
  fastify.addHook('onRequest', authMiddlewareHook)
  await commandJobs.initialize()
  await mediaJobs.initialize()
  await initializeOwnedExecutionStartup()
  await meshService.initializeFromSavedConfig().catch(err => {
    logger.warn({ err }, 'Mesh service failed to auto-start from saved config')
  })
  let ownedShutdown: Promise<void> | undefined
  // SSE replies cannot finish until their producers stop. Fastify's onClose
  // runs only after those sockets drain, so revoke and join owners in preClose.
  fastify.addHook('preClose', async () => {
    ownedShutdown ??= observeShutdownStage(logger, 'http.owned.stop', async () => {
      const results = await Promise.allSettled([
        observeShutdownStage(logger, 'http.cron.stop', () => cronScheduler.stop()),
        observeShutdownStage(logger, 'http.executions.stop', () => stopAllOwnedExecutions()),
        observeShutdownStage(logger, 'http.terminals.stop', () => terminalManager.killAll()),
        observeShutdownStage(logger, 'http.commands.stop', () => commandJobs.shutdown('Engine shutdown')),
        observeShutdownStage(logger, 'http.media.stop', () => mediaJobs.shutdown()),
        meshService.stop(),
      ])
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Engine owned resources failed to shut down')
    })
    await ownedShutdown
  })
  fastify.addHook('onClose', async () => {
    await observeShutdownStage(logger, 'http.onClose', async () => {
      await ownedShutdown
      const knowledge = await observeShutdownStage(logger, 'sqlite.knowledge.close', () => closeKnowledgeDb())
      if (knowledge && !knowledge.healthy) throw new Error('Knowledge database cleanup unknown: ' + JSON.stringify(knowledge))
    })
  })

  // Global error handler
  fastify.setErrorHandler(async (error, request, reply) => {
    const err = error as Error & { statusCode?: number; code?: unknown; details?: Record<string, unknown> }
    logger.error({ err, requestId: request.id }, 'Unhandled error')
    
    // In production, mask internal error details
    const isProd = process.env.NODE_ENV === 'production'
    const message = isProd && (err.statusCode === undefined || err.statusCode >= 500)
      ? 'Internal server error'
      : err.message || 'Unknown error'

    const errorCode = typeof err.code === 'string' && err.code.startsWith('PLUGIN_') ? err.code : undefined
    const errorData = errorCode
      ? { errorCode, ...(err.details ? { details: err.details } : {}) }
      : null

    // All errors should return 200 with standard fail JSON
    return reply.code(200).send(fail(err.statusCode ?? 50000, message, errorData))
  })

  // WebSocket 插件（终端路由依赖，必须在路由注册前完成）
  await fastify.register(fastifyWebsocket)
  await fastify.register(fastifyMultipart, { limits: { fileSize: 100 * 1024 * 1024 } })

  // Register routes under /api/v1
  const busy = () => !!ownedShutdown || terminalManager.hasActivity() || hasActiveFlows() || hasChatActivity()
    || cronScheduler.hasActivity() || commandJobs.hasActivity() || mediaJobs.hasActivity()
  if (startup.desktopOwned && parent) installUpdateGate(fastify, parent, busy)
  await fastify.register(async (api) => {
    await api.register(chatRoutes)
    await api.register(memoryRoutes)
    await api.register(conversationRoutes)
    await api.register(taskRoutes)
    await api.register(toolRoutes)
    await api.register(pluginRoutes)
    await api.register(mcpRoutes)
    await api.register(knowledgeRoutes)
    await api.register(messagesRoutes)
    await api.register(agentRoutes)
    await api.register(workspaceRoutes)
    await api.register(gitRoutes)
    // 终端路由：POST /api/v1/terminal/create, WS /api/v1/terminal/ws/:id
    await api.register(terminalRoutes)
    await api.register(settingsRoutes)
    await api.register(todoRoutes)
    await api.register(changeRoutes)
    await api.register(cronRoutes)
    await api.register(sessionRoutes)
    await api.register(sessionPortabilityRoutes)
    await api.register(meshLocalRoutes)
    await api.register(tenantRoutes)
    await api.register(securityRoutes)
    await api.register(lspRoutes)
    await api.register(codegraphRoutes)
    await api.register(performanceRoutes)
    await api.register(deepseekRoutes)
    await api.register(flowRoutes)
    await api.register(skillImportRoutes)
    await api.register(utilityRoutes)
    await api.register(commandJobRoutes)
    await api.register(browserRoutes)
    await api.register(workbenchRoutes)
    await api.register(mediaRoutes)
    await api.register(configRoutes)
  }, { prefix: '/api/v1' })

  // Health and metrics at root level
  await fastify.register(adminRoutes)
  if (startup.desktopOwned) registerUpdateReadiness(fastify, busy)
  await fastify.register(metricsRoutes)
  await fastify.register(modelsRoutes)
  await fastify.register(modelGatewayRoutes)
  // Auth routes at root level (no /api/v1 prefix, whitelisted)
  await fastify.register(authRoutes)
  await fastify.register(accountRoutes)
  await fastify.register(externalAccountRoutes)

  // cli-lite keeps the same request/tool semantics but does not create a
  // background cron owner. Full/desktop engines retain the scheduler.
  if (process.env.AETHER_CRON_ENABLED !== 'false') cronScheduler.start()

  // 静态文件：托管前端构建产物（SPA 单页应用）
  const publicDir = process.env.PUBLIC_DIR || join(process.cwd(), 'public')
  if (existsSync(publicDir)) {
    await fastify.register(fastifyStatic, {
      root: publicDir,
      wildcard: false,
      // The built-in console owns this namespace even if an older public directory is supplied.
      globIgnore: ['admin', 'admin/**'],
      prefix: '/',
    })
    // SPA 回退：所有非 /api/ 路径根据 UA 或路径前缀返回对应的 HTML
    fastify.setNotFoundHandler((request, reply) => {
      if (isAdminPath(request.url.split('?', 1)[0]) || request.url.startsWith('/api/') || request.url.startsWith('/ws')) {
        return reply.code(404).send({ code: 40400, message: 'Not found' })
      }
      
      // 1. 如果路径以 /m 开头，返回移动端入口
      if (request.url === '/m' || request.url.startsWith('/m/')) {
        return reply.sendFile('m.html')
      }

      // 2. 如果 User-Agent 是移动端且访问根路径，也返回移动端入口
      const ua = request.headers['user-agent'] || ''
      const isMobile = /android|iphone|ipod|blackberry|webos|windows phone|iemobile|opera mini|mobile/i.test(ua)
      if (request.url === '/' && isMobile) {
        return reply.sendFile('m.html')
      }

      // 3. 其他情况返回桌面端入口
      return reply.sendFile('index.html')
    })
  }

  return fastify
}
