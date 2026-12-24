import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyWebsocket from '@fastify/websocket'
import {
  signWithNodeIdentity,
  verifyNodeSignature,
  type NodeIdentity,
} from '../portability/node-identity.js'
import { MeshError, type RelayStatusSnapshot } from './types.js'

/**
 * End-to-End Encrypted (E2EE) envelope routed through an untrusted WSS Relay Hub.
 * Uses ephemeral X25519 ECDH + HKDF-like SHA-256 key derivation + AES-256-GCM + Ed25519 sender signature.
 * The relay server only inspects `fromNodeId` and `toNodeId` and can never read plaintext payloads.
 */
export interface RelayE2EEEnvelope {
  kind: 'e2ee'
  envelopeId: string
  fromNodeId: string
  toNodeId: string
  /** Ephemeral X25519 SPKI DER (base64url) */
  ephPub: string
  /** 12-byte AES-GCM IV (base64url) */
  iv: string
  /** 16-byte AES-GCM Auth Tag (base64url) */
  tag: string
  /** Ciphertext (base64url) */
  ct: string
  /** Ed25519 signature over `${envelopeId}|${fromNodeId}|${toNodeId}|${ephPub}|${iv}|${tag}|${ct}` */
  sig: string
  timestamp: number
}

export interface RelayTunnelRequest {
  kind: 'rpc-req'
  reqId: string
  method: string
  path: string
  headers?: Record<string, string>
  bodyBase64?: string
}

export interface RelayTunnelResponse {
  kind: 'rpc-res'
  reqId: string
  status: number
  headers?: Record<string, string>
  bodyBase64?: string
}

export type RelayPlainPayload = RelayTunnelRequest | RelayTunnelResponse | { kind: 'ping'; ts: number }

export interface X25519KeyPair {
  publicKeyB64: string
  privateKeyDer: Buffer
}

export function generateEphemeralX25519(): X25519KeyPair {
  const pair = generateKeyPairSync('x25519')
  const pubDer = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const privDer = pair.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer
  return {
    publicKeyB64: pubDer.toString('base64url'),
    privateKeyDer: privDer,
  }
}

function envelopeSigningData(env: Omit<RelayE2EEEnvelope, 'sig'>): string {
  return `${env.envelopeId}|${env.fromNodeId}|${env.toNodeId}|${env.ephPub}|${env.iv}|${env.tag}|${env.ct}|${env.timestamp}`
}

