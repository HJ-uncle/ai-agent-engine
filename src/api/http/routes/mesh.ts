import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  MeshError,
  meshService,
  type DeviceClass,
  type MeshLocalEvent,
  type MeshNodeRole,
  type MeshSyncDirection,
  type MeshWorkspaceSyncMode,
  type PeerTrustLevel,
} from '../../../mesh/index.js'
import { fail, success } from '../response.js'

const getTenantId = (req: FastifyRequest): string => (req as any).authContext?.tenantId ?? 'default'

function mapError(reply: FastifyReply, error: unknown) {
  if (error instanceof MeshError) {
    const codeMap: Record<string, number> = {
      MESH_DISABLED: 40010,
      INVALID_INPUT: 40011,
      PEER_NOT_FOUND: 40410,
      PEER_UNREACHABLE: 50310,
      PAIRING_CLOSED: 40310,
      PAIRING_INVALID: 40110,
      PAIRING_LOCKED: 42910,
      UNAUTHORIZED: 40111,
      FORBIDDEN_TRUST_LEVEL: 40311,
      REPLAY_DETECTED: 40112,
      SYNC_FAILED: 50010,
      LEASE_CONFLICT: 40910,
      LEASE_NOT_FOUND: 40411,
      DISPATCH_NOT_FOUND: 40412,
      DISPATCH_FAILED: 50011,
      APPROVAL_NOT_FOUND: 40413,
      TRANSFER_INVALID: 40012,
      WAKEUP_FAILED: 50210,
      RELAY_UNAVAILABLE: 50311,
    }
    return reply.code(error.statusCode).send(
      fail(codeMap[error.code] ?? 40000, error.message, { errorCode: error.code, ...(error.details ?? {}) }),
    )
  }
  return reply.code(500).send(fail(50000, error instanceof Error ? error.message : String(error)))
}

