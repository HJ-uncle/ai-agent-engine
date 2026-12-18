import type { FastifyInstance } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import { success, fail } from '../response.js'
import { workspaceManager } from '../../../workspace/index.js'
import {
  startIndexing,
  getIndexRunState,
  isIndexRunning,
} from '../../../tools/codegraph/index.js'
import { activateGraph, graphSyncStatus, setGraphEnabled, shutdownGraphs, syncGraphNow } from '../../../tools/codegraph/codegraph-sync-manager.js'
import { requiresReadonlyCodegraph } from '../../../tools/codegraph/codegraph-readonly.js'
import { projectDataPath } from '../../../core/project-storage.js'
import { workspaceContains } from '../../../tools/subagent/workspace-scope.js'
import { canonicalFilePathSync } from '../../../shared/file-version.js'
import { loadCodeGraph } from '../../../tools/codegraph/codegraph-module.js'

/**
 * 代码图路由：产品化「自带 codegraph」的引擎入口。
 * IDE 的「创建代码图索引」按钮与 Agent 工具共用同一条链路
 * （tools/codegraph/index-runner），终端用户无需接触 CLI。
 *
 * 目录解析：workspacePaths 是 chat 请求级参数、引擎不持久化，
 * 因此 IDE 必须把当前项目根（workspace.root）作为 path 传入；
 * 未传时退回会话绑定的默认工作区。
 */

/** 解析目标目录：优先客户端传入的项目根，退回会话默认工作区；校验存在且为目录 */
function resolveTarget(rawPath: string | undefined, sessionId: string | undefined, tenantId: string | undefined): { root?: string; error?: string } {
  let root: string | undefined
  if (rawPath && rawPath.trim()) {
    root = path.resolve(rawPath.trim())
  } else {
    try {
      root = workspaceManager.init({ tenantId, sessionId } as any)
    } catch (e: any) {
      return { error: `无法确定工作区: ${e?.message ?? e}` }
    }
  }
  if (!root) return { error: '无法确定目标目录' }
  try {
    if (!fs.statSync(root).isDirectory()) return { error: `不是目录: ${root}` }
  } catch {
    return { error: `目录不存在: ${root}` }
  }
  return { root }
}

