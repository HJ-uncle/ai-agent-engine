import type { FastifyInstance } from 'fastify'
import { getMetrics } from '../../../observability/index.js'
import { success } from '../response.js'
import * as fs from 'fs'
import * as path from 'path'
import { getRuntimeIdentity } from '../../../runtime/identity.js'
import { prepareRuntimeEnvironment, resolveRuntimeLaunchConfig, runtimeFeatures, runtimeLaunchSummary } from '../../../core/runtime-profile.js'

export async function metricsRoutes(fastify: FastifyInstance) {
  fastify.get('/health', async (_request, reply) => {
    return reply.code(200).send(success({ status: 'ok', timestamp: new Date().toISOString(), runtime: runtimeFeatures({ ...process.env }) }))
  })

  // 引擎元信息：版本等只读描述。与 /health 同级（root 前缀 + 白名单），
  // 供远端客户端在连接后展示引擎版本
  fastify.get('/meta', async (_request, reply) => {
    // Keep this summary deliberately free of secrets and provider credentials.
    // It is the handshake used by CLI/Desktop to verify that every launcher is
    // running the same profile, storage split, and workspace binding contract.
    // Discovery must not apply startup defaults to a running server's history or database.
    const launch = resolveRuntimeLaunchConfig({ env: prepareRuntimeEnvironment() })
    return reply.code(200).send(success({
      ...getRuntimeIdentity(),
      // /meta is whitelisted for health checks and remote discovery; never
      // disclose local workspace/config/storage paths on that endpoint.
      launchContract: runtimeLaunchSummary(launch, { redactPaths: true }),
    }))
  })

  fastify.get('/metrics', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId
    const metrics = await getMetrics(tenantId)
    return reply.send(success(metrics))
  })

  // Serve openapi.json dynamically from docs/docs/openapi.json
  fastify.get('/openapi.json', async (_request, reply) => {
    try {
      const docsPath = path.resolve(process.cwd(), 'docs/docs/openapi.json')
      const content = await fs.promises.readFile(docsPath, 'utf-8')
      return reply.type('application/json').send(content)
    } catch (err) {
      return reply.code(404).send({ error: 'openapi.json not found' })
    }
  })
}