export function sealRelayEnvelope(input: {
  senderIdentity: NodeIdentity
  toNodeId: string
  recipientX25519PubB64: string
  payload: RelayPlainPayload
}): RelayE2EEEnvelope {
  const eph = generateEphemeralX25519()
  const ephPriv = createPrivateKey({ key: eph.privateKeyDer, format: 'der', type: 'pkcs8' })
  const recipPub = createPublicKey({
    key: Buffer.from(input.recipientX25519PubB64, 'base64url'),
    format: 'der',
    type: 'spki',
  })
  const shared = diffieHellman({ privateKey: ephPriv, publicKey: recipPub })
  const aesKey = createHash('sha256')
    .update('aether-mesh-relay-e2ee-v1|')
    .update(shared)
    .digest()

  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
  const aad = Buffer.from(`${input.senderIdentity.nodeId}->${input.toNodeId}`, 'utf8')
  cipher.setAAD(aad)
  const plaintext = Buffer.from(JSON.stringify(input.payload), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()

  const unsigned: Omit<RelayE2EEEnvelope, 'sig'> = {
    kind: 'e2ee',
    envelopeId: `env_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    fromNodeId: input.senderIdentity.nodeId,
    toNodeId: input.toNodeId,
    ephPub: eph.publicKeyB64,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ciphertext.toString('base64url'),
    timestamp: Date.now(),
  }
  const sig = signWithNodeIdentity(envelopeSigningData(unsigned), input.senderIdentity)
  return { ...unsigned, sig }
}

export function openRelayEnvelope(input: {
  envelope: RelayE2EEEnvelope
  localNodeId: string
  localX25519PrivDer: Buffer
  senderEd25519PublicKey: string
}): RelayPlainPayload {
  const { envelope } = input
  if (envelope.toNodeId !== input.localNodeId) {
    throw new MeshError('UNAUTHORIZED', '中继信封目标节点与本机不匹配。', 403)
  }
  if (Math.abs(Date.now() - envelope.timestamp) > 120_000) {
    throw new MeshError('REPLAY_DETECTED', '中继信封时间戳已过期。', 401)
  }
  const { sig, ...unsigned } = envelope
  const validSig = verifyNodeSignature(envelopeSigningData(unsigned), sig, input.senderEd25519PublicKey)
  if (!validSig) {
    throw new MeshError('UNAUTHORIZED', '中继信封 Ed25519 签名验证失败。', 401)
  }

  const localPriv = createPrivateKey({ key: input.localX25519PrivDer, format: 'der', type: 'pkcs8' })
  const ephPub = createPublicKey({
    key: Buffer.from(envelope.ephPub, 'base64url'),
    format: 'der',
    type: 'spki',
  })
  const shared = diffieHellman({ privateKey: localPriv, publicKey: ephPub })
  const aesKey = createHash('sha256')
    .update('aether-mesh-relay-e2ee-v1|')
    .update(shared)
    .digest()

  const decipher = createDecipheriv('aes-256-gcm', aesKey, Buffer.from(envelope.iv, 'base64url'))
  decipher.setAAD(Buffer.from(`${envelope.fromNodeId}->${envelope.toNodeId}`, 'utf8'))
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'))
  const plain = Buffer.concat([
    decipher.update(Buffer.from(envelope.ct, 'base64url')),
    decipher.final(),
  ])
  return JSON.parse(plain.toString('utf8')) as RelayPlainPayload
}

interface HubClientRecord {
  nodeId: string
  x25519Pub: string
  socket: { send: (data: string) => void; close: () => void; readyState: number }
}

/**
 * Lightweight self-hostable reverse WSS Relay Hub for NAT-traversed IoT/edge peers.
 * Routes only opaque E2EE envelopes and presence announcements; holds zero decryption keys.
 */
export class MeshRelayHub {
  private app: FastifyInstance | null = null
  private port = 0
  private readonly clients = new Map<string, HubClientRecord>()
  /** Optional observer hook for security tests proving the hub never sees plaintext. */
  readonly forwardedFrames: string[] = []

  async start(options: { host?: string; port?: number } = {}): Promise<{ url: string; port: number }> {
    if (this.app) return { url: `ws://${options.host ?? '127.0.0.1'}:${this.port}/mesh-relay`, port: this.port }
    const app = Fastify({ logger: false })
    await app.register(fastifyWebsocket)

    app.get('/mesh-relay', { websocket: true }, (socket) => {
      let registeredNodeId: string | null = null

      socket.on('message', (raw: Buffer | string) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8')
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(text) as Record<string, unknown>
        } catch {
          return
        }

        if (msg.type === 'register' && typeof msg.nodeId === 'string' && typeof msg.x25519Pub === 'string') {
          registeredNodeId = msg.nodeId
          this.clients.set(registeredNodeId, {
            nodeId: registeredNodeId,
            x25519Pub: msg.x25519Pub,
            socket,
          })
          this.broadcastPresence()
          return
        }

        if (msg.type === 'forward' && msg.envelope && typeof msg.envelope === 'object') {
          const env = msg.envelope as RelayE2EEEnvelope
          if (!registeredNodeId || env.fromNodeId !== registeredNodeId) return
          this.forwardedFrames.push(text)
          if (this.forwardedFrames.length > 200) this.forwardedFrames.shift()
          const target = this.clients.get(env.toNodeId)
          if (target && target.socket.readyState === 1) {
            target.socket.send(JSON.stringify({ type: 'deliver', envelope: env }))
          } else if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'peer-offline', toNodeId: env.toNodeId, envelopeId: env.envelopeId }))
          }
          return
        }

        if (msg.type === 'ping' && socket.readyState === 1) {
          socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }))
        }
      })

      socket.on('close', () => {
        if (registeredNodeId && this.clients.get(registeredNodeId)?.socket === socket) {
          this.clients.delete(registeredNodeId)
          this.broadcastPresence()
        }
      })
    })

    const host = options.host ?? '127.0.0.1'
    await app.listen({ host, port: options.port ?? 0 })
    const addr = app.server.address()
    this.port = typeof addr === 'object' && addr ? addr.port : (options.port ?? 0)
    this.app = app
    return { url: `ws://${host}:${this.port}/mesh-relay`, port: this.port }
  }

  private broadcastPresence(): void {
    const peers = Array.from(this.clients.values()).map(c => ({
      nodeId: c.nodeId,
      x25519Pub: c.x25519Pub,
    }))
    const frame = JSON.stringify({ type: 'presence', peers })
    for (const c of this.clients.values()) {
      if (c.socket.readyState === 1) {
        try { c.socket.send(frame) } catch { /* ignore */ }
      }
    }
  }

  async stop(): Promise<void> {
    for (const c of this.clients.values()) {
      try { c.socket.close() } catch { /* ignore */ }
    }
    this.clients.clear()
    if (this.app) {
      await this.app.close()
      this.app = null
      this.port = 0
    }
  }
}

