import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { getOrCreateNodeIdentity, type NodeIdentity } from '../portability/node-identity.js'
import { exportSessionBundle, importSessionBundle } from '../portability/index.js'
import { workspaceManager } from '../workspace/index.js'
import { createMeshAuthHeader, MeshAuthVerifier } from './auth.js'
import {
  buildLocalSessionCatalog,
  buildLocalSessionCatalogForPeer,
  collectLocalGitRemotes,
  diffSessionCatalogs,
  resolveLocalSessionTenantId,
  resolvePeerImportTenantId,
} from './catalog.js'
import { LanMulticastDiscovery, listLocalLanIPv4Addresses } from './mdns-discovery.js'
import {
  buildHandshakeRequest,
  PairingManager,
  parsePairUrl,
  verifyHandshakeResponse,
  type PairingHandshakeRequest,
  type PairingHandshakeResponse,
} from './pairing.js'
import { MeshPeerStore } from './peer-store.js'
import { ExecutionLeaseManager } from './lease.js'
import { scorePeerCandidates } from './scheduler.js'
import { MeshDispatchManager, type MeshTaskExecutor } from './dispatch.js'
import { ChunkedTransferStore, DEFAULT_CHUNK_SIZE, sendChunkedBufferWithResume } from './chunked-transfer.js'
import { OfflineQueueStore } from './offline-queue.js'
import { triggerPeerWakeup } from './wakeup.js'
import { MeshRelayClient, type RelayTunnelRequest, type RelayTunnelResponse } from './relay.js'
import {
  applyWorkspaceDeltaArchive,
  buildWorkspaceFileManifest,
  computeWorkspaceDeltaPlan,
  packWorkspaceDeltaFiles,
} from './workspace-delta.js'
import {
  MeshError,
  type CatalogDiffSummary,
  type ChunkedTransferResult,
  type ChunkedTransferSession,
  type DeviceClass,
  type DiscoveredPeerRecord,
  type DiscoveryTransport,
  type ExecutionLeaseRecord,
  type MeshApprovalRequest,
  type MeshConfig,
  type MeshDispatchEvent,
  type MeshDispatchRunRecord,
  type MeshHandoffOptions,
  type MeshHandoffResult,
  type MeshLocalEvent,
  type MeshNodeRole,
  type MeshRemoteDispatchOptions,
  type MeshScheduleResult,
  type MeshSessionCatalogItem,
  type MeshStatusSnapshot,
  type MeshSyncBatchResult,
  type MeshSyncItemResult,
  type MeshSyncOptions,
  type NodeCapabilityProfile,
  type OfflineQueueTask,
  type PairingTicket,
  type PeerTrustLevel,
  type PeerWakeupConfig,
  type PeerWakeupResult,
  type RelayStatusSnapshot,
  type ScheduleConstraints,
  type TrustedPeerRecord,
  type WorkspaceDeltaFileEntry,
} from './types.js'

const ENGINE_VERSION = process.env.npm_package_version ?? '2.2.5'
const PEER_REQUEST_TIMEOUT_MS = 30_000
const PEER_FAST_TIMEOUT_MS = 5_000

export interface MeshServiceOptions {
  globalDir?: string
  discovery?: DiscoveryTransport
  /** Disable UDP multicast in isolated tests unless explicitly enabled */
  disableMulticast?: boolean
}

function mapMeshError(reply: FastifyReply, error: unknown) {
  if (error instanceof MeshError) {
    return reply.code(error.statusCode).send({
      code: error.statusCode,
      errorCode: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    })
  }
  const msg = error instanceof Error ? error.message : String(error)
  return reply.code(500).send({ code: 500, errorCode: 'SYNC_FAILED', message: msg })
}

function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MeshError('INVALID_INPUT', '仅支持 http:// 或 https:// 节点地址。', 400)
  }
  if (parsed.username || parsed.password) {
    throw new MeshError('INVALID_INPUT', '节点地址中不能包含账号密码。', 400)
  }
  return `${parsed.protocol}//${parsed.host}`
}

export class MeshService {
  private readonly globalDir?: string
  private readonly store: MeshPeerStore
  private readonly verifier = new MeshAuthVerifier()
  private readonly pairing = new PairingManager()
  private readonly discovery: DiscoveryTransport
  private readonly disableMulticast: boolean
  private readonly leases = new ExecutionLeaseManager()
  private readonly dispatcher = new MeshDispatchManager()
  private readonly transfers: ChunkedTransferStore
  private readonly queue: OfflineQueueStore
  private readonly relay: MeshRelayClient
  private readonly mirrorPollers = new Map<string, NodeJS.Timeout>()
  private readonly eventListeners = new Set<(event: MeshLocalEvent) => void>()
  private readonly remoteTenantByPeerSession = new Map<string, string>()
  private localEngineTarget: { host: string; port: number; instanceToken?: string } | null = null

  private server: FastifyInstance | null = null
  private boundPort = 0
  private running = false

  constructor(options: MeshServiceOptions = {}) {
    this.globalDir = options.globalDir
    this.store = new MeshPeerStore(options.globalDir)
    this.transfers = new ChunkedTransferStore(options.globalDir)
    this.queue = new OfflineQueueStore(options.globalDir)
    this.disableMulticast = Boolean(options.disableMulticast)
    this.discovery = options.discovery ?? new LanMulticastDiscovery({
      isPaired: (nodeId) => this.store.getPeer(nodeId) !== null,
      onChange: () => {
        this.emitEvent({
          kind: 'discovery_changed',
          timestamp: Date.now(),
          discovered: this.listDiscoveredPeers(),
        })
      },
    })
    this.relay = new MeshRelayClient({
      getIdentity: () => this.getIdentity(),
      resolvePeerPublicKey: (nodeId) => this.store.getPeer(nodeId)?.publicKey ?? null,
      onTunnelRequest: (_fromNodeId, req) => this.handleRelayTunnelRequest(req),
      onPeerOnline: (nodeId) => {
        if (this.queue.list({ peerNodeId: nodeId, onlyPending: true }).length > 0) {
          void this.drainOfflineQueue('default', nodeId, true).catch(() => { /* ignore */ })
        }
      },
    })
  }

  setTaskExecutor(executor: MeshTaskExecutor): void {
    this.dispatcher.setExecutor(executor)
  }

  /**
   * Inject the local main engine loopback endpoint and in-memory instance token so
   * authorized paired clients can transparently bridge HTTP/SSE/WS requests through
   * this host's Ed25519-authenticated Mesh port without exposing the main engine to LAN.
   */
  setLocalEngineTarget(target: { baseUrl: string; instanceToken?: string } | null): void {
    if (!target?.baseUrl) {
      this.localEngineTarget = null
      return
    }
    try {
      const parsed = new URL(target.baseUrl)
      const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return
      const host = parsed.hostname === '0.0.0.0' || parsed.hostname === '::' || parsed.hostname === '[::]'
        ? '127.0.0.1'
        : parsed.hostname.replace(/^\[|\]$/g, '')
      this.localEngineTarget = {
        host,
        port,
        ...(target.instanceToken ? { instanceToken: target.instanceToken } : {}),
      }
    } catch {
      this.localEngineTarget = null
    }
  }

  subscribeEvents(listener: (event: MeshLocalEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  private emitEvent(event: MeshLocalEvent): void {
    if (this.eventListeners.size === 0) return
    for (const listener of this.eventListeners) {
      try {
        listener(event)
      } catch {
        /* isolate listener failures */
      }
    }
  }

  getIdentity(): NodeIdentity {
    return getOrCreateNodeIdentity(this.globalDir)
  }

  getConfig(): MeshConfig {
    return this.store.readConfig()
  }

  getEndpoints(): string[] {
    if (!this.running || this.boundPort <= 0) return []
    const cfg = this.store.readConfig()
    if (cfg.listenHost !== '0.0.0.0' && cfg.listenHost !== '::') {
      return [`http://${cfg.listenHost}:${this.boundPort}`]
    }
    const lanIps = listLocalLanIPv4Addresses()
    if (lanIps.length > 0) {
      return lanIps.map(ip => `http://${ip}:${this.boundPort}`)
    }
    return [`http://127.0.0.1:${this.boundPort}`]
  }

  getStatus(): MeshStatusSnapshot {
    const cfg = this.store.readConfig()
    const id = this.getIdentity()
    return {
      enabled: cfg.enabled,
      running: this.running,
      role: cfg.role,
      engineProxyAvailable: Boolean(this.localEngineTarget && cfg.role === 'host'),
      nodeId: id.nodeId,
      displayName: cfg.displayName,
      deviceClass: cfg.deviceClass,
      publicKeyFingerprint: id.publicKeyFingerprint,
      listenHost: cfg.listenHost,
      listenPort: this.running ? this.boundPort : cfg.listenPort,
      endpoints: this.getEndpoints(),
      mdnsEnabled: cfg.mdnsEnabled,
      mdnsActive: this.discovery.isActive(),
      tags: cfg.tags,
      defaultTrustLevel: cfg.defaultTrustLevel,
      activePairingTicket: this.pairing.getActiveTicket(),
      trustedPeerCount: this.store.listPeers().length,
      discoveredPeerCount: this.listDiscoveredPeers().length,
      activeLeasesCount: this.leases.list().length,
      verifiedDispatch: true,
      activeDispatchCount: this.dispatcher.getActiveRunCount(),
      relayConnected: this.relay.getStatus().connected,
      relayUrl: cfg.relayUrl,
      queuedTaskCount: this.queue.countPending(),
    }
  }

  async initializeFromSavedConfig(): Promise<void> {
    const cfg = this.store.readConfig()
    if (cfg.enabled) {
      await this.start()
    }
  }

  async configure(patch: Partial<Omit<MeshConfig, 'version'>>): Promise<MeshStatusSnapshot> {
    const prev = this.store.readConfig()
    const next = this.store.updateConfig(patch)
    const listenChanged = prev.listenHost !== next.listenHost || prev.listenPort !== next.listenPort

    if (!next.enabled) {
      await this.stop()
      const status = this.getStatus()
      this.emitEvent({ kind: 'status_changed', timestamp: Date.now(), status })
      return status
    }

    if (next.role === 'client' && this.pairing.isOpen()) {
      this.pairing.closePairing()
    }

    if (!this.running || listenChanged) {
      await this.stop()
      await this.start()
    } else {
      await this.syncDiscoveryState()
      await this.syncRelayState()
    }
    const status = this.getStatus()
    this.emitEvent({ kind: 'status_changed', timestamp: Date.now(), status })
    return status
  }

  async start(): Promise<MeshStatusSnapshot> {
    if (this.running) return this.getStatus()
    const cfg = this.store.readConfig()

    const app = Fastify({
      logger: false,
      bodyLimit: 512 * 1024 * 1024, // Support large session bundles on LAN
    })

    // Allow raw application/octet-stream payloads for zero-overhead bundle & delta transfer
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body)
    })

