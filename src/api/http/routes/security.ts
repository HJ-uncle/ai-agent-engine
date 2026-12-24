import type { FastifyInstance, FastifyRequest } from 'fastify'
import { success, fail, paginateArray } from '../response.js'
import { policyEngine, type PolicyRule, type SecurityMode, getDefaultSecurityMode, getSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { MANAGED_KEYS } from '../../../core/runtime-profile.js'
import { auditLogStore, type AuditCategory, type AuditDecision } from '../../../security/audit-log.js'
import {
  loadNetworkPolicy, saveNetworkPolicy, DEFAULT_NETWORK_POLICY, type NetworkPolicy,
} from '../../../security/network-policy.js'
import { requireRoles } from '../../../auth/guards.js'
import { canUseDesktopSessionFullAccess } from '../middleware.js'
import { workspaceManager } from '../../../workspace/index.js'
import { loadSourceChangeProtection, saveSourceChangeProtection } from '../../../security/source-change-policy.js'
import {
  GuardianConfigValidationError,
  loadGuardianConfig,
  saveGuardianConfig,
  type GuardianConfig,
} from '../../../security/guardian-config.js'

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'

export async function securityRoutes(fastify: FastifyInstance) {
  // ── Source change protection toggle (opt-in, default false) ──────────
  fastify.get('/security/source-change-protection', async (_request, reply) => {
    const enabled = await loadSourceChangeProtection()
    return reply.code(200).send(success({ enabled }))
  })

  fastify.put<{ Body: { enabled?: unknown } }>(
    '/security/source-change-protection',
    { preHandler: requireRoles('admin') },
    async (request, reply) => {
      if (typeof request.body?.enabled !== 'boolean') {
        return reply.code(200).send(fail(40001, 'enabled must be a boolean'))
      }
      const enabled = await saveSourceChangeProtection(request.body.enabled)
      return reply.code(200).send(success({ enabled }))
    },
  )

  // ── Guardian semantic auto-approval configuration ────────────────────
  fastify.get('/security/guardian', async (_request, reply) => {
    const config = await loadGuardianConfig()
    return reply.code(200).send(success(config))
  })

  fastify.put<{ Body: Partial<GuardianConfig> }>(
    '/security/guardian',
    { preHandler: requireRoles('admin') },
    async (request, reply) => {
      try {
        const actor = (request as any).authContext?.userId ?? 'api'
        const saved = await saveGuardianConfig(request.body ?? {}, {
          tenantId: getTenantId(request),
          actor,
        })
        return reply.code(200).send(success(saved))
      } catch (err) {
        if (err instanceof GuardianConfigValidationError) {
          return reply.code(400).send(fail(40001, err.message))
        }
        throw err
      }
    },
  )

  // ── Policy rules CRUD ────────────────────────────────────────────────
  fastify.get<{ Querystring: { current?: number; pageSize?: number } }>(
    '/security/policies',
    async (request, reply) => {
      const rules = await policyEngine.listRules()
      return reply.code(200).send(paginateArray(rules, request.query.current, request.query.pageSize))
    },
  )

  fastify.post<{ Body: PolicyRule }>('/security/policies', { preHandler: requireRoles('admin') }, async (request, reply) => {
    const rule = await policyEngine.upsertRule({ ...request.body, id: undefined })
    return reply.code(200).send(success(rule))
  })

  fastify.put<{ Params: { id: string }; Body: Partial<PolicyRule> }>(
    '/security/policies/:id',
    { preHandler: requireRoles('admin') }, async (request, reply) => {
      const id = parseInt(request.params.id, 10)
      if (isNaN(id)) return reply.code(200).send(fail(40001, `无效的 ID 格式: ${request.params.id}`))

      const rules = await policyEngine.listRules()
      const existing = rules.find((r) => r.id === id)
      if (!existing) return reply.code(200).send(fail(40400, `规则不存在: ${id}`))
      const merged: PolicyRule = { ...existing, ...request.body, id }
      const saved = await policyEngine.upsertRule(merged)
      return reply.code(200).send(success(saved))
    },
  )

  fastify.delete<{ Params: { id: string } }>('/security/policies/:id', { preHandler: requireRoles('admin') }, async (request, reply) => {
    const id = parseInt(request.params.id, 10)
    if (isNaN(id)) return reply.code(200).send(fail(40001, `无效的 ID 格式: ${request.params.id}`))

    await policyEngine.deleteRule(id)
    return reply.code(200).send(success({ deleted: true }))
  })

  fastify.post('/security/policies/reset', { preHandler: requireRoles('admin') }, async (_request, reply) => {
    await policyEngine.resetDefaults()
    return reply.code(200).send(success({ reset: true }))
  })

  // Explain a command against the exact execution policy without appending an audit event.
  // A session binding is authoritative; callers cannot use this endpoint to inspect
  // an arbitrary directory by supplying workspaceRoot directly.
  fastify.post<{ Body: { command: string; args?: string[]; sessionId?: string; securityMode?: SecurityMode; projectConfigMode?: 'trusted' | 'instructions-only' | 'disabled' } }>('/security/policy/check', async (request, reply) => {
    const body = request.body ?? {} as any
    if (typeof body.command !== 'string' || !body.command.trim()) return reply.code(200).send(fail(40001, 'command is required'))
    if (body.args !== undefined && (!Array.isArray(body.args) || body.args.some((value: unknown) => typeof value !== 'string'))) {
      return reply.code(200).send(fail(40001, 'args must be an array of strings'))
    }
    if (body.securityMode !== undefined && !(['safe', 'standard', 'full-access'] as const).includes(body.securityMode)) {
      return reply.code(200).send(fail(40001, 'securityMode is invalid'))
    }
    const tenantId = getTenantId(request)
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
    const binding = sessionId ? workspaceManager.bindingReadGuard({ tenantId, sessionId }) : undefined
    const result = await policyEngine.check({
      command: body.command,
      args: body.args ?? [],
      tenantId,
      ...(sessionId ? { sessionId } : {}),
      ...(binding ? { workspaceRoot: binding.snapshot.root } : {}),
      ...(body.securityMode ? { securityMode: body.securityMode } : {}),
      ...(body.projectConfigMode ? { projectConfigMode: body.projectConfigMode } : {}),
    })
    binding?.assertCurrent()
    return reply.code(200).send(success(result))
  })

  // ── Audit log ───────────────────────────────────────────────────────
  fastify.get<{
    Querystring: {
      current?: number; pageSize?: number
      category?: AuditCategory; decision?: AuditDecision; since?: number
    }
  }>('/security/audit-log', async (request, reply) => {
    const { current = 1, pageSize = 50, category, decision, since } = request.query
    const tenantId = getTenantId(request)
    const offset = (Number(current) - 1) * Number(pageSize)
    const { list, total } = await auditLogStore.query({
      tenantId, category, decision, since,
      limit: Number(pageSize), offset,
    })
    return reply.code(200).send({
      code: 200,
      message: 'ok',
      data: list,
      pagination: {
        current: Number(current),
        pageSize: Number(pageSize),
        total,
        totalPages: Math.ceil(total / Number(pageSize)),
      },
      timestamp: Date.now(),
    })
  })

  fastify.delete<{ Querystring: { days?: number } }>('/security/audit-log', { preHandler: requireRoles('admin', 'tenant-admin') }, async (request, reply) => {
    const days = Number(request.query.days ?? 30)
    if (!Number.isSafeInteger(days) || days < 1 || days > 36500) return reply.code(400).send(fail(40001, 'days 必须为 1–36500 的整数'))
    const auth = (request as FastifyRequest & { authContext?: { userId?: string; method?: string } }).authContext
    const removed = await auditLogStore.purgeOlderThan(days, {
      tenantId: getTenantId(request), actor: auth?.userId ?? `auth:${auth?.method ?? 'none'}`,
    })
    return reply.code(200).send(success({ removed, archived: removed, days }))
  })

  fastify.get<{ Querystring: { current?: number; pageSize?: number } }>('/security/audit-log/archives', async (request, reply) => {
    const current = Math.max(1, Number(request.query.current) || 1), pageSize = Math.min(500, Math.max(1, Number(request.query.pageSize) || 50))
    const { list, total } = await auditLogStore.listArchives(getTenantId(request), pageSize, (current - 1) * pageSize)
    return reply.code(200).send({ ...success(list), pagination: { current, pageSize, total, totalPages: Math.ceil(total / pageSize) } })
  })

  fastify.get<{ Params: { archiveId: string } }>('/security/audit-log/archives/:archiveId', async (request, reply) => {
    if (!/^[a-f0-9]{64}$/.test(request.params.archiveId)) return reply.code(404).send(fail(40400, '归档不存在'))
    const data = await auditLogStore.readArchive(getTenantId(request), request.params.archiveId)
    if (!data) return reply.code(404).send(fail(40400, '归档不存在'))
    return reply.type('application/gzip').header('Content-Disposition', `attachment; filename="audit-${request.params.archiveId}.jsonl.gz"`).send(data)
  })

  // ── Network policy ──────────────────────────────────────────────────
  fastify.get('/security/network-policy', async (_request, reply) => {
    const policy = await loadNetworkPolicy()
    return reply.code(200).send(success(policy))
  })

  fastify.put<{ Body: Partial<NetworkPolicy> }>('/security/network-policy', { preHandler: requireRoles('admin') }, async (request, reply) => {
    const body = request.body ?? {}
    const sanitizeDomains = (items: unknown, fallback: string[]): string[] =>
      Array.isArray(items)
        ? Array.from(new Set(items.map(item => String(item).trim().toLowerCase()).filter(Boolean)))
        : fallback
    const sanitizePorts = (items: unknown, fallback: number[]): number[] => {
      if (!Array.isArray(items)) return fallback
      const valid = Array.from(new Set(
        items.map(item => Number(item)).filter(p => Number.isInteger(p) && p >= 1 && p <= 65535),
      ))
      return valid.length > 0 ? valid : fallback
    }
    const existing = await loadNetworkPolicy()
    const policy: NetworkPolicy = {
      ...DEFAULT_NETWORK_POLICY,
      ...existing,
      ...body,
      allowedProtocols: Array.isArray(body.allowedProtocols) && body.allowedProtocols.length > 0
        ? body.allowedProtocols
        : existing.allowedProtocols,
      allowDomains: sanitizeDomains(body.allowDomains, existing.allowDomains),
      denyDomains: sanitizeDomains(body.denyDomains, existing.denyDomains),
      sandboxProxyEnabled: body.sandboxProxyEnabled !== undefined
        ? Boolean(body.sandboxProxyEnabled)
        : Boolean(existing.sandboxProxyEnabled),
      sandboxAllowedPorts: sanitizePorts(
        body.sandboxAllowedPorts,
        existing.sandboxAllowedPorts ?? DEFAULT_NETWORK_POLICY.sandboxAllowedPorts ?? [80, 443],
      ),
    }
    await saveNetworkPolicy(policy)
    return reply.code(200).send(success(policy))
  })

  fastify.post('/security/network-policy/reset', { preHandler: requireRoles('admin') }, async (_request, reply) => {
    await saveNetworkPolicy({ ...DEFAULT_NETWORK_POLICY })
    return reply.code(200).send(success(DEFAULT_NETWORK_POLICY))
  })

  // ── Security Mode (会话级) ─────────────────────────────────────────
  const VALID_MODES: SecurityMode[] = ['safe', 'standard', 'full-access']

  fastify.get<{ Querystring: { sessionId: string } }>('/security/mode', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId
    if (!sessionId) return reply.code(200).send(fail(40001, 'sessionId is required'))
    const mode = getSecurityMode(tenantId, sessionId)
    return reply.code(200).send(success({ sessionId, mode }))
  })

  fastify.put<{ Body: { sessionId: string; mode: SecurityMode } }>('/security/mode', { preHandler: requireRoles('admin', 'tenant-admin') }, async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, mode } = request.body ?? {} as any
    if (!sessionId) return reply.code(200).send(fail(40001, 'sessionId is required'))
    if (!mode || !VALID_MODES.includes(mode)) {
      return reply.code(200).send(fail(40001, `mode must be one of: ${VALID_MODES.join(', ')}`))
    }
    if (MANAGED_KEYS.has('DEFAULT_SECURITY_MODE')) {
      const managedMode = getDefaultSecurityMode()
      if (mode !== managedMode) {
        return reply.code(403).send(fail(40300, `安全模式已被托管配置锁定为 ${managedMode}，无法在运行期修改`))
      }
    }
    const auth = (request as FastifyRequest & { authContext?: { roles?: string[]; method?: string } }).authContext
    if (mode === 'full-access' && auth?.method !== 'none' && !auth?.roles?.includes('admin') && !canUseDesktopSessionFullAccess(request)) {
      return reply.code(403).send(fail(40300, '完全访问模式需要实例管理员授权'))
    }
    setSecurityMode(tenantId, sessionId, mode)
    await auditLogStore.append({
      tenantId,
      sessionId,
      category: 'cmd',
      target: 'security-mode-change',
      decision: 'allow',
      reason: `安全模式切换为: ${mode}`,
      details: { newMode: mode },
    })
    return reply.code(200).send(success({ sessionId, mode }))
  })
}