/**
 * Reverse WSS Relay Client maintaining a persistent outbound connection for NAT-traversed nodes.
 * Supports E2EE RPC tunneling + automatic peer online notifications for draining offline queues.
 */
export class MeshRelayClient {
  private readonly x25519 = generateEphemeralX25519()
  private ws: WebSocket | null = null
  private url: string | null = null
  private stopped = true
  private connected = false
  private connectedAt: number | undefined
  private reconnectAttempts = 0
  private lastError: string | undefined
  private reconnectTimer: NodeJS.Timeout | null = null
  private pingTimer: NodeJS.Timeout | null = null
  private readonly peerX25519 = new Map<string, string>()
  private readonly pendingRpc = new Map<string, {
    resolve: (res: RelayTunnelResponse) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
  }>()

  constructor(private readonly deps: {
    getIdentity: () => NodeIdentity
    resolvePeerPublicKey: (nodeId: string) => string | null
    onTunnelRequest: (fromNodeId: string, req: RelayTunnelRequest) => Promise<RelayTunnelResponse>
    onPeerOnline?: (nodeId: string) => void
  }) {}

  getStatus(): RelayStatusSnapshot {
    const localId = this.deps.getIdentity().nodeId
    return {
      enabled: !this.stopped && Boolean(this.url),
      url: this.url ?? undefined,
      connected: this.connected,
      connectedAt: this.connectedAt,
      reconnectAttempts: this.reconnectAttempts,
      onlinePeersViaRelay: Array.from(this.peerX25519.keys()).filter(id => id !== localId),
      lastError: this.lastError,
    }
  }

  isPeerOnline(nodeId: string): boolean {
    return this.connected && this.peerX25519.has(nodeId)
  }

  async connect(url: string): Promise<void> {
    const trimmed = url.trim()
    if (!/^wss?:\/\//i.test(trimmed)) {
      throw new MeshError('INVALID_INPUT', '中继地址必须以 ws:// 或 wss:// 开头。', 400)
    }
    this.disconnect()
    this.url = trimmed
    this.stopped = false
    this.reconnectAttempts = 0
    await this.openSocket()
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve) => {
      if (this.stopped || !this.url) {
        resolve()
        return
      }
      let settled = false
      const finish = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }

      const ws = new WebSocket(this.url)
      this.ws = ws