    this.registerPeerServerRoutes(app)
    this.attachEngineProxyWebSocketUpgrade(app)

    await app.listen({ host: cfg.listenHost, port: cfg.listenPort })
    const address = app.server.address()
    this.boundPort = typeof address === 'object' && address ? address.port : cfg.listenPort
    this.server = app
    this.running = true

    await this.syncDiscoveryState()
    await this.syncRelayState()
    return this.getStatus()
  }

  async stop(): Promise<void> {
    this.pairing.closePairing()
    for (const timer of this.mirrorPollers.values()) clearInterval(timer)
    this.mirrorPollers.clear()
    this.relay.disconnect()
    await this.discovery.stop().catch(() => { /* ignore */ })
    const srv = this.server
    this.server = null
    this.running = false
    this.boundPort = 0
    if (srv) {
      await srv.close().catch(() => { /* ignore */ })
    }
  }

  openPairing(trustLevel?: PeerTrustLevel): PairingTicket {
    if (!this.running) {
      throw new MeshError('MESH_DISABLED', '请先开启「设备协同」后再生成配对码。', 400)
    }
    const cfg = this.store.readConfig()
    if (cfg.role === 'client') {
      throw new MeshError('INVALID_INPUT', '当前为连接端模式，如需被其他设备连接，请先切换为「共享本机（主机）」模式。', 400)
    }
    const id = this.getIdentity()
    const endpoints = this.getEndpoints()
    const primaryEndpoint = endpoints[0] ?? `http://127.0.0.1:${this.boundPort}`
    const ticket = this.pairing.openPairing({
      nodeId: id.nodeId,
      displayName: cfg.displayName,
      deviceClass: cfg.deviceClass,
      publicKeyFingerprint: id.publicKeyFingerprint,
      endpoint: primaryEndpoint,
      trustLevel: trustLevel ?? cfg.defaultTrustLevel,
    })
    this.updateDiscoveryAnnouncement()
    this.emitEvent({ kind: 'pairing_changed', timestamp: Date.now(), status: this.getStatus() })
    return ticket
  }

  closePairing(): void {
    this.pairing.closePairing()
    this.updateDiscoveryAnnouncement()
    this.emitEvent({ kind: 'pairing_changed', timestamp: Date.now(), status: this.getStatus() })
  }

  listPeers(): TrustedPeerRecord[] {
    const discoveredById = new Map(this.discovery.getDiscovered().map(d => [d.nodeId, d]))
    return this.store.listPeers().map(peer => {
      const live = discoveredById.get(peer.nodeId)
      if (!live) return peer
      // Keep verified endpoints[0] intact unless the same host changed ephemeral port;
      // append newly discovered addresses as fallback instead of overwriting primary endpoint.
      let mergedEndpoints: string[]
      if (peer.endpoints.length === 0) {
        mergedEndpoints = [live.endpoint]
      } else {
        const replaced = peer.endpoints.map(ep => {
          try {
            const parsed = new URL(ep)
            if (parsed.hostname.toLowerCase() === live.host.toLowerCase() && ep !== live.endpoint) {
              return live.endpoint
            }
          } catch {
            /* ignore */
          }
          return ep
        })
        mergedEndpoints = Array.from(new Set([...replaced, live.endpoint]))
      }
      return {
        ...peer,
        endpoints: mergedEndpoints,
        lastSeenAt: Math.max(peer.lastSeenAt, live.lastSeenAt),
      }
    })
  }

  listDiscoveredPeers(): DiscoveredPeerRecord[] {
    return this.discovery.getDiscovered()
  }

  updatePeerTrust(nodeId: string, trustLevel: PeerTrustLevel): TrustedPeerRecord {
    const updated = this.store.updatePeerTrust(nodeId, trustLevel)
    if (!updated) {
      throw new MeshError('PEER_NOT_FOUND', `未找到已配对设备：${nodeId}`, 404)
    }
    this.emitEvent({
      kind: 'peer_updated',
      timestamp: Date.now(),
      peer: updated,
      peerNodeId: updated.nodeId,
      peerDisplayName: updated.displayName,
      trusted: this.listPeers(),
    })
    return updated
  }

  updatePeerWakeup(nodeId: string, wakeup: PeerWakeupConfig): TrustedPeerRecord {
    const updated = this.store.updatePeerWakeup(nodeId, wakeup)
    if (!updated) {
      throw new MeshError('PEER_NOT_FOUND', `未找到已配对设备：${nodeId}`, 404)
    }
    return updated
  }

  async wakePeer(nodeId: string, waitOnlineMs = 0): Promise<PeerWakeupResult> {
    const peer = this.requirePeer(nodeId)
    const result = await triggerPeerWakeup({
      peerNodeId: peer.nodeId,
      peerDisplayName: peer.displayName,
      wakeup: peer.wakeup,
    })
    if (waitOnlineMs > 0) {
      const deadline = Date.now() + Math.min(30_000, waitOnlineMs)
      while (Date.now() < deadline) {
        const probe = await this.probePeer(nodeId)
        if (probe.online) {
          result.onlineAfterWake = true
          break
        }
        await new Promise(r => setTimeout(r, 800))
      }
      if (result.onlineAfterWake === undefined) result.onlineAfterWake = false
    }
    return result
  }

  removePeer(nodeId: string): boolean {
    const existing = this.listPeers().find(p => p.nodeId === nodeId) ?? null
    const removed = this.store.removePeer(nodeId)
    if (removed) {
      for (const key of this.remoteTenantByPeerSession.keys()) {
        if (key.startsWith(`${nodeId}:`)) this.remoteTenantByPeerSession.delete(key)
      }
      this.emitEvent({
        kind: 'peer_removed',
        timestamp: Date.now(),
        peerNodeId: nodeId,
        peerDisplayName: existing?.displayName,
        status: this.getStatus(),
        trusted: this.listPeers(),
        discovered: this.listDiscoveredPeers(),
      })
      // Best-effort bilateral unpair notification so the remote device updates in real time.
      if (existing && this.running) {
        void this.signedPeerFetch(existing, 'POST', '/api/v1/mesh/unpair', {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'removed_by_peer' }),
        }, PEER_FAST_TIMEOUT_MS).catch(() => { /* ignore offline or legacy peer */ })
      }
    }
    return removed
  }

  /**
   * Pair with a remote peer using either a `aether://pair?...` URL or explicit `{ endpoint, code }`.
   */
  async pairWithPeer(params: {
    endpoint?: string
    pairUrl?: string
    code?: string
    trustLevel?: PeerTrustLevel
  }): Promise<TrustedPeerRecord> {
    let endpoint = params.endpoint?.trim() ?? ''
    let code = params.code?.trim() ?? ''

    if (params.pairUrl?.trim()) {
      const parsed = parsePairUrl(params.pairUrl)
      if (!parsed) {
        throw new MeshError('INVALID_INPUT', '无效的配对链接（应以 aether://pair? 开头）。', 400)
      }
      endpoint = parsed.endpoint
      code = parsed.code
    }

    if (!endpoint || !/^\d{6}$/.test(code)) {
      throw new MeshError('INVALID_INPUT', '请提供有效的设备地址和 6 位数字配对码。', 400)
    }

    const baseUrl = normalizeEndpointUrl(endpoint)
    const id = this.getIdentity()
    const cfg = this.store.readConfig()
    const reqPayload = buildHandshakeRequest({
      code,
      identity: id,
      displayName: cfg.displayName,
      deviceClass: cfg.deviceClass,
      endpoints: this.getEndpoints(),
      tags: cfg.tags,
    })

    const res = await this.rawFetch(`${baseUrl}/api/v1/mesh/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqPayload),
    })

    const json = await res.json().catch(() => ({})) as Record<string, unknown>
    if (!res.ok) {
      throw new MeshError(
        (json.errorCode as MeshError['code']) || 'PAIRING_INVALID',
        String(json.message || `配对失败（HTTP ${res.status}）`),
        res.status,
      )
    }

    const handshakeResp = json.data as PairingHandshakeResponse
    verifyHandshakeResponse({ code, localNodeId: id.nodeId, response: handshakeResp })

    const now = Date.now()
    const responder = handshakeResp.responder
    const endpoints = Array.from(new Set([baseUrl, ...(responder.endpoints ?? [])]))

    const saved = this.store.upsertPeer({
      nodeId: responder.nodeId,
      displayName: responder.displayName,
      deviceClass: responder.deviceClass,
      relation: 'host',
      publicKey: responder.publicKey,
      publicKeyFingerprint: responder.publicKeyFingerprint,
      trustLevel: params.trustLevel ?? cfg.defaultTrustLevel,
      endpoints,
      tags: responder.tags ?? [],
      pairedAt: now,
      lastSeenAt: now,
    })
    this.emitEvent({
      kind: 'peer_paired',
      timestamp: Date.now(),
      role: 'initiator',
      peer: saved,
      peerNodeId: saved.nodeId,
      peerDisplayName: saved.displayName,
      status: this.getStatus(),
      trusted: this.listPeers(),
      discovered: this.listDiscoveredPeers(),
    })
    return saved
  }

  async probePeer(peerNodeId: string): Promise<{ online: boolean; endpoint?: string; latencyMs?: number; profile?: NodeCapabilityProfile; error?: string }> {
    const peer = this.requirePeer(peerNodeId)
    const startedAt = Date.now()
    try {
      const { endpoint, response } = await this.signedPeerFetch(peer, 'GET', '/api/v1/mesh/profile', {}, PEER_FAST_TIMEOUT_MS)
      const body = await response.json().catch(() => ({})) as { data?: NodeCapabilityProfile; message?: string }
      if (!response.ok || !body.data) {
        return { online: false, error: body.message || `HTTP ${response.status}` }
      }
      const latencyMs = Date.now() - startedAt
      this.store.upsertPeer({
        ...peer,
        displayName: body.data.displayName || peer.displayName,
        deviceClass: body.data.deviceClass || peer.deviceClass,
        tags: body.data.capabilities?.tags ?? peer.tags,
        endpoints: endpoint.startsWith('relay://') ? peer.endpoints : [endpoint, ...peer.endpoints],
        lastSeenAt: Date.now(),
        lastProfile: body.data,
      })
      return { online: true, endpoint, latencyMs, profile: body.data }
    } catch (error) {
      return { online: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  // ===================== Phase 3B: Leases, Capability Scheduling, Handoff & Remote Dispatch =====================

  listLeases(): ExecutionLeaseRecord[] {
    return this.leases.list()
  }

  async acquirePeerLease(peerNodeId: string, input: {
    sessionId: string
    purpose: ExecutionLeaseRecord['purpose']
    ttlMs?: number
    force?: boolean
  }): Promise<ExecutionLeaseRecord> {
    const peer = this.requirePeer(peerNodeId)
    const id = this.getIdentity()
    const cfg = this.store.readConfig()
    const { response } = await this.signedPeerFetch(peer, 'POST', '/api/v1/mesh/lease/acquire', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: input.sessionId,
        ownerNodeId: id.nodeId,
        ownerDisplayName: cfg.displayName,
        purpose: input.purpose,
        ttlMs: input.ttlMs,
        force: input.force,
      }),
    })
    const json = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      throw new MeshError(
        (json.errorCode as MeshError['code']) || 'LEASE_CONFLICT',
        String(json.message || `获取远端执行租约失败（HTTP ${response.status}）`),
        response.status,
      )
    }
    return json.data as ExecutionLeaseRecord
  }

  async releasePeerLease(peerNodeId: string, sessionId: string, leaseId?: string, force = false): Promise<boolean> {
    const peer = this.requirePeer(peerNodeId)
    const { response } = await this.signedPeerFetch(peer, 'POST', '/api/v1/mesh/lease/release', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, leaseId, force }),
    })
    if (!response.ok) return false
    const json = await response.json().catch(() => ({})) as { data?: { released?: boolean } }
    return Boolean(json.data?.released)
  }

  async schedulePeer(constraints: ScheduleConstraints = {}): Promise<MeshScheduleResult> {
    const peers = this.listPeers()
    const probes = await Promise.all(
      peers.map(async (peer) => {
        if (peer.trustLevel !== 'dispatch') {
          return { peer, online: false }
        }
        const probe = await this.probePeer(peer.nodeId)
        return {
          peer,
          online: probe.online,
          latencyMs: probe.latencyMs,
          profile: probe.profile,
        }
      }),
    )
    return scorePeerCandidates(probes, constraints)
  }

  private assertExecutionTarget(peer: TrustedPeerRecord, profile?: NodeCapabilityProfile): void {
    if (profile?.nodeId !== peer.nodeId || profile.capabilities?.taskExecution !== true) {
      throw new MeshError('DISPATCH_UNAVAILABLE', `设备「${peer.displayName}」未配置任务执行器或版本过旧，未启动任务。可仅同步会话。`, 409)
    }
  }

  private async syncBeforeRun(tenantId: string, lease: ExecutionLeaseRecord, options: MeshSyncOptions): Promise<MeshSyncBatchResult> {
    // A failed sync is known to precede dispatch. Never start against stale context,
    // or release a lease after an ambiguous response to a run that may have started.
    try {
      const result = await this.syncWithPeer(tenantId, options)
      if (result.failed || result.succeeded !== 1) {
        throw new MeshError('SYNC_FAILED', result.results[0]?.error || '会话未同步，未启动远程任务。', 500)
      }
      return result
    } catch (error) {
      await this.releasePeerLease(options.peerNodeId, lease.sessionId, lease.leaseId).catch(() => { /* expires by TTL */ })
      throw error
    }
  }

  async handoffSession(tenantId: string, options: MeshHandoffOptions): Promise<MeshHandoffResult> {
    const startedAt = Date.now()
    const peer = this.requirePeer(options.peerNodeId)
    if (peer.trustLevel !== 'dispatch') {
      throw new MeshError('FORBIDDEN_TRUST_LEVEL', `目标设备「${peer.displayName}」当前权限为 ${peer.trustLevel}，会话接力需要 dispatch 权限。`, 403)
    }

    if (options.continuePrompt?.trim()) {
      const probe = await this.probePeer(peer.nodeId)
      if (!probe.online) throw new MeshError('PEER_UNREACHABLE', '接力设备当前离线。', 503)
      this.assertExecutionTarget(peer, probe.profile)
    }

    // 1. Acquire single-writer lease on the target node before syncing & handing off
    const lease = await this.acquirePeerLease(peer.nodeId, {
      sessionId: options.sessionId,
      purpose: 'session-handoff',
      ttlMs: 120_000,
      force: options.forceLease,
    })

    // 2. Push session context (+ optional workspace mode) to target node
    const syncResult = await this.syncBeforeRun(tenantId, lease, {
      peerNodeId: peer.nodeId,
      sessionIds: [options.sessionId],
      direction: 'push',
      workspaceMode: options.workspaceMode,
      targetWorkspaceDir: options.targetWorkspaceDir,
      overwriteWorkspace: options.overwriteWorkspace,
      knownProjectPaths: options.knownProjectPaths,
    })

    // 3. Optionally trigger immediate execution continuation on the target node
    let dispatchRun: MeshDispatchRunRecord | undefined
    if (options.continuePrompt?.trim()) {
      dispatchRun = await this.startRemoteRunOnPeer(peer, {
        kind: 'session-handoff',
        sessionId: options.sessionId,
        prompt: options.continuePrompt.trim(),
        workspaceMode: options.workspaceMode,
        leaseEpoch: lease.epoch,
      })
    }

    return {
      sessionId: options.sessionId,
      targetNodeId: peer.nodeId,
      targetDisplayName: peer.displayName,
      lease,
      syncedBytes: syncResult.totalTransferredBytes,
      dispatchRun,
      durationMs: Date.now() - startedAt,
    }
  }

  async dispatchRemoteTask(
    tenantId: string,
    options: MeshRemoteDispatchOptions,
  ): Promise<{ run?: MeshDispatchRunRecord; queuedTask?: OfflineQueueTask; selectedPeerNodeId: string }> {
    let targetNodeId = options.peerNodeId?.trim() || ''
    if (!targetNodeId) {
      const schedule = await this.schedulePeer(options.constraints)
      if (!schedule.recommended) {
        throw new MeshError('PEER_UNREACHABLE', '没有可执行任务的在线设备，请检查调度权限和目标设备的任务执行器。', 503, {
          candidates: schedule.candidates,
        })
      }
      targetNodeId = schedule.recommended.nodeId
    }

    const peer = this.requirePeer(targetNodeId)
    if (peer.trustLevel !== 'dispatch') {
      throw new MeshError('FORBIDDEN_TRUST_LEVEL', `目标设备「${peer.displayName}」当前权限为 ${peer.trustLevel}，需要 dispatch 权限。`, 403)
    }

    // Check reachability; optionally wake or store-and-forward when offline
    let probe = await this.probePeer(peer.nodeId)
    if (!probe.online && options.wakeIfOffline && peer.wakeup) {
      await this.wakePeer(peer.nodeId, 4_000).catch(() => { /* ignore */ })
      probe = await this.probePeer(peer.nodeId)
    }
    if (!probe.online) {
      if (options.enqueueIfOffline) {
        const queuedTask = this.queue.enqueue({
          type: 'dispatch',
          peerNodeId: peer.nodeId,
          peerDisplayName: peer.displayName,
          payload: { ...options, peerNodeId: peer.nodeId },
          lastError: probe.error || '节点离线',
        })
        return { queuedTask, selectedPeerNodeId: peer.nodeId }
      }
      throw new MeshError('PEER_UNREACHABLE', `目标设备「${peer.displayName}」当前离线。`, 503)
    }

    this.assertExecutionTarget(peer, probe.profile)
    const wsMode = options.workspaceMode ?? 'none'
    const syncContext = wsMode !== 'none' || (await buildLocalSessionCatalog(tenantId)).some(s => s.sessionId === options.sessionId)
    const lease = await this.acquirePeerLease(peer.nodeId, {
      sessionId: options.sessionId,
      purpose: options.kind === 'subagent-offload' ? 'subagent-offload' : 'remote-dispatch',
      ttlMs: 120_000,
    })

    if (syncContext) {
      await this.syncBeforeRun(tenantId, lease, {
        peerNodeId: peer.nodeId,
        sessionIds: [options.sessionId],
        direction: 'push',
        workspaceMode: wsMode,
        targetWorkspaceDir: options.targetWorkspaceDir,
        knownProjectPaths: options.knownProjectPaths,
      })
    }

    const run = await this.startRemoteRunOnPeer(peer, {
      kind: options.kind ?? 'subagent-offload',
      sessionId: options.sessionId,
      prompt: options.prompt,
      agentRole: options.agentRole,
      workspaceMode: wsMode,
      leaseEpoch: lease.epoch,
    })
    return { run, selectedPeerNodeId: peer.nodeId }
  }

  private async startRemoteRunOnPeer(peer: TrustedPeerRecord, payload: {
    kind: MeshDispatchRunRecord['kind']
    sessionId: string
    prompt: string
    agentRole?: string
    workspaceMode: MeshDispatchRunRecord['workspaceMode']
    leaseEpoch: number
  }): Promise<MeshDispatchRunRecord> {
    const { response } = await this.signedPeerFetch(peer, 'POST', '/api/v1/mesh/dispatch/run', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const json = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      throw new MeshError(
        (json.errorCode as MeshError['code']) || 'DISPATCH_FAILED',
        String(json.message || `远端执行启动失败（HTTP ${response.status}）`),
        response.status,
      )
    }
    const remoteRun = json.data as MeshDispatchRunRecord
    if (!remoteRun?.runId || remoteRun.targetNodeId !== peer.nodeId || remoteRun.sourceNodeId !== this.getIdentity().nodeId
      || remoteRun.sessionId !== payload.sessionId || remoteRun.kind !== payload.kind || remoteRun.leaseEpoch !== payload.leaseEpoch) {
      throw new MeshError('DISPATCH_FAILED', '目标设备未返回与本次委派匹配的运行记录，请先在目标设备核实执行状态。', 502)
    }
    this.dispatcher.registerRemoteMirror(remoteRun)
    this.startMirrorPolling(peer, remoteRun.runId)
    return remoteRun
  }

  private startMirrorPolling(peer: TrustedPeerRecord, runId: string): void {
    if (this.mirrorPollers.has(runId)) return
    let lastSeq = 0
    const poll = async () => {
      try {
        const { response } = await this.signedPeerFetch(
          peer,
          'GET',
          `/api/v1/mesh/dispatch/${encodeURIComponent(runId)}/events?afterSeq=${lastSeq}`,
        )
        if (!response.ok) return
        const json = await response.json() as { data?: { run?: MeshDispatchRunRecord; events?: MeshDispatchEvent[] } }
        const events = json.data?.events ?? []
        for (const ev of events) {
          if (ev.runId === runId && ev.seq > lastSeq) {
            lastSeq = ev.seq
            this.dispatcher.ingestRemoteEvent(runId, ev)
          }
        }
        const status = json.data?.run?.status ?? this.dispatcher.getRun(runId)?.status
        if (status === 'completed' || status === 'failed' || status === 'cancelled') {
          const t = this.mirrorPollers.get(runId)
          if (t) {
            clearInterval(t)
            this.mirrorPollers.delete(runId)
          }
        }
      } catch {
        /* transient poll error; next tick retries */
      }
    }
    const timer = setInterval(() => { void poll() }, 250)
    this.mirrorPollers.set(runId, timer)
    void poll()
  }

  async respondRemoteApproval(input: {
    runId: string
    approvalId: string
    approved: boolean
    reason?: string
  }): Promise<MeshApprovalRequest> {
    const run = this.dispatcher.getRun(input.runId)
    if (!run) {
      throw new MeshError('DISPATCH_NOT_FOUND', `未找到远程执行任务 ${input.runId}。`, 404)
    }
    const localId = this.getIdentity().nodeId
    if (run.targetNodeId === localId) {
      return this.dispatcher.resolveApproval({ ...input, decidedByNodeId: localId })
    }
    const peer = this.requirePeer(run.targetNodeId)
    const { response } = await this.signedPeerFetch(
      peer,
      'POST',
      `/api/v1/mesh/dispatch/${encodeURIComponent(input.runId)}/approve`,
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          approvalId: input.approvalId,
          approved: input.approved,
          reason: input.reason,
        }),
      },
    )
    const json = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      throw new MeshError(
        (json.errorCode as MeshError['code']) || 'APPROVAL_NOT_FOUND',
        String(json.message || `远端审批透传失败（HTTP ${response.status}）`),
        response.status,
      )
    }
    // Optimistically reflect resolution in local mirror
    const resolved = json.data as MeshApprovalRequest
    this.dispatcher.ingestRemoteEvent(input.runId, {
      seq: 999_999,
      timestamp: Date.now(),
      runId: input.runId,
      type: 'approval_resolved',
      approval: resolved,
    })
    return resolved
  }

  async cancelRemoteRun(runId: string): Promise<MeshDispatchRunRecord> {
    const run = this.dispatcher.getRun(runId)
    if (!run) {
      throw new MeshError('DISPATCH_NOT_FOUND', `未找到远程执行任务 ${runId}。`, 404)
    }
    const localId = this.getIdentity().nodeId
    if (run.targetNodeId === localId) {
      return this.dispatcher.cancel(runId)
    }
    const peer = this.requirePeer(run.targetNodeId)
    const { response } = await this.signedPeerFetch(peer, 'POST', `/api/v1/mesh/dispatch/${encodeURIComponent(runId)}/cancel`)
    const json = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      throw new MeshError('DISPATCH_FAILED', String(json.message || '取消远端任务失败'), response.status)
    }
    return this.dispatcher.cancel(runId)
  }

  listDispatchRuns(): MeshDispatchRunRecord[] {
    return this.dispatcher.listRuns()
  }

  getDispatchRun(runId: string): MeshDispatchRunRecord | null {
    return this.dispatcher.getRun(runId)
  }

  getDispatchEvents(runId: string, afterSeq = 0): MeshDispatchEvent[] {
    return this.dispatcher.getEvents(runId, afterSeq)
  }

  subscribeDispatchRun(runId: string, listener: (event: MeshDispatchEvent) => void): () => void {
    return this.dispatcher.subscribe(runId, listener)
  }

  // ===================== Phase 3C: Chunked Resumable Transfer, Offline Queue & E2EE Relay =====================

  async pushBufferChunkedWithResume(input: {
    peerNodeId: string
    sessionId: string
    kind: ChunkedTransferSession['kind']
    buffer: Buffer
    chunkSize?: number
    maxBandwidthBps?: number
    commitParams?: Record<string, string>
  }): Promise<{ transfer: ChunkedTransferResult; commitData?: unknown }> {
    const peer = this.requirePeer(input.peerNodeId)
    const cfg = this.store.readConfig()
    const transfer = await sendChunkedBufferWithResume({
      buffer: input.buffer,
      sessionId: input.sessionId,
      kind: input.kind,
      chunkSize: input.chunkSize ?? DEFAULT_CHUNK_SIZE,
      maxBandwidthBps: input.maxBandwidthBps ?? cfg.maxBandwidthBps,
      initTransfer: async (req) => {
        const { response } = await this.signedPeerFetch(peer, 'POST', '/api/v1/mesh/transfer/init', {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(req),
        })
        const json = await response.json().catch(() => ({})) as Record<string, unknown>
        if (!response.ok) {
          throw new MeshError('TRANSFER_INVALID', String(json.message || '初始化分片传输失败'), response.status)
        }
        return json.data as ChunkedTransferSession
      },
      uploadChunk: async (req) => {
        const pathUrl = `/api/v1/mesh/transfer/${encodeURIComponent(req.transferId)}/chunk/${req.chunkIndex}?sha256=${req.chunkSha256}`
        const { response } = await this.signedPeerFetch(peer, 'PUT', pathUrl, {
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array(req.data),
        })
        if (!response.ok) {
          const json = await response.json().catch(() => ({})) as Record<string, unknown>
          throw new MeshError('TRANSFER_INVALID', String(json.message || `上传分片 #${req.chunkIndex} 失败`), response.status)
        }
      },
    })

    const commitQuery = new URLSearchParams(input.commitParams ?? {})
    const commitPath = `/api/v1/mesh/transfer/${encodeURIComponent(transfer.transferId)}/commit${commitQuery.toString() ? `?${commitQuery.toString()}` : ''}`
    const { response: commitResp } = await this.signedPeerFetch(peer, 'POST', commitPath)
    const commitJson = await commitResp.json().catch(() => ({})) as Record<string, unknown>
    if (!commitResp.ok) {
      throw new MeshError('TRANSFER_INVALID', String(commitJson.message || '提交重组分片失败'), commitResp.status)
    }
    return { transfer, commitData: commitJson.data }
  }

  enqueueOfflineTask(input: {
    type: OfflineQueueTask['type']
    peerNodeId: string
    payload: Record<string, unknown>
  }): OfflineQueueTask {
    const peer = this.requirePeer(input.peerNodeId)
    return this.queue.enqueue({
      type: input.type,
      peerNodeId: peer.nodeId,
      peerDisplayName: peer.displayName,
      payload: input.payload,
    })
  }

  listOfflineQueue(peerNodeId?: string): OfflineQueueTask[] {
    return this.queue.list(peerNodeId ? { peerNodeId } : undefined)
  }

  cancelOfflineTask(taskId: string): boolean {
    return this.queue.cancel(taskId)
  }

  async drainOfflineQueue(
    tenantId: string,
    peerNodeId?: string,
    forceImmediate = false,
  ): Promise<{ attempted: number; delivered: number; failed: number }> {
    return this.queue.drain(async (task) => {
      if (task.type === 'sync') {
        const res = await this.syncWithPeer(tenantId, task.payload as unknown as MeshSyncOptions)
        if (res.failed > 0) throw new Error(res.results[0]?.error || '同步重放失败')
      } else if (task.type === 'handoff') {
        await this.handoffSession(tenantId, task.payload as unknown as MeshHandoffOptions)
      } else if (task.type === 'dispatch') {
        await this.dispatchRemoteTask(tenantId, {
          ...(task.payload as unknown as MeshRemoteDispatchOptions),
          enqueueIfOffline: false,
        })
      }
    }, { peerNodeId, forceImmediate })
  }

  async configureRelay(input: { enabled: boolean; url?: string }): Promise<RelayStatusSnapshot> {
    this.store.updateConfig({
      relayEnabled: input.enabled,
      ...(input.url !== undefined ? { relayUrl: input.url } : {}),
    })
    await this.syncRelayState()
    return this.relay.getStatus()
  }

  getRelayStatus(): RelayStatusSnapshot {
    return this.relay.getStatus()
  }

  private async syncRelayState(): Promise<void> {
    const cfg = this.store.readConfig()
    if (!this.running || !cfg.relayEnabled || !cfg.relayUrl) {
      this.relay.disconnect()
      return
    }
    await this.relay.connect(cfg.relayUrl)
  }

  private async handleRelayTunnelRequest(req: RelayTunnelRequest): Promise<RelayTunnelResponse> {
    if (!this.server) {
      return {
        kind: 'rpc-res',
        reqId: req.reqId,
        status: 503,
        headers: { 'content-type': 'application/json' },
        bodyBase64: Buffer.from(JSON.stringify({ message: 'Mesh server not running' })).toString('base64'),
      }
    }
    const res = await this.server.inject({
      method: req.method as any,
      url: req.path,
      headers: req.headers,
      payload: req.bodyBase64 ? Buffer.from(req.bodyBase64, 'base64') : undefined,
    })
    return {
      kind: 'rpc-res',
      reqId: req.reqId,
      status: res.statusCode,
      headers: {
        'content-type': String(res.headers['content-type'] ?? 'application/json'),
      },
      bodyBase64: res.rawPayload.toString('base64'),
    }
  }

  async diffPeerCatalog(
    peerNodeId: string,
    tenantId = 'default',
    knownProjectPaths: readonly string[] = [],
  ): Promise<CatalogDiffSummary> {
    const peer = this.requirePeer(peerNodeId)
    const localItems = await buildLocalSessionCatalog(tenantId)

    let remoteItems: MeshSessionCatalogItem[] = []
    let online = false
    let peerError: string | undefined
    let peerErrorCode: string | undefined
    try {
      const { endpoint, response } = await this.signedPeerFetch(
        peer,
        'GET',
        `/api/v1/mesh/catalog?tenantId=${encodeURIComponent(tenantId)}`,
        {},
        PEER_FAST_TIMEOUT_MS,
      )
      if (!response.ok) {
        const errJson = await response.json().catch(() => ({})) as Record<string, unknown>
        throw new MeshError(
          (errJson.errorCode as MeshError['code']) || 'PEER_UNREACHABLE',
          String(errJson.message || `拉取远端会话目录失败（HTTP ${response.status}）`),
          response.status,
        )
      }
      const body = await response.json() as { data?: { items?: MeshSessionCatalogItem[] } }
      remoteItems = Array.isArray(body.data?.items) ? body.data.items : []
      for (const item of remoteItems) {
        if (item.tenantId) {
          this.remoteTenantByPeerSession.set(`${peer.nodeId}:${item.sessionId}`, item.tenantId)
        }
      }
      online = true
      this.store.upsertPeer({ ...peer, endpoints: [endpoint, ...peer.endpoints], lastSeenAt: Date.now() })
    } catch (error) {
      online = false
      if (error instanceof MeshError) {
        peerError = error.message
        peerErrorCode = error.code
      } else {
        peerError = error instanceof Error ? error.message : String(error)
        peerErrorCode = 'PEER_UNREACHABLE'
      }
    }

    return diffSessionCatalogs({
      peerNodeId: peer.nodeId,
      peerDisplayName: peer.displayName,
      peerOnline: online,
      peerError,
      peerErrorCode,
      localItems,
      remoteItems,
      knownProjectPaths,
    })
  }

  async syncWithPeer(tenantId: string, options: MeshSyncOptions): Promise<MeshSyncBatchResult> {
    const startedAt = Date.now()
    const peer = this.requirePeer(options.peerNodeId)
    const sessionIds = Array.from(new Set(options.sessionIds.map(s => s.trim()).filter(Boolean)))
    if (sessionIds.length === 0) {
      throw new MeshError('INVALID_INPUT', '请至少选择一个要同步的会话。', 400)
    }

    const results: MeshSyncItemResult[] = []
    let totalTransferredBytes = 0

    for (const sessionId of sessionIds) {
      const itemStart = Date.now()
      try {
        const result = options.direction === 'pull'
          ? await this.pullSingleSession(peer, tenantId, sessionId, options)
          : await this.pushSingleSession(peer, tenantId, sessionId, options)
        totalTransferredBytes += result.transferredBytes
        results.push(result)
      } catch (error) {
        const errCode = error instanceof MeshError ? error.code : 'SYNC_FAILED'
        results.push({
          sessionId,
          importedSessionId: sessionId,
          direction: options.direction,
          ok: false,
          workspaceMode: options.workspaceMode,
          transferredBytes: 0,
          durationMs: Date.now() - itemStart,
          warnings: [],
          error: error instanceof Error ? error.message : String(error),
          errorCode: errCode,
        })
      }
    }

    const succeeded = results.filter(r => r.ok).length
    return {
      peerNodeId: peer.nodeId,
      direction: options.direction,
      workspaceMode: options.workspaceMode,
      succeeded,
      failed: results.length - succeeded,
      results,
      totalTransferredBytes,
      durationMs: Date.now() - startedAt,
    }
  }

  private async pullSingleSession(
    peer: TrustedPeerRecord,
    tenantId: string,
    sessionId: string,
    options: MeshSyncOptions,
  ): Promise<MeshSyncItemResult> {
    const startedAt = Date.now()
    let transferredBytes = 0
    const warnings: string[] = []

    // 1. Fetch context bundle (include full workspace only when mode === 'full')
    const remoteTenantId = this.remoteTenantByPeerSession.get(`${peer.nodeId}:${sessionId}`) ?? tenantId
    const includeWorkspace = options.workspaceMode === 'full'
    const bundlePath = `/api/v1/mesh/sessions/${encodeURIComponent(sessionId)}/bundle`
    const { response: bundleResp } = await this.signedPeerFetch(peer, 'POST', bundlePath, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: remoteTenantId, includeWorkspace }),
    })
    if (!bundleResp.ok) {
      const err = await bundleResp.json().catch(() => ({})) as Record<string, unknown>
      throw new MeshError(
        (err.errorCode as MeshError['code']) || 'SYNC_FAILED',
        String(err.message || `从对端拉取会话失败（HTTP ${bundleResp.status}）`),
        bundleResp.status,
      )
    }

    const bundleBuf = Buffer.from(await bundleResp.arrayBuffer())
    transferredBytes += bundleBuf.byteLength

    // 2. Import context atomically via Phase 1 engine (auto backup + txId rollback)
    const importWsMode = options.workspaceMode === 'full'
      ? 'materialize'
      : options.workspaceMode === 'none'
        ? 'auto'
        : 'auto'

    const imported = await importSessionBundle(tenantId, bundleBuf, {
      workspaceMode: importWsMode,
      targetWorkspaceDir: options.targetWorkspaceDir,
      overwrite: !options.asCopy,
      asCopy: options.asCopy,
      overwriteWorkspaceFiles: options.workspaceMode === 'full' ? (options.overwriteWorkspace ?? true) : false,
      registeredProjectPaths: options.knownProjectPaths,
    })
    warnings.push(...imported.warnings)

    let restoredWorkspaceFiles = imported.restored.projectFilesWritten

    // 3. When workspaceMode === 'delta', fetch & apply ONLY changed/missing project files!
    if (options.workspaceMode === 'delta') {
      const targetWsDir = options.targetWorkspaceDir?.trim()
        || imported.workspaceRoot
        || workspaceManager.getBoundDirectory({ tenantId, sessionId: imported.sessionId })

      const manifestPath = `/api/v1/mesh/sessions/${encodeURIComponent(sessionId)}/workspace/manifest`
      const { response: manifestResp } = await this.signedPeerFetch(peer, 'POST', manifestPath, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: remoteTenantId }),
      })

      if (manifestResp.ok) {
        const manifestJson = await manifestResp.json() as {
          data?: { hasWorkspace: boolean; files?: WorkspaceDeltaFileEntry[]; gitRemote?: string; gitHeadCommit?: string }
        }
        const remoteFiles = manifestJson.data?.files ?? []
        if (manifestJson.data?.hasWorkspace && remoteFiles.length > 0 && targetWsDir) {
          fs.mkdirSync(targetWsDir, { recursive: true })
          const localManifest = buildWorkspaceFileManifest(targetWsDir)
          const deltaPlan = computeWorkspaceDeltaPlan({
            sourceFiles: remoteFiles,
            targetFiles: localManifest.files,
            workspacePath: targetWsDir,
            gitRemote: manifestJson.data.gitRemote,
            gitHeadCommit: manifestJson.data.gitHeadCommit,
            propagateDeletes: Boolean(options.overwriteWorkspace),
          })

          if (deltaPlan.changedFiles.length > 0 || deltaPlan.deletedRelativePaths.length > 0) {
            let deltaArchive = Buffer.alloc(0)
            if (deltaPlan.changedFiles.length > 0) {
              const fetchPath = `/api/v1/mesh/sessions/${encodeURIComponent(sessionId)}/workspace/fetch-files`
              const { response: fetchResp } = await this.signedPeerFetch(peer, 'POST', fetchPath, {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  tenantId: remoteTenantId,
                  files: deltaPlan.changedFiles.map(f => f.relativePosixPath),
                }),
              })
              if (!fetchResp.ok) {
                throw new MeshError('SYNC_FAILED', `拉取工作区增量文件失败（HTTP ${fetchResp.status}）`, fetchResp.status)
              }
              deltaArchive = Buffer.from(await fetchResp.arrayBuffer())
              transferredBytes += deltaArchive.byteLength
            }

            const applied = applyWorkspaceDeltaArchive({
              targetDir: targetWsDir,
              archiveBuffer: deltaArchive,
              deletedRelativePaths: deltaPlan.deletedRelativePaths,
            })
            restoredWorkspaceFiles += applied.appliedFiles
          }
          // Ensure session workspace binding points to targetWsDir
          if (workspaceManager.getBoundDirectory({ tenantId, sessionId: imported.sessionId }) !== path.resolve(targetWsDir)) {
            workspaceManager.bindSnapshot({ tenantId, sessionId: imported.sessionId }, path.resolve(targetWsDir))
          }
        }
      }
    }

    return {
      sessionId,
      importedSessionId: imported.sessionId,
      direction: 'pull',
      ok: true,
      txId: imported.txId,
      backupAvailable: imported.rollbackAvailable,
      overwroteExisting: imported.overwritten,
      workspaceMode: options.workspaceMode,
      workspacePath: imported.workspaceRoot ?? undefined,
      restoredMessages: imported.restored.messages,
      restoredWorkspaceFiles,
      transferredBytes,
      durationMs: Date.now() - startedAt,
      warnings,
    }
  }

  private async pushSingleSession(
    peer: TrustedPeerRecord,
    tenantId: string,
    sessionId: string,
    options: MeshSyncOptions,
  ): Promise<MeshSyncItemResult> {
    const startedAt = Date.now()
    let transferredBytes = 0
    const warnings: string[] = []

    const includeWorkspace = options.workspaceMode === 'full'
    const exported = await exportSessionBundle(tenantId, sessionId, {
      includeWorkspace,
      includeScratch: true,
      includeChanges: true,
      includeSessionMemory: true,
      clientMeta: options.clientMetaBySession?.[sessionId],
    })
    const bundleBuf = exported.buffer ?? Buffer.alloc(0)
    transferredBytes += bundleBuf.byteLength

    const importWsMode = options.workspaceMode === 'full' ? 'materialize' : 'auto'
    const importQuery = new URLSearchParams({
      tenantId,
      workspaceMode: importWsMode,
      overwriteWorkspace: String(options.workspaceMode === 'full' ? (options.overwriteWorkspace ?? true) : false),
      asCopy: String(Boolean(options.asCopy)),
      ...(options.targetWorkspaceDir ? { targetWorkspaceDir: options.targetWorkspaceDir } : {}),
    })
    const pushPath = `/api/v1/mesh/sessions/${encodeURIComponent(sessionId)}/import?${importQuery.toString()}`
    const { response: importResp } = await this.signedPeerFetch(peer, 'POST', pushPath, {
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(bundleBuf),
    })

    const importJson = await importResp.json().catch(() => ({})) as Record<string, unknown>
    if (!importResp.ok) {
      throw new MeshError(
        (importJson.errorCode as MeshError['code']) || 'SYNC_FAILED',
        String(importJson.message || `推送会话到对端失败（HTTP ${importResp.status}）`),
        importResp.status,
      )
    }
    const remoteImport = importJson.data as {
      txId: string
      sessionId: string
      overwritten: boolean
      rollbackAvailable: boolean
      workspaceRoot: string | null
      restored?: { messages?: number; projectFilesWritten?: number }
      warnings?: string[]
    }
    warnings.push(...(remoteImport.warnings ?? []))
    let restoredWorkspaceFiles = remoteImport.restored?.projectFilesWritten ?? 0

    // Push workspace delta when mode === 'delta'
    if (options.workspaceMode === 'delta') {
      const localWsDir = workspaceManager.getBoundDirectory({ tenantId, sessionId })
      if (localWsDir && fs.existsSync(localWsDir)) {
        const localManifest = buildWorkspaceFileManifest(localWsDir)
        const manifestPath = `/api/v1/mesh/sessions/${encodeURIComponent(remoteImport.sessionId)}/workspace/manifest`
        const { response: remoteManifestResp } = await this.signedPeerFetch(peer, 'POST', manifestPath, {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tenantId, targetWorkspaceDir: options.targetWorkspaceDir }),
        })
        const remoteManifestJson = remoteManifestResp.ok
          ? (await remoteManifestResp.json() as { data?: { files?: WorkspaceDeltaFileEntry[]; workspacePath?: string | null } })
          : { data: { files: [] } }

        const deltaPlan = computeWorkspaceDeltaPlan({
          sourceFiles: localManifest.files,
          targetFiles: remoteManifestJson.data?.files ?? [],
          workspacePath: remoteImport.workspaceRoot ?? options.targetWorkspaceDir ?? null,
          gitRemote: localManifest.gitRemote,
          gitHeadCommit: localManifest.gitHeadCommit,
          propagateDeletes: Boolean(options.overwriteWorkspace),
        })

        if (deltaPlan.changedFiles.length > 0 || deltaPlan.deletedRelativePaths.length > 0) {
          const archive = packWorkspaceDeltaFiles(
            localWsDir,
            deltaPlan.changedFiles.map(f => f.relativePosixPath),
          )
          transferredBytes += archive.byteLength
          const applyQuery = new URLSearchParams({
            tenantId,
            ...(options.targetWorkspaceDir ? { targetWorkspaceDir: options.targetWorkspaceDir } : {}),
            ...(deltaPlan.deletedRelativePaths.length > 0
              ? { deleted: JSON.stringify(deltaPlan.deletedRelativePaths) }
              : {}),
          })
          const applyPath = `/api/v1/mesh/sessions/${encodeURIComponent(remoteImport.sessionId)}/workspace/apply-delta?${applyQuery.toString()}`
          const { response: applyResp } = await this.signedPeerFetch(peer, 'POST', applyPath, {
            headers: { 'content-type': 'application/octet-stream' },
            body: new Uint8Array(archive),
          })
          if (!applyResp.ok) {
            throw new MeshError('SYNC_FAILED', `推送工作区增量文件失败（HTTP ${applyResp.status}）`, applyResp.status)
          }
          const applyJson = await applyResp.json() as { data?: { appliedFiles?: number } }
          restoredWorkspaceFiles += Number(applyJson.data?.appliedFiles ?? 0)
        }
      }
    }

    return {
      sessionId,
      importedSessionId: remoteImport.sessionId,
      direction: 'push',
      ok: true,
      txId: remoteImport.txId,
      backupAvailable: remoteImport.rollbackAvailable,
      overwroteExisting: remoteImport.overwritten,
      workspaceMode: options.workspaceMode,
      workspacePath: remoteImport.workspaceRoot ?? undefined,
      restoredMessages: remoteImport.restored?.messages ?? 0,
      restoredWorkspaceFiles,
      transferredBytes,
      durationMs: Date.now() - startedAt,
      warnings,
    }
  }

  private buildLocalCapabilityProfile(): NodeCapabilityProfile {
    const cfg = this.store.readConfig()
    const id = this.getIdentity()
    return {
      nodeId: id.nodeId,
      displayName: cfg.displayName,
      deviceClass: cfg.deviceClass,
      platform: process.platform,
      arch: process.arch,
      engineVersion: ENGINE_VERSION,
      publicKeyFingerprint: id.publicKeyFingerprint,
      resources: {
        cpuCores: os.cpus().length,
        freeMemMB: Math.round(os.freemem() / (1024 * 1024)),
        totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
      },
      capabilities: {
        taskExecution: this.dispatcher.hasExecutor,
        repoRemotes: collectLocalGitRemotes().remotes,
        tags: cfg.tags,
      },
      runtime: {
        status: 'idle',
        activeRuns: 0,
        maxConcurrency: Math.max(1, Math.min(8, os.cpus().length)),
      },
    }
  }

  private registerPeerServerRoutes(app: FastifyInstance): void {
    const requireAuth = (req: FastifyRequest, trust: PeerTrustLevel): TrustedPeerRecord => {
      const id = this.getIdentity()
      return this.verifier.verifyHeader({
        header: req.headers['x-aether-mesh-auth'] as string | undefined,
        localNodeId: id.nodeId,
        method: req.method,
        urlPath: req.url,
        requiredTrust: trust,
        resolvePeer: (nodeId) => this.store.getPeer(nodeId),
      })
    }

    // 1. Pairing handshake (protected by one-time 6-digit code + mutual Ed25519 signature)
    app.post('/api/v1/mesh/pair', async (req, reply) => {
      try {
        const body = (req.body ?? {}) as PairingHandshakeRequest
        const cfg = this.store.readConfig()
        const id = this.getIdentity()
        const { peerRecord, response } = this.pairing.acceptHandshake(body, id, {
          displayName: cfg.displayName,
          deviceClass: cfg.deviceClass,
          endpoints: this.getEndpoints(),
          tags: cfg.tags,
        })
        const savedPeer = this.store.upsertPeer(peerRecord)
        this.updateDiscoveryAnnouncement()
        this.emitEvent({
          kind: 'peer_paired',
          timestamp: Date.now(),
          role: 'responder',
          peer: savedPeer,
          peerNodeId: savedPeer.nodeId,
          peerDisplayName: savedPeer.displayName,
          status: this.getStatus(),
          trusted: this.listPeers(),
          discovered: this.listDiscoveredPeers(),
        })
        return reply.send({ code: 200, data: response })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 1b. Bilateral unpair notification (signed by the removing peer)
    app.post('/api/v1/mesh/unpair', async (req, reply) => {
      try {
        const caller = requireAuth(req, 'view')
        const removed = this.store.removePeer(caller.nodeId)
        for (const key of this.remoteTenantByPeerSession.keys()) {
          if (key.startsWith(`${caller.nodeId}:`)) this.remoteTenantByPeerSession.delete(key)
        }
        if (removed) {
          this.emitEvent({
            kind: 'peer_removed',
            timestamp: Date.now(),
            peerNodeId: caller.nodeId,
            peerDisplayName: caller.displayName,
            reason: 'removed_by_peer',
            status: this.getStatus(),
            trusted: this.listPeers(),
            discovered: this.listDiscoveredPeers(),
          })
        }
        return reply.send({ code: 200, data: { removed, nodeId: caller.nodeId } })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 1c. Authenticated HTTP + SSE proxy to this host's local main engine (Scheme 3)
    const PROXY_PREFIX = '/api/v1/mesh/engine-proxy'
    void app.register(async (proxyScope) => {
      proxyScope.removeAllContentTypeParsers()
      proxyScope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
        done(null, body)
      })
      proxyScope.route({
        method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
        url: `${PROXY_PREFIX}/*`,
        handler: async (req, reply) => {
          try {
            requireAuth(req, 'dispatch')
            const cfg = this.store.readConfig()
            if (cfg.role !== 'host') {
              throw new MeshError('FORBIDDEN_TRUST_LEVEL', '该设备未开启主机共享模式，无法接管引擎。', 403)
            }
            const target = this.localEngineTarget
            if (!target) {
              throw new MeshError('PEER_UNREACHABLE', '主机引擎内部桥接尚未就绪，请重启主机引擎后重试。', 503)
            }
            const rawUrl = req.url || ''
            const stripped = rawUrl.startsWith(PROXY_PREFIX) ? rawUrl.slice(PROXY_PREFIX.length) : '/'
            const targetPath = stripped.startsWith('/') ? stripped : `/${stripped}`
            const pathnameOnly = targetPath.split('?', 1)[0]
            if (
              pathnameOnly === '/api/v1/mesh/local'
              || pathnameOnly.startsWith('/api/v1/mesh/local/')
              || pathnameOnly === '/admin'
              || pathnameOnly.startsWith('/admin/')
              || pathnameOnly.includes('..')
            ) {
              throw new MeshError('FORBIDDEN_TRUST_LEVEL', '禁止通过远程桥接修改主机协同配置或管理后台。', 403)
            }

            const forwardHeaders: Record<string, string | string[]> = {}
            for (const [k, v] of Object.entries(req.headers)) {
              if (v === undefined) continue
              const lower = k.toLowerCase()
              if (
                lower === 'host'
                || lower === 'connection'
                || lower === 'keep-alive'
                || lower === 'transfer-encoding'
                || lower === 'te'
                || lower === 'trailer'
                || lower === 'upgrade'
                || lower === 'x-aether-mesh-auth'
                || lower === 'x-aether-instance-token'
                || lower === 'content-length'
              ) continue
              forwardHeaders[k] = v
            }
            if (target.instanceToken) {
              forwardHeaders['x-aether-instance-token'] = target.instanceToken
            }
            const bodyBuf = Buffer.isBuffer(req.body)
              ? req.body
              : typeof req.body === 'string'
                ? Buffer.from(req.body, 'utf8')
                : req.body && typeof req.body === 'object'
                  ? Buffer.from(JSON.stringify(req.body), 'utf8')
                  : undefined
            if (bodyBuf && bodyBuf.byteLength > 0 && req.method !== 'GET' && req.method !== 'HEAD') {
              forwardHeaders['content-length'] = String(bodyBuf.byteLength)
            }

            reply.hijack()
            const res = reply.raw

            await new Promise<void>((resolve) => {
              let settled = false
              const finish = () => {
                if (!settled) {
                  settled = true
                  resolve()
                }
              }

              const upstreamReq = http.request({
                host: target.host,
                port: target.port,
                method: req.method,
                path: targetPath,
                headers: forwardHeaders,
              }, (upstreamRes) => {
                const outHeaders: Record<string, string | string[]> = {}
                for (const [hk, hv] of Object.entries(upstreamRes.headers)) {
                  if (hv === undefined) continue
                  if (hk.toLowerCase() === 'connection') continue
                  outHeaders[hk] = hv
                }
                const ct = String(upstreamRes.headers['content-type'] ?? '')
                if (ct.includes('text/event-stream')) {
                  outHeaders['x-accel-buffering'] = 'no'
                  outHeaders['cache-control'] = 'no-cache, no-transform'
                }
                if (!res.headersSent) {
                  res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
                }
                upstreamRes.pipe(res)
                upstreamRes.on('end', finish)
                upstreamRes.on('error', () => {
                  try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
                  finish()
                })
              })

              upstreamReq.on('error', (err) => {
                if (!res.headersSent) {
                  res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
                  res.end(JSON.stringify({ code: 502, errorCode: 'PEER_UNREACHABLE', message: `主机内部引擎转发失败：${err.message}` }))
                } else {
                  try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
                }
                finish()
              })

              res.on('close', () => {
                if (!res.writableEnded) upstreamReq.destroy()
                finish()
              })

              if (bodyBuf && bodyBuf.byteLength > 0 && req.method !== 'GET' && req.method !== 'HEAD') {
                upstreamReq.write(bodyBuf)
              }
              upstreamReq.end()
            })
          } catch (error) {
            if (!reply.sent && !reply.raw.headersSent) {
              return mapMeshError(reply, error)
            }
          }
        },
      })
    })

    // 2. Peer capability profile
    app.get('/api/v1/mesh/profile', async (req, reply) => {
      try {
        requireAuth(req, 'view')
        return reply.send({ code: 200, data: this.buildLocalCapabilityProfile() })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 3. Lightweight session catalog (supports cross-device tenant fallback)
    app.get('/api/v1/mesh/catalog', async (req, reply) => {
      try {
        requireAuth(req, 'view')
        const query = (req.query ?? {}) as { tenantId?: string }
        const requestedTenantId = typeof query.tenantId === 'string' && query.tenantId.trim() ? query.tenantId.trim() : undefined
        const items = await buildLocalSessionCatalogForPeer(requestedTenantId)
        return reply.send({ code: 200, data: { items } })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 4. Export session bundle for pull
    app.post<{ Params: { sessionId: string } }>('/api/v1/mesh/sessions/:sessionId/bundle', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const body = (req.body ?? {}) as { tenantId?: string; includeWorkspace?: boolean }
        const preferredTenant = typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : 'default'
        const tenantId = await resolveLocalSessionTenantId(req.params.sessionId, preferredTenant)
        const exported = await exportSessionBundle(tenantId, req.params.sessionId, {
          includeWorkspace: Boolean(body.includeWorkspace),
          includeScratch: true,
          includeChanges: true,
          includeSessionMemory: true,
        })
        const buf = exported.buffer ?? Buffer.alloc(0)
        return reply
          .header('content-type', 'application/octet-stream')
          .header('x-aether-bundle-bytes', String(buf.byteLength))
          .send(buf)
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 5. Import pushed session bundle
    app.post<{ Params: { sessionId: string } }>('/api/v1/mesh/sessions/:sessionId/import', async (req, reply) => {
      try {
        const caller = requireAuth(req, 'sync')
        const query = (req.query ?? {}) as Record<string, string | undefined>
        const tenantId = await resolvePeerImportTenantId(query.tenantId?.trim() || 'default')
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        if (buf.byteLength === 0) {
          throw new MeshError('INVALID_INPUT', '空的会话包负载。', 400)
        }
        const imported = await importSessionBundle(tenantId, buf, {
          workspaceMode: (query.workspaceMode as 'auto' | 'direct-ref' | 'materialize' | 'skip') || 'auto',
          targetWorkspaceDir: query.targetWorkspaceDir,
          overwriteWorkspaceFiles: query.overwriteWorkspace === 'true',
          overwrite: query.asCopy !== 'true',
          asCopy: query.asCopy === 'true',
        })
        this.emitEvent({
          kind: 'session_synced',
          timestamp: Date.now(),
          direction: 'push',
          peerNodeId: caller.nodeId,
          peerDisplayName: caller.displayName,
          sessionIds: [imported.sessionId],
        })
        return reply.send({ code: 200, data: imported })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 6. Workspace file manifest (SHA-256) for delta sync
    app.post<{ Params: { sessionId: string } }>('/api/v1/mesh/sessions/:sessionId/workspace/manifest', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const body = (req.body ?? {}) as { tenantId?: string; targetWorkspaceDir?: string }
        const preferredTenant = typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : 'default'
        const tenantId = await resolveLocalSessionTenantId(req.params.sessionId, preferredTenant)
        const wsPath = body.targetWorkspaceDir?.trim()
          || workspaceManager.getBoundDirectory({ tenantId, sessionId: req.params.sessionId })
        if (!wsPath || !fs.existsSync(wsPath)) {
          return reply.send({ code: 200, data: { hasWorkspace: false, workspacePath: wsPath ?? null, files: [] } })
        }
        const manifest = buildWorkspaceFileManifest(wsPath)
        return reply.send({
          code: 200,
          data: {
            hasWorkspace: true,
            workspacePath: wsPath,
            ...manifest,
          },
        })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 7. Fetch only changed workspace files (compressed zip)
    app.post<{ Params: { sessionId: string } }>('/api/v1/mesh/sessions/:sessionId/workspace/fetch-files', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const body = (req.body ?? {}) as { tenantId?: string; files?: string[] }
        const preferredTenant = typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : 'default'
        const tenantId = await resolveLocalSessionTenantId(req.params.sessionId, preferredTenant)
        const wsPath = workspaceManager.getBoundDirectory({ tenantId, sessionId: req.params.sessionId })
        if (!wsPath || !fs.existsSync(wsPath)) {
          throw new MeshError('SYNC_FAILED', '源会话未绑定可用工作区目录。', 404)
        }
        const archive = packWorkspaceDeltaFiles(wsPath, Array.isArray(body.files) ? body.files : [])
        return reply.header('content-type', 'application/octet-stream').send(archive)
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 8. Apply pushed workspace delta archive
    app.post<{ Params: { sessionId: string } }>('/api/v1/mesh/sessions/:sessionId/workspace/apply-delta', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const query = (req.query ?? {}) as Record<string, string | undefined>
        const tenantId = query.tenantId?.trim() || 'default'
        const targetDir = query.targetWorkspaceDir?.trim()
          || workspaceManager.getBoundDirectory({ tenantId, sessionId: req.params.sessionId })
        if (!targetDir) {
          throw new MeshError('SYNC_FAILED', '目标会话未绑定工作区目录，请指定 targetWorkspaceDir。', 400)
        }
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        let deleted: string[] = []
        if (query.deleted) {
          try {
            const parsed = JSON.parse(query.deleted)
            if (Array.isArray(parsed)) deleted = parsed.filter((x): x is string => typeof x === 'string')
          } catch {
            /* ignore */
          }
        }
        const applied = applyWorkspaceDeltaArchive({
          targetDir,
          archiveBuffer: buf,
          deletedRelativePaths: deleted,
        })
        if (workspaceManager.getBoundDirectory({ tenantId, sessionId: req.params.sessionId }) !== path.resolve(targetDir)) {
          workspaceManager.bindSnapshot({ tenantId, sessionId: req.params.sessionId }, path.resolve(targetDir))
        }
        return reply.send({ code: 200, data: applied })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 9. Phase 3B: Single-writer ExecutionLease endpoints
    app.post('/api/v1/mesh/lease/acquire', async (req, reply) => {
      try {
        const peer = requireAuth(req, 'dispatch')
        const body = (req.body ?? {}) as {
          sessionId?: string
          ownerNodeId?: string
          ownerDisplayName?: string
          purpose?: ExecutionLeaseRecord['purpose']
          ttlMs?: number
          force?: boolean
        }
        if (!body.sessionId?.trim()) throw new MeshError('INVALID_INPUT', '缺少 sessionId。', 400)
        const lease = this.leases.acquire({
          sessionId: body.sessionId.trim(),
          ownerNodeId: body.ownerNodeId?.trim() || peer.nodeId,
          ownerDisplayName: body.ownerDisplayName?.trim() || peer.displayName,
          purpose: body.purpose ?? 'remote-dispatch',
          ttlMs: body.ttlMs,
          force: Boolean(body.force),
        })
        return reply.send({ code: 200, data: lease })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.post('/api/v1/mesh/lease/renew', async (req, reply) => {
      try {
        const peer = requireAuth(req, 'dispatch')
        const body = (req.body ?? {}) as { sessionId?: string; leaseId?: string; ttlMs?: number }
        if (!body.sessionId || !body.leaseId) throw new MeshError('INVALID_INPUT', '缺少 sessionId 或 leaseId。', 400)
        const renewed = this.leases.renew({
          sessionId: body.sessionId,
          leaseId: body.leaseId,
          ownerNodeId: peer.nodeId,
          ttlMs: body.ttlMs,
        })
        return reply.send({ code: 200, data: renewed })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.post('/api/v1/mesh/lease/release', async (req, reply) => {
      try {
        const peer = requireAuth(req, 'dispatch')
        const body = (req.body ?? {}) as { sessionId?: string; leaseId?: string; force?: boolean }
        if (!body.sessionId) throw new MeshError('INVALID_INPUT', '缺少 sessionId。', 400)
        const released = this.leases.release({
          sessionId: body.sessionId,
          leaseId: body.leaseId,
          ownerNodeId: peer.nodeId,
          force: Boolean(body.force),
        })
        return reply.send({ code: 200, data: { released } })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.get<{ Params: { sessionId: string } }>('/api/v1/mesh/lease/:sessionId', async (req, reply) => {
      try {
        requireAuth(req, 'view')
        return reply.send({ code: 200, data: this.leases.get(req.params.sessionId) })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 10. Phase 3B: Remote execution dispatch, live companion event stream & approval passthrough
    app.post('/api/v1/mesh/dispatch/run', async (req, reply) => {
      try {
        const peer = requireAuth(req, 'dispatch')
        const body = (req.body ?? {}) as {
          kind?: MeshDispatchRunRecord['kind']
          sessionId?: string
          prompt?: string
          agentRole?: string
          workspaceMode?: MeshDispatchRunRecord['workspaceMode']
          leaseEpoch?: number
        }
        if (!body.sessionId?.trim() || !body.prompt?.trim()) {
          throw new MeshError('INVALID_INPUT', '缺少 sessionId 或 prompt。', 400)
        }
        const sessionId = body.sessionId.trim()
        if (typeof body.leaseEpoch === 'number' && body.leaseEpoch > 0) {
          this.leases.assertFencingEpoch(sessionId, peer.nodeId, body.leaseEpoch)
        }
        const id = this.getIdentity()
        const cfg = this.store.readConfig()
        const run = this.dispatcher.startLocalExecution({
          kind: body.kind ?? 'remote-turn',
          sessionId,
          sourceNodeId: peer.nodeId,
          targetNodeId: id.nodeId,
          targetDisplayName: cfg.displayName,
          leaseEpoch: body.leaseEpoch ?? 0,
          prompt: body.prompt,
          agentRole: body.agentRole,
          workspaceMode: body.workspaceMode ?? 'none',
          onFinished: () => {
            this.leases.release({ sessionId, ownerNodeId: peer.nodeId })
          },
        })
        return reply.send({ code: 200, data: run })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.get<{ Params: { runId: string } }>('/api/v1/mesh/dispatch/:runId/events', async (req, reply) => {
      try {
        requireAuth(req, 'view')
        const query = (req.query ?? {}) as { afterSeq?: string }
        const afterSeq = Number(query.afterSeq ?? 0) || 0
        const run = this.dispatcher.getRun(req.params.runId)
        if (!run) throw new MeshError('DISPATCH_NOT_FOUND', `未找到任务 ${req.params.runId}。`, 404)
        const events = this.dispatcher.getEvents(req.params.runId, afterSeq)
        return reply.send({ code: 200, data: { run, events } })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.post<{ Params: { runId: string } }>('/api/v1/mesh/dispatch/:runId/approve', async (req, reply) => {
      try {
        const peer = requireAuth(req, 'dispatch')
        const body = (req.body ?? {}) as { approvalId?: string; approved?: boolean; reason?: string }
        if (!body.approvalId || typeof body.approved !== 'boolean') {
          throw new MeshError('INVALID_INPUT', '缺少 approvalId 或 approved 布尔值。', 400)
        }
        const resolved = this.dispatcher.resolveApproval({
          runId: req.params.runId,
          approvalId: body.approvalId,
          approved: body.approved,
          reason: body.reason,
          decidedByNodeId: peer.nodeId,
        })
        return reply.send({ code: 200, data: resolved })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.post<{ Params: { runId: string } }>('/api/v1/mesh/dispatch/:runId/cancel', async (req, reply) => {
      try {
        requireAuth(req, 'dispatch')
        const cancelled = this.dispatcher.cancel(req.params.runId)
        return reply.send({ code: 200, data: cancelled })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    // 11. Phase 3C: 512KB Chunked Resumable Transfer endpoints
    app.post('/api/v1/mesh/transfer/init', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const body = (req.body ?? {}) as {
          transferId?: string
          sessionId?: string
          kind?: ChunkedTransferSession['kind']
          totalBytes?: number
          chunkSize?: number
          wholeSha256?: string
        }
        if (!body.sessionId || typeof body.totalBytes !== 'number' || !body.wholeSha256) {
          throw new MeshError('TRANSFER_INVALID', '分片初始化缺少 sessionId、totalBytes 或 wholeSha256。', 400)
        }
        const session = this.transfers.initOrResume({
          transferId: body.transferId,
          sessionId: body.sessionId,
          kind: body.kind ?? 'session-bundle',
          totalBytes: body.totalBytes,
          chunkSize: body.chunkSize,
          wholeSha256: body.wholeSha256,
        })
        return reply.send({ code: 200, data: session })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.put<{ Params: { transferId: string; index: string } }>('/api/v1/mesh/transfer/:transferId/chunk/:index', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const query = (req.query ?? {}) as { sha256?: string }
        const chunkIndex = Number(req.params.index)
        const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        if (!query.sha256) throw new MeshError('TRANSFER_INVALID', '缺少分片 sha256 校验参数。', 400)
        const status = this.transfers.putChunk({
          transferId: req.params.transferId,
          chunkIndex,
          chunkSha256: query.sha256,
          data,
        })
        return reply.send({ code: 200, data: status })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })

    app.post<{ Params: { transferId: string } }>('/api/v1/mesh/transfer/:transferId/commit', async (req, reply) => {
      try {
        requireAuth(req, 'sync')
        const query = (req.query ?? {}) as Record<string, string | undefined>
        const tenantId = query.tenantId?.trim() || 'default'
        const { session, buffer } = this.transfers.assemble(req.params.transferId, true)
        if (session.kind === 'session-bundle' && query.autoImport === 'true') {
          const imported = await importSessionBundle(tenantId, buffer, {
            workspaceMode: (query.workspaceMode as 'auto' | 'direct-ref' | 'materialize' | 'skip') || 'auto',
            targetWorkspaceDir: query.targetWorkspaceDir,
            overwriteWorkspaceFiles: query.overwriteWorkspace === 'true',
            overwrite: query.asCopy !== 'true',
            asCopy: query.asCopy === 'true',
          })
          return reply.send({ code: 200, data: { transferId: session.transferId, totalBytes: buffer.byteLength, imported } })
        }
        return reply.send({
          code: 200,
          data: {
            transferId: session.transferId,
            sessionId: session.sessionId,
            kind: session.kind,
            totalBytes: buffer.byteLength,
            wholeSha256: session.wholeSha256,
          },
        })
      } catch (error) {
        return mapMeshError(reply, error)
      }
    })
  }

  private requirePeer(nodeId: string): TrustedPeerRecord {
    const peer = this.listPeers().find(p => p.nodeId === nodeId)
    if (!peer) {
      throw new MeshError('PEER_NOT_FOUND', `未找到已配对设备：${nodeId}`, 404)
    }
    return peer
  }

  private async signedPeerFetch(
    peer: TrustedPeerRecord,
    method: string,
    urlPath: string,
    init: RequestInit = {},
    timeoutMs = PEER_REQUEST_TIMEOUT_MS,
  ): Promise<{ endpoint: string; response: Response }> {
    const endpoints = peer.endpoints
    if (endpoints.length === 0) {
      throw new MeshError('PEER_UNREACHABLE', `设备「${peer.displayName}」没有可用网络地址。`, 503)
    }
    const id = this.getIdentity()
    let lastError: unknown = null

    for (const endpoint of endpoints) {
      try {
        const authHeader = createMeshAuthHeader({
          identity: id,
          targetNodeId: peer.nodeId,
          method,
          urlPath,
        })
        const headers = new Headers(init.headers)
        headers.set('x-aether-mesh-auth', authHeader)
        const response = await this.rawFetch(`${endpoint}${urlPath}`, {
          ...init,
          method,
          headers,
        }, timeoutMs)
        return { endpoint, response }
      } catch (error) {
        lastError = error
      }
    }

    // Fallback to Phase 3C E2EE Reverse WSS Relay when direct LAN HTTP endpoints are unreachable
    if (this.relay.isPeerOnline(peer.nodeId)) {
      const authHeader = createMeshAuthHeader({
        identity: id,
        targetNodeId: peer.nodeId,
        method,
        urlPath,
      })
      const flatHeaders: Record<string, string> = { 'x-aether-mesh-auth': authHeader }
      new Headers(init.headers).forEach((v, k) => { flatHeaders[k] = v })
      let bodyBuf: Buffer | undefined
      if (typeof init.body === 'string') bodyBuf = Buffer.from(init.body, 'utf8')
      else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body)

      const tunnelRes = await this.relay.tunnelRequest({
        toNodeId: peer.nodeId,
        method,
        path: urlPath,
        headers: flatHeaders,
        body: bodyBuf,
      })
      const payloadBuf = tunnelRes.bodyBase64 ? Buffer.from(tunnelRes.bodyBase64, 'base64') : Buffer.alloc(0)
      const response = new Response(new Uint8Array(payloadBuf), {
        status: tunnelRes.status,
        headers: tunnelRes.headers,
      })
      return { endpoint: `relay://${peer.nodeId}`, response }
    }

    throw new MeshError(
      'PEER_UNREACHABLE',
      `无法连接设备「${peer.displayName}」：${lastError instanceof Error ? lastError.message : String(lastError)}`,
      503,
    )
  }

  private async rawFetch(url: string, init: RequestInit, timeoutMs = PEER_REQUEST_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await fetch(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  private attachEngineProxyWebSocketUpgrade(app: FastifyInstance): void {
    const WS_PROXY_PREFIX = '/api/v1/mesh/engine-proxy'
    app.server.on('upgrade', (req, clientSocket, head) => {
      const rawUrl = req.url ?? ''
      if (!rawUrl.startsWith(`${WS_PROXY_PREFIX}/api/v1/terminal/ws/`)) {
        clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
        return
      }
      try {
        const id = this.getIdentity()
        this.verifier.verifyHeader({
          header: req.headers['x-aether-mesh-auth'] as string | undefined,
          localNodeId: id.nodeId,
          method: 'GET',
          urlPath: rawUrl,
          requiredTrust: 'dispatch',
          resolvePeer: (nodeId) => this.store.getPeer(nodeId),
        })
      } catch {
        clientSocket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
        return
      }
      const cfg = this.store.readConfig()
      const target = this.localEngineTarget
      if (cfg.role !== 'host' || !target) {
        clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
        return
      }

      const targetPath = rawUrl.slice(WS_PROXY_PREFIX.length)
      const upstreamSocket = net.connect(target.port, target.host, () => {
        const headerLines: string[] = [
          `GET ${targetPath} HTTP/1.1`,
          `Host: ${target.host}:${target.port}`,
        ]
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue
          const lower = k.toLowerCase()
          if (lower === 'host' || lower === 'x-aether-mesh-auth' || lower === 'x-aether-instance-token') continue
          const vals = Array.isArray(v) ? v : [v]
          for (const val of vals) headerLines.push(`${k}: ${val}`)
        }
        if (target.instanceToken) {
          headerLines.push(`x-aether-instance-token: ${target.instanceToken}`)
        }
        upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`)
        if (head && head.length > 0) upstreamSocket.write(head)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
      })
      const teardown = () => {
        if (!clientSocket.destroyed) clientSocket.destroy()
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      }
      upstreamSocket.on('error', teardown)
      clientSocket.on('error', teardown)
      upstreamSocket.on('close', teardown)
      clientSocket.on('close', teardown)
    })
  }

  private async syncDiscoveryState(): Promise<void> {
    const cfg = this.store.readConfig()
    if (!this.running || !cfg.mdnsEnabled || this.disableMulticast) {
      await this.discovery.stop().catch(() => { /* ignore */ })
      return
    }
    const id = this.getIdentity()
    await this.discovery.start({
      nodeId: id.nodeId,
      displayName: cfg.displayName,
      deviceClass: cfg.deviceClass,
      role: cfg.role,
      publicKeyFingerprint: id.publicKeyFingerprint,
      port: this.boundPort,
      pairingOpen: cfg.role === 'host' && this.pairing.isOpen(),
    })
  }

  private updateDiscoveryAnnouncement(): void {
    if (!this.running || !this.discovery.isActive()) return
    const cfg = this.store.readConfig()
    const id = this.getIdentity()
    this.discovery.updateAnnouncement({
      nodeId: id.nodeId,
      displayName: cfg.displayName,
      deviceClass: cfg.deviceClass,
      role: cfg.role,
      publicKeyFingerprint: id.publicKeyFingerprint,
      port: this.boundPort,
      pairingOpen: cfg.role === 'host' && this.pairing.isOpen(),
    })
  }
}

export const meshService = new MeshService()