function writableTarget(tenantId: string, sessionId?: string, raw?: string) {
  if (requiresReadonlyCodegraph() || typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('需要可写工作区会话')
  const ctx = { tenantId, sessionId }
  const guard = workspaceManager.bindingReadGuard(ctx)
  const root = canonicalFilePathSync(guard.snapshot.root)
  const assertCurrent = () => {
    guard.assertCurrent()
    if (raw !== undefined && (!path.isAbsolute(raw) || canonicalFilePathSync(raw) !== root)) throw new Error('目标不是绑定根目录')
    if (!fs.statSync(root).isDirectory()) throw new Error('无效目录')
    fs.accessSync(root, fs.constants.W_OK)
    for (const name of ['', 'codegraph.db', 'codegraph.db-wal', 'codegraph.db-shm', 'codegraph.db-journal']) {
      const target = projectDataPath(root, name)
      if (!workspaceContains(root, target)) throw new Error('索引超出工作区')
      if (fs.existsSync(target)) fs.accessSync(target, fs.constants.W_OK)
    }
  }
  assertCurrent()
  return { root, assertCurrent }
}

export async function codegraphRoutes(fastify: FastifyInstance) {
  fastify.addHook('onClose', async () => shutdownGraphs())
  fastify.post<{ Body: { path: string; sessionId?: string; owner: string } }>('/codegraph/activate', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const { path: raw, sessionId, owner } = request.body ?? {}
    if (typeof raw !== 'string' || typeof owner !== 'string' || !owner.trim() || owner.length > 128) return reply.send(fail(40000, '需要 path 和 owner'))
    const ownerKey = JSON.stringify([tenantId, owner])
    let root: string
    try {
      root = raw === '' ? '' : writableTarget(tenantId, sessionId, raw).root
    } catch {
      // 续租授权失效时立即撤销旧绑定，不等待租约到期。
      activateGraph('', ownerKey)
      return reply.send(fail(40300, '目标不是当前会话的可写工作区'))
    }
    const leaseRequired = activateGraph(root, ownerKey)
    return reply.send(success({ root, leaseRequired }))
  })
  for (const action of ['auto', 'sync'] as const) {
    fastify.post<{ Body: { path: string; sessionId: string; enabled?: boolean } }>(`/codegraph/${action}`, async (request, reply) => {
      const { path: raw, sessionId, enabled } = request.body ?? {}
      if (typeof raw !== 'string' || !raw.trim()) return reply.send(fail(40000, '需要工作区路径'))
      if (action === 'auto' && typeof enabled !== 'boolean') return reply.send(fail(40000, 'enabled 必须是布尔值'))
      let root: string
      try {
        root = writableTarget((request as any).authContext?.tenantId ?? 'default', sessionId, raw).root
      } catch {
        return reply.send(fail(40300, '目标不是当前会话的可写工作区'))
      }
      try {
        if (action === 'sync') return reply.send(success(await syncGraphNow(root)))
        await setGraphEnabled(root, enabled!)
        return reply.send(success({ enabled }))
      } catch (error) {
        return reply.send(fail(50000, error instanceof Error ? error.message : '代码图操作失败'))
      }
    })
  }

  // 索引状态：是否已初始化 + 当前进度/最近一次任务结果 + 统计
  fastify.get<{ Querystring: { sessionId?: string; path?: string } }>('/codegraph/status', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId
    const t = resolveTarget(request.query.path, request.query.sessionId, tenantId)
    if (t.error) return reply.code(200).send(fail(40000, t.error))
    const root = t.root!

    let CodeGraph
    try {
      CodeGraph = await loadCodeGraph()
    } catch (e: any) {
      return reply.code(200).send(success({ root, initialized: false, sync: graphSyncStatus(root), run: getIndexRunState(), error: e?.message }))
    }

    const initialized = CodeGraph.isInitialized(root)
    let stats: unknown
    if (initialized && !isIndexRunning()) {
      try {
        const cg = CodeGraph.openSync(root)
        try {
          stats = cg.getStats()
        } finally {
          cg.close()
        }
      } catch { /* 统计失败不影响状态返回 */ }
    }
    return reply.code(200).send(success({
      root,
      initialized,
      sync: graphSyncStatus(root),
      indexing: isIndexRunning(),
      run: getIndexRunState(),
      stats,
    }))
  })

  // 触发建索引（异步执行，进度用 GET /codegraph/status 轮询）。
  // force=true 时删库重建（recreate 后重新索引），用于设置页的「重建索引」
  fastify.post<{ Body: { sessionId?: string; path?: string; force?: boolean } }>('/codegraph/index', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId
    const { path: rawPath, sessionId, force } = request.body ?? ({} as any)
    let target
    try { target = writableTarget(tenantId ?? 'default', sessionId, rawPath) }
    catch { return reply.send(fail(40300, '目标不是当前会话的可写工作区')) }
    const { root, assertCurrent } = target
    const r = await startIndexing(root, { rebuild: force === true, assertCurrent })
    if (!r.started) {
      if (r.alreadyRunning) {
        return reply.code(200).send(success({ started: false, alreadyRunning: true, run: getIndexRunState() }))
      }
      if (r.alreadyInitialized) {
        return reply.code(200).send(success({ started: false, alreadyInitialized: true, root }))
      }
      return reply.code(200).send(fail(50000, r.error ?? '无法创建索引'))
    }
    return reply.code(200).send(success({ started: true, root, rebuild: force === true }))
  })

  // 只读按需符号定义搜索：仅查询已有索引，未建索引时直接返回 indexed=false，不触发建索引。
  fastify.get<{ Querystring: { sessionId?: string; path?: string; query?: string; limit?: string } }>('/codegraph/search', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId
    const { path: rawPath, sessionId, query: rawQuery, limit: rawLimit } = request.query
    const query = rawQuery?.trim() ?? ''
    if (!query) return reply.code(200).send(success({ indexed: false, items: [] }))
    const t = resolveTarget(rawPath, sessionId, tenantId)
    if (t.error) return reply.code(200).send(fail(40000, t.error))
    const root = t.root!
    const limit = Math.max(1, Math.min(30, Number(rawLimit) || 12))
    try {
      const mod = await loadCodeGraph()
      if (!mod || !mod.isInitialized(root)) {
        return reply.code(200).send(success({ indexed: false, items: [] }))
      }
      const cg = mod.openSync(root)
      try {
        const results = cg.searchNodes(query, { limit })
        const items = results.map(item => ({
          name: item.node.name,
          kind: item.node.kind,
          filePath: item.node.filePath,
          startLine: item.node.startLine ?? 1,
          endLine: item.node.endLine ?? item.node.startLine ?? 1,
          signature: item.node.signature ?? null
        }))
        return reply.code(200).send(success({ indexed: true, root, items }))
      } finally {
        cg.close()
      }
    } catch {
      return reply.code(200).send(success({ indexed: false, items: [] }))
    }
  })
}