      ws.addEventListener('open', () => {
        this.connected = true
        this.connectedAt = Date.now()
        this.reconnectAttempts = 0
        this.lastError = undefined
        const identity = this.deps.getIdentity()
        ws.send(JSON.stringify({
          type: 'register',
          nodeId: identity.nodeId,
          x25519Pub: this.x25519.publicKeyB64,
        }))
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
          }
        }, 25_000)
        finish()
      })

      ws.addEventListener('message', (event) => {
        const text = typeof event.data === 'string' ? event.data : String(event.data)
        void this.handleMessage(text)
      })

      ws.addEventListener('error', () => {
        this.lastError = '中继 WebSocket 连接异常'
        finish()
      })

      ws.addEventListener('close', () => {
        this.connected = false
        if (this.pingTimer) {
          clearInterval(this.pingTimer)
          this.pingTimer = null
        }
        finish()
        if (!this.stopped) {
          this.scheduleReconnect()
        }
      })
    })
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return
    this.reconnectAttempts += 1
    const delay = Math.min(30_000, 1_000 * Math.pow(2, Math.min(5, this.reconnectAttempts - 1)))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.openSocket()
    }, delay)
  }

  private async handleMessage(text: string): Promise<void> {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }

    if (msg.type === 'presence' && Array.isArray(msg.peers)) {
      const localId = this.deps.getIdentity().nodeId
      const prev = new Set(this.peerX25519.keys())
      this.peerX25519.clear()
      for (const item of msg.peers) {
        if (item && typeof item === 'object' && typeof (item as any).nodeId === 'string' && typeof (item as any).x25519Pub === 'string') {
          const nid = (item as any).nodeId as string
          this.peerX25519.set(nid, (item as any).x25519Pub as string)
          if (nid !== localId && !prev.has(nid)) {
            this.deps.onPeerOnline?.(nid)
          }
        }
      }
      return
    }

    if (msg.type === 'deliver' && msg.envelope && typeof msg.envelope === 'object') {
      const envelope = msg.envelope as RelayE2EEEnvelope
      const senderPub = this.deps.resolvePeerPublicKey(envelope.fromNodeId)
      if (!senderPub) return
      let plain: RelayPlainPayload
      try {
        plain = openRelayEnvelope({
          envelope,
          localNodeId: this.deps.getIdentity().nodeId,
          localX25519PrivDer: this.x25519.privateKeyDer,
          senderEd25519PublicKey: senderPub,
        })
      } catch {
        return
      }

      if (plain.kind === 'rpc-res') {
        const waiter = this.pendingRpc.get(plain.reqId)
        if (waiter) {
          clearTimeout(waiter.timer)
          this.pendingRpc.delete(plain.reqId)
          waiter.resolve(plain)
        }
        return
      }

      if (plain.kind === 'rpc-req') {
        const response = await this.deps.onTunnelRequest(envelope.fromNodeId, plain).catch((err): RelayTunnelResponse => ({
          kind: 'rpc-res',
          reqId: plain.reqId,
          status: 500,
          headers: { 'content-type': 'application/json' },
          bodyBase64: Buffer.from(JSON.stringify({ message: err instanceof Error ? err.message : String(err) })).toString('base64'),
        }))
        const recipX25519 = this.peerX25519.get(envelope.fromNodeId)
        if (recipX25519 && this.ws && this.ws.readyState === WebSocket.OPEN) {
          const replyEnv = sealRelayEnvelope({
            senderIdentity: this.deps.getIdentity(),
            toNodeId: envelope.fromNodeId,
            recipientX25519PubB64: recipX25519,
            payload: response,
          })
          this.ws.send(JSON.stringify({ type: 'forward', envelope: replyEnv }))
        }
      }
    }
  }

  /** Send an end-to-end encrypted HTTP-like RPC request through the reverse WSS relay. */
  async tunnelRequest(input: {
    toNodeId: string
    method: string
    path: string
    headers?: Record<string, string>
    body?: Buffer
    timeoutMs?: number
  }): Promise<RelayTunnelResponse> {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new MeshError('RELAY_UNAVAILABLE', '反向 WSS 中继尚未连接。', 503)
    }
    const recipX25519 = this.peerX25519.get(input.toNodeId)
    if (!recipX25519) {
      throw new MeshError('PEER_UNREACHABLE', `目标节点 ${input.toNodeId} 当前未在线于中继网关。`, 503)
    }
    const reqId = `rpc_${randomUUID().replace(/-/g, '').slice(0, 14)}`
    const envelope = sealRelayEnvelope({
      senderIdentity: this.deps.getIdentity(),
      toNodeId: input.toNodeId,
      recipientX25519PubB64: recipX25519,
      payload: {
        kind: 'rpc-req',
        reqId,
        method: input.method,
        path: input.path,
        headers: input.headers,
        ...(input.body ? { bodyBase64: input.body.toString('base64') } : {}),
      },
    })

    return new Promise<RelayTunnelResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(reqId)
        reject(new MeshError('PEER_UNREACHABLE', '中继隧道请求超时。', 504))
      }, input.timeoutMs ?? 20_000)

      this.pendingRpc.set(reqId, { resolve, reject, timer })
      this.ws!.send(JSON.stringify({ type: 'forward', envelope }))
    })
  }

  disconnect(): void {
    this.stopped = true
    this.connected = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    for (const [id, waiter] of this.pendingRpc.entries()) {
      clearTimeout(waiter.timer)
      waiter.reject(new MeshError('RELAY_UNAVAILABLE', '中继连接已断开。', 503))
      this.pendingRpc.delete(id)
    }
    if (this.ws) {
      try { this.ws.close() } catch { /* ignore */ }
      this.ws = null
    }
    this.peerX25519.clear()
  }
}
