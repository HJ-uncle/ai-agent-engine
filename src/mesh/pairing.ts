import { randomInt, timingSafeEqual } from 'node:crypto'
import { computePublicKeyFingerprint, signWithNodeIdentity, verifyNodeSignature, type NodeIdentity } from '../portability/node-identity.js'
import { MeshError, type DeviceClass, type PairingTicket, type PeerTrustLevel, type TrustedPeerRecord } from './types.js'

const PAIRING_TTL_MS = 120_000
const MAX_PAIRING_ATTEMPTS = 5

export interface PairingHandshakeRequest {
  code: string
  initiator: {
    nodeId: string
    displayName: string
    deviceClass: DeviceClass
    publicKey: string
    endpoints: string[]
    tags: string[]
  }
  timestamp: number
  /** Ed25519 signature over `${code}:${initiator.nodeId}:${timestamp}` proving private key possession */
  signature: string
}

export interface PairingHandshakeResponse {
  responder: {
    nodeId: string
    displayName: string
    deviceClass: DeviceClass
    publicKey: string
    publicKeyFingerprint: string
    endpoints: string[]
    tags: string[]
  }
  timestamp: number
  signature: string
}

interface ActiveTicketState {
  ticket: PairingTicket
  trustLevel: PeerTrustLevel
  attempts: number
}

export function buildPairUrl(endpoint: string, code: string, nodeId: string, fingerprint: string): string {
  const params = new URLSearchParams({
    endpoint,
    code,
    nodeId,
    fp: fingerprint,
  })
  return `aether://pair?${params.toString()}`
}

export function parsePairUrl(raw: string): { endpoint: string; code: string; nodeId?: string; fingerprint?: string } | null {
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith('aether://pair')) return null
  try {
    const u = new URL(trimmed)
    const endpoint = u.searchParams.get('endpoint')?.trim() ?? ''
    const code = u.searchParams.get('code')?.trim() ?? ''
    if (!endpoint || !/^\d{6}$/.test(code)) return null
    return {
      endpoint,
      code,
      nodeId: u.searchParams.get('nodeId')?.trim() || undefined,
      fingerprint: u.searchParams.get('fp')?.trim() || undefined,
    }
  } catch {
    return null
  }
}

export class PairingManager {
  private active: ActiveTicketState | null = null

  openPairing(params: {
    nodeId: string
    displayName: string
    deviceClass: DeviceClass
    publicKeyFingerprint: string
    endpoint: string
    trustLevel: PeerTrustLevel
    ttlMs?: number
  }): PairingTicket {
    const now = Date.now()
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const ticket: PairingTicket = {
      code,
      nodeId: params.nodeId,
      displayName: params.displayName,
      deviceClass: params.deviceClass,
      publicKeyFingerprint: params.publicKeyFingerprint,
      endpoint: params.endpoint,
      pairUrl: buildPairUrl(params.endpoint, code, params.nodeId, params.publicKeyFingerprint),
      createdAt: now,
      expiresAt: now + (params.ttlMs ?? PAIRING_TTL_MS),
    }
    this.active = {
      ticket,
      trustLevel: params.trustLevel,
      attempts: 0,
    }
    return ticket
  }

  getActiveTicket(): PairingTicket | null {
    if (!this.active) return null
    if (Date.now() >= this.active.ticket.expiresAt) {
      this.active = null
      return null
    }
    return this.active.ticket
  }

  closePairing(): void {
    this.active = null
  }

  isOpen(): boolean {
    return this.getActiveTicket() !== null
  }

  acceptHandshake(
    req: PairingHandshakeRequest,
    localIdentity: NodeIdentity,
    localMeta: {
      displayName: string
      deviceClass: DeviceClass
      endpoints: string[]
      tags: string[]
    },
  ): { peerRecord: TrustedPeerRecord; response: PairingHandshakeResponse } {
    const current = this.active
    const now = Date.now()
    if (!current || now >= current.ticket.expiresAt) {
      this.active = null
      throw new MeshError('PAIRING_CLOSED', '当前设备未开启配对或配对码已过期。', 403)
    }

    if (typeof req.code !== 'string' || !/^\d{6}$/.test(req.code.trim())) {
      current.attempts += 1
      if (current.attempts >= MAX_PAIRING_ATTEMPTS) {
        this.active = null
        throw new MeshError('PAIRING_LOCKED', '配对码错误次数过多，已自动关闭配对。', 429)
      }
      throw new MeshError('PAIRING_INVALID', '配对码格式无效。', 401)
    }

    const expectedBuf = Buffer.from(current.ticket.code, 'utf8')
    const providedBuf = Buffer.from(req.code.trim(), 'utf8')
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      current.attempts += 1
      if (current.attempts >= MAX_PAIRING_ATTEMPTS) {
        this.active = null
        throw new MeshError('PAIRING_LOCKED', '配对码连续错误过多，请重新生成配对码。', 429)
      }
      throw new MeshError('PAIRING_INVALID', '配对码不正确。', 401)
    }