export async function meshLocalRoutes(fastify: FastifyInstance): Promise<void> {
  const activeSseCleanups = new Set<() => void>()
  fastify.addHook('onClose', async () => {
    for (const cleanup of Array.from(activeSseCleanups)) cleanup()
  })

  // GET /api/v1/mesh/local/events (SSE real-time state push for desktop/web clients)
  fastify.get('/mesh/local/events', async (req, reply) => {
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    let closed = false
    const send = (event: MeshLocalEvent) => {
      if (closed || res.writableEnded) return
      try {
        // Omit `id:` so desktop EngineHost SSE parser forwards payloads directly without chat cursor checks.
        res.write(`event: mesh\ndata: ${JSON.stringify(event)}\n\n`)
      } catch {
        cleanup()
      }
    }

    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return
      try {
        res.write(': ping\n\n')
      } catch {
        cleanup()
      }
    }, 20_000)
    heartbeat.unref?.()

    const unsubscribe = meshService.subscribeEvents(send)
    const cleanup = () => {
      if (closed) return
      closed = true
      activeSseCleanups.delete(cleanup)
      clearInterval(heartbeat)
      unsubscribe()
      try {
        if (!res.writableEnded) res.end()
      } catch {
        /* ignore */
      }
    }
    activeSseCleanups.add(cleanup)
    req.raw.on('close', cleanup)
    res.on('close', cleanup)

    // Immediately push current authoritative snapshot so UI synchronizes on connect.
    send({
      kind: 'snapshot',
      timestamp: Date.now(),
      status: meshService.getStatus(),
      trusted: meshService.listPeers(),
      discovered: meshService.listDiscoveredPeers(),
    })
  })

  // GET /api/v1/mesh/local/status
  fastify.get('/mesh/local/status', async (_req, reply) => {
    try {
      return reply.send(success(meshService.getStatus()))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/config
  fastify.post('/mesh/local/config', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Partial<{
        enabled: boolean
        role: MeshNodeRole
        displayName: string
        deviceClass: DeviceClass
        listenHost: string
        listenPort: number
        mdnsEnabled: boolean
        tags: string[]
        defaultTrustLevel: PeerTrustLevel
        relayUrl: string
        relayEnabled: boolean
        maxBandwidthBps: number
      }>
      const status = await meshService.configure(body)
      return reply.send(success(status))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/pairing/open
  fastify.post('/mesh/local/pairing/open', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { trustLevel?: PeerTrustLevel }
      const ticket = meshService.openPairing(body.trustLevel)
      return reply.send(success(ticket))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/pairing/close
  fastify.post('/mesh/local/pairing/close', async (_req, reply) => {
    try {
      meshService.closePairing()
      return reply.send(success({ closed: true }))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/pair
  fastify.post('/mesh/local/pair', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        endpoint?: string
        pairUrl?: string
        code?: string
        trustLevel?: PeerTrustLevel
      }
      const peer = await meshService.pairWithPeer(body)
      return reply.send(success(peer))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // GET /api/v1/mesh/local/peers
  fastify.get('/mesh/local/peers', async (_req, reply) => {
    try {
      return reply.send(success({
        trusted: meshService.listPeers(),
        discovered: meshService.listDiscoveredPeers(),
      }))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // PATCH /api/v1/mesh/local/peers/:nodeId/trust
  fastify.patch<{ Params: { nodeId: string } }>('/mesh/local/peers/:nodeId/trust', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { trustLevel?: PeerTrustLevel }
      if (body.trustLevel !== 'view' && body.trustLevel !== 'sync' && body.trustLevel !== 'dispatch') {
        throw new MeshError('INVALID_INPUT', 'trustLevel 必须为 view、sync 或 dispatch。', 400)
      }
      const peer = meshService.updatePeerTrust(req.params.nodeId, body.trustLevel)
      return reply.send(success(peer))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // DELETE /api/v1/mesh/local/peers/:nodeId
  fastify.delete<{ Params: { nodeId: string } }>('/mesh/local/peers/:nodeId', async (req, reply) => {
    try {
      const removed = meshService.removePeer(req.params.nodeId)
      return reply.send(success({ removed, nodeId: req.params.nodeId }))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/peers/:nodeId/probe
  fastify.post<{ Params: { nodeId: string } }>('/mesh/local/peers/:nodeId/probe', async (req, reply) => {
    try {
      const probe = await meshService.probePeer(req.params.nodeId)
      return reply.send(success(probe))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/peers/:nodeId/catalog-diff
  fastify.post<{ Params: { nodeId: string } }>('/mesh/local/peers/:nodeId/catalog-diff', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { knownProjectPaths?: string[] }
      const diff = await meshService.diffPeerCatalog(
        req.params.nodeId,
        getTenantId(req),
        Array.isArray(body.knownProjectPaths) ? body.knownProjectPaths : [],
      )
      return reply.send(success(diff))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/sync
  fastify.post('/mesh/local/sync', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        peerNodeId?: string
        sessionIds?: string[]
        direction?: MeshSyncDirection
        workspaceMode?: MeshWorkspaceSyncMode
        targetWorkspaceDir?: string
        overwriteWorkspace?: boolean
        asCopy?: boolean
        knownProjectPaths?: string[]
        clientMetaBySession?: Record<string, Record<string, unknown>>
      }
      if (!body.peerNodeId || !Array.isArray(body.sessionIds) || body.sessionIds.length === 0) {
        throw new MeshError('INVALID_INPUT', '请指定 peerNodeId 与至少一个 sessionId。', 400)
      }
      const direction: MeshSyncDirection = body.direction === 'push' ? 'push' : 'pull'
      const workspaceMode: MeshWorkspaceSyncMode =
        body.workspaceMode === 'full' || body.workspaceMode === 'delta' ? body.workspaceMode : 'none'

      const result = await meshService.syncWithPeer(getTenantId(req), {
        peerNodeId: body.peerNodeId,
        sessionIds: body.sessionIds,
        direction,
        workspaceMode,
        targetWorkspaceDir: body.targetWorkspaceDir,
        overwriteWorkspace: body.overwriteWorkspace,
        asCopy: body.asCopy,
        knownProjectPaths: body.knownProjectPaths,
        clientMetaBySession: body.clientMetaBySession,
      })
      return reply.send(success(result))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // ===================== Phase 3B Local Control Routes =====================

  // GET /api/v1/mesh/local/leases
  fastify.get('/mesh/local/leases', async (_req, reply) => {
    try {
      return reply.send(success(meshService.listLeases()))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/schedule
  fastify.post('/mesh/local/schedule', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
      const result = await meshService.schedulePeer(body as any)
      return reply.send(success(result))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/handoff
  fastify.post('/mesh/local/handoff', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
      if (typeof body.peerNodeId !== 'string' || typeof body.sessionId !== 'string') {
        throw new MeshError('INVALID_INPUT', '请提供 peerNodeId 与 sessionId。', 400)
      }
      const result = await meshService.handoffSession(getTenantId(req), {
        peerNodeId: body.peerNodeId,
        sessionId: body.sessionId,
        workspaceMode: body.workspaceMode === 'full' || body.workspaceMode === 'delta' ? body.workspaceMode : 'none',
        targetWorkspaceDir: typeof body.targetWorkspaceDir === 'string' ? body.targetWorkspaceDir : undefined,
        overwriteWorkspace: Boolean(body.overwriteWorkspace),
        continuePrompt: typeof body.continuePrompt === 'string' ? body.continuePrompt : undefined,
        forceLease: Boolean(body.forceLease),
        knownProjectPaths: Array.isArray(body.knownProjectPaths) ? body.knownProjectPaths as string[] : undefined,
      })
      return reply.send(success(result))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/dispatch
  fastify.post('/mesh/local/dispatch', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
      if (typeof body.sessionId !== 'string' || typeof body.prompt !== 'string' || !body.prompt.trim()) {
        throw new MeshError('INVALID_INPUT', '请提供 sessionId 与任务提示 prompt。', 400)
      }
      const result = await meshService.dispatchRemoteTask(getTenantId(req), {
        peerNodeId: typeof body.peerNodeId === 'string' ? body.peerNodeId : undefined,
        constraints: body.constraints && typeof body.constraints === 'object' ? body.constraints as any : undefined,
        kind: body.kind === 'session-handoff' || body.kind === 'remote-turn' || body.kind === 'subagent-offload'
          ? body.kind
          : 'subagent-offload',
        sessionId: body.sessionId,
        prompt: body.prompt,
        agentRole: typeof body.agentRole === 'string' ? body.agentRole : undefined,
        workspaceMode: body.workspaceMode === 'full' || body.workspaceMode === 'delta' ? body.workspaceMode : 'none',
        targetWorkspaceDir: typeof body.targetWorkspaceDir === 'string' ? body.targetWorkspaceDir : undefined,
        enqueueIfOffline: Boolean(body.enqueueIfOffline),
        wakeIfOffline: Boolean(body.wakeIfOffline),
        knownProjectPaths: Array.isArray(body.knownProjectPaths) ? body.knownProjectPaths as string[] : undefined,
      })
      return reply.send(success(result))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // GET /api/v1/mesh/local/dispatch
  fastify.get('/mesh/local/dispatch', async (_req, reply) => {
    try {
      return reply.send(success(meshService.listDispatchRuns()))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // GET /api/v1/mesh/local/dispatch/:runId/events
  fastify.get<{ Params: { runId: string } }>('/mesh/local/dispatch/:runId/events', async (req, reply) => {
    try {
      const query = (req.query ?? {}) as { afterSeq?: string }
      const afterSeq = Number(query.afterSeq ?? 0) || 0
      const run = meshService.getDispatchRun(req.params.runId)
      if (!run) throw new MeshError('DISPATCH_NOT_FOUND', `未找到远程任务 ${req.params.runId}。`, 404)
      return reply.send(success({ run, events: meshService.getDispatchEvents(req.params.runId, afterSeq) }))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/dispatch/:runId/approve
  fastify.post<{ Params: { runId: string } }>('/mesh/local/dispatch/:runId/approve', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        approvalId?: string
        approved?: boolean
        reason?: string
      }
      if (!body.approvalId || typeof body.approved !== 'boolean') {
        throw new MeshError('INVALID_INPUT', '请提供 approvalId 与 approved 布尔值。', 400)
      }
      const res = await meshService.respondRemoteApproval({
        runId: req.params.runId,
        approvalId: body.approvalId,
        approved: body.approved,
        reason: body.reason,
      })
      return reply.send(success(res))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/dispatch/:runId/cancel
  fastify.post<{ Params: { runId: string } }>('/mesh/local/dispatch/:runId/cancel', async (req, reply) => {
    try {
      const res = await meshService.cancelRemoteRun(req.params.runId)
      return reply.send(success(res))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // ===================== Phase 3C Local Control Routes =====================

  // GET /api/v1/mesh/local/relay
  fastify.get('/mesh/local/relay', async (_req, reply) => {
    try {
      return reply.send(success(meshService.getRelayStatus()))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/relay
  fastify.post('/mesh/local/relay', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { enabled?: boolean; url?: string }
      const status = await meshService.configureRelay({
        enabled: Boolean(body.enabled),
        url: typeof body.url === 'string' ? body.url : undefined,
      })
      return reply.send(success(status))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // GET /api/v1/mesh/local/queue
  fastify.get('/mesh/local/queue', async (req, reply) => {
    try {
      const query = (req.query ?? {}) as { peerNodeId?: string }
      return reply.send(success(meshService.listOfflineQueue(query.peerNodeId)))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/queue/drain
  fastify.post('/mesh/local/queue/drain', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { peerNodeId?: string; forceImmediate?: boolean }
      const stats = await meshService.drainOfflineQueue(getTenantId(req), body.peerNodeId, Boolean(body.forceImmediate))
      return reply.send(success(stats))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // DELETE /api/v1/mesh/local/queue/:taskId
  fastify.delete<{ Params: { taskId: string } }>('/mesh/local/queue/:taskId', async (req, reply) => {
    try {
      const cancelled = meshService.cancelOfflineTask(req.params.taskId)
      return reply.send(success({ cancelled, taskId: req.params.taskId }))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // PATCH /api/v1/mesh/local/peers/:nodeId/wakeup
  fastify.patch<{ Params: { nodeId: string } }>('/mesh/local/peers/:nodeId/wakeup', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
      const updated = meshService.updatePeerWakeup(req.params.nodeId, body as any)
      return reply.send(success(updated))
    } catch (error) {
      return mapError(reply, error)
    }
  })

  // POST /api/v1/mesh/local/peers/:nodeId/wake
  fastify.post<{ Params: { nodeId: string } }>('/mesh/local/peers/:nodeId/wake', async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { waitOnlineMs?: number }
      const res = await meshService.wakePeer(req.params.nodeId, typeof body.waitOnlineMs === 'number' ? body.waitOnlineMs : 0)
      return reply.send(success(res))
    } catch (error) {
      return mapError(reply, error)
    }
  })
}