    if (!req.initiator || typeof req.initiator.nodeId !== 'string' || typeof req.initiator.publicKey !== 'string') {
      throw new MeshError('INVALID_INPUT', '配对发起方身份信息不完整。', 400)
    }
    if (req.initiator.nodeId === localIdentity.nodeId) {
      throw new MeshError('INVALID_INPUT', '不能与本机自身进行配对。', 400)
    }
    if (Math.abs(now - Number(req.timestamp || 0)) > 120_000) {
      throw new MeshError('PAIRING_INVALID', '两台设备系统时间相差超过 2 分钟，请先校准系统时间后重试。', 401)
    }

    const proof = `${current.ticket.code}:${req.initiator.nodeId}:${req.timestamp}`
    if (!verifyNodeSignature(proof, req.signature, req.initiator.publicKey)) {
      throw new MeshError('PAIRING_INVALID', '发起方身份签名校验失败。', 401)
    }

    const peerRecord: TrustedPeerRecord = {
      nodeId: req.initiator.nodeId,
      displayName: req.initiator.displayName || req.initiator.nodeId,
      deviceClass: req.initiator.deviceClass === 'server' || req.initiator.deviceClass === 'iot-edge' ? req.initiator.deviceClass : 'desktop',
      relation: 'client',
      publicKey: req.initiator.publicKey,
      publicKeyFingerprint: computePublicKeyFingerprint(req.initiator.publicKey),
      trustLevel: current.trustLevel,
      endpoints: Array.isArray(req.initiator.endpoints) ? req.initiator.endpoints : [],
      tags: Array.isArray(req.initiator.tags) ? req.initiator.tags : [],
      pairedAt: now,
      lastSeenAt: now,
    }

    const respTimestamp = Date.now()
    const respProof = `${current.ticket.code}:${localIdentity.nodeId}:${req.initiator.nodeId}:${respTimestamp}`
    const response: PairingHandshakeResponse = {
      responder: {
        nodeId: localIdentity.nodeId,
        displayName: localMeta.displayName,
        deviceClass: localMeta.deviceClass,
        publicKey: localIdentity.publicKey,
        publicKeyFingerprint: localIdentity.publicKeyFingerprint,
        endpoints: localMeta.endpoints,
        tags: localMeta.tags,
      },
      timestamp: respTimestamp,
      signature: signWithNodeIdentity(respProof, localIdentity),
    }

    // One-time code consumed on successful pairing
    this.active = null
    return { peerRecord, response }
  }
}

export function buildHandshakeRequest(params: {
  code: string
  identity: NodeIdentity
  displayName: string
  deviceClass: DeviceClass
  endpoints: string[]
  tags: string[]
}): PairingHandshakeRequest {
  const timestamp = Date.now()
  const cleanCode = params.code.trim()
  const proof = `${cleanCode}:${params.identity.nodeId}:${timestamp}`
  return {
    code: cleanCode,
    initiator: {
      nodeId: params.identity.nodeId,
      displayName: params.displayName,
      deviceClass: params.deviceClass,
      publicKey: params.identity.publicKey,
      endpoints: params.endpoints,
      tags: params.tags,
    },
    timestamp,
    signature: signWithNodeIdentity(proof, params.identity),
  }
}

export function verifyHandshakeResponse(params: {
  code: string
  localNodeId: string
  response: PairingHandshakeResponse
}): void {
  const r = params.response
  if (!r?.responder?.nodeId || !r.responder.publicKey || !r.signature) {
    throw new MeshError('PAIRING_INVALID', '对端配对响应格式不完整。', 502)
  }
  if (Math.abs(Date.now() - Number(r.timestamp || 0)) > 120_000) {
    throw new MeshError('PAIRING_INVALID', '两台设备系统时间相差超过 2 分钟，请先校准系统时间后重试。', 401)
  }
  const proof = `${params.code.trim()}:${r.responder.nodeId}:${params.localNodeId}:${r.timestamp}`
  if (!verifyNodeSignature(proof, r.signature, r.responder.publicKey)) {
    throw new MeshError('PAIRING_INVALID', '对端配对签名校验失败，已中止配对。', 401)
  }
}
