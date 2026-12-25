import { randomBytes } from 'node:crypto'
import { signWithNodeIdentity, verifyNodeSignature, type NodeIdentity } from '../portability/node-identity.js'
import { MeshError, type PeerTrustLevel, type TrustedPeerRecord } from './types.js'

const TRUST_RANK: Record<PeerTrustLevel, number> = {
  view: 1,
  sync: 2,
  dispatch: 3,
}

export interface MeshAuthClaims {
  iss: string
  aud: string
  iat: number
  exp: number
  jti: string
  m: string
  p: string
}

const TOKEN_PREFIX = 'Aether-Node '
const MAX_CLOCK_SKEW_MS = 120_000
const MAX_TOKEN_TTL_MS = 120_000
const REPLAY_TTL_MS = 180_000

export function hasRequiredTrust(actual: PeerTrustLevel, required: PeerTrustLevel): boolean {
  return TRUST_RANK[actual] >= TRUST_RANK[required]
}

export function createMeshAuthHeader(params: {
  identity: Pick<NodeIdentity, 'nodeId' | 'privateKey'>
  targetNodeId: string
  method: string
  urlPath: string
  ttlMs?: number
}): string {
  const now = Date.now()
  const claims: MeshAuthClaims = {
    iss: params.identity.nodeId,
    aud: params.targetNodeId,
    iat: now,
    exp: now + (params.ttlMs ?? 60_000),
    jti: randomBytes(12).toString('base64url'),
    m: params.method.toUpperCase(),
    p: params.urlPath.split('?')[0],
  }
  const encodedClaims = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signature = signWithNodeIdentity(encodedClaims, params.identity)
  return `${TOKEN_PREFIX}${encodedClaims}.${signature}`
}

export class MeshAuthVerifier {
  private readonly seenNonces = new Map<string, number>()

  verifyHeader(params: {
    header: string | undefined
    localNodeId: string
    method: string
    urlPath: string
    requiredTrust: PeerTrustLevel
    resolvePeer: (nodeId: string) => TrustedPeerRecord | null
  }): TrustedPeerRecord {
    const raw = params.header?.trim()
    if (!raw || !raw.startsWith(TOKEN_PREFIX)) {
      throw new MeshError('UNAUTHORIZED', '缺少有效的节点签名凭据。', 401)
    }
    const token = raw.slice(TOKEN_PREFIX.length)
    const dot = token.indexOf('.')
    if (dot <= 0 || dot >= token.length - 1) {
      throw new MeshError('UNAUTHORIZED', '节点签名凭据格式错误。', 401)
    }
    const encodedClaims = token.slice(0, dot)
    const signature = token.slice(dot + 1)

    let claims: MeshAuthClaims
    try {
      claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8')) as MeshAuthClaims
    } catch {
      throw new MeshError('UNAUTHORIZED', '无法解析节点签名声明。', 401)
    }

    if (
      !claims
      || typeof claims.iss !== 'string'
      || typeof claims.aud !== 'string'
      || typeof claims.iat !== 'number'
      || typeof claims.exp !== 'number'
      || typeof claims.jti !== 'string'
      || typeof claims.m !== 'string'
      || typeof claims.p !== 'string'
    ) {
      throw new MeshError('UNAUTHORIZED', '节点签名声明缺少必要字段。', 401)
    }

    const now = Date.now()
    const tokenTtl = claims.exp - claims.iat
    if (
      tokenTtl <= 0
      || tokenTtl > MAX_TOKEN_TTL_MS
      || Math.abs(claims.iat - now) > MAX_CLOCK_SKEW_MS
      || claims.exp < now - MAX_CLOCK_SKEW_MS
    ) {
      throw new MeshError('UNAUTHORIZED', '节点签名已过期或两台设备时钟偏移超过 2 分钟，请校准系统时间后重试。', 401)
    }
    if (claims.aud !== params.localNodeId && claims.aud !== '*') {
      throw new MeshError('UNAUTHORIZED', '节点签名目标与当前节点不匹配。', 401)
    }
    if (claims.m !== params.method.toUpperCase() || claims.p !== params.urlPath.split('?')[0]) {
      throw new MeshError('UNAUTHORIZED', '节点签名与当前请求方法或路径不匹配。', 401)
    }

    const peer = params.resolvePeer(claims.iss)
    if (!peer) {
      throw new MeshError('UNAUTHORIZED', '未配对的节点无权访问。', 401)
    }

    if (!verifyNodeSignature(encodedClaims, signature, peer.publicKey)) {
      throw new MeshError('UNAUTHORIZED', '节点 Ed25519 签名验证失败。', 401)
    }

    // Anti-replay check (only after signature passes to prevent memory exhaustion by unauthenticated callers)
    this.gcNonces(now)
    const nonceKey = `${claims.iss}:${claims.jti}`
    if (this.seenNonces.has(nonceKey)) {
      throw new MeshError('REPLAY_DETECTED', '检测到重复请求令牌，已拒绝。', 401)
    }
    this.seenNonces.set(nonceKey, now + REPLAY_TTL_MS)

    if (!hasRequiredTrust(peer.trustLevel, params.requiredTrust)) {
      throw new MeshError(
        'FORBIDDEN_TRUST_LEVEL',
        `当前设备权限为 ${peer.trustLevel}，需要 ${params.requiredTrust} 权限。`,
        403,
      )
    }

    return peer
  }

  private gcNonces(now: number): void {
    if (this.seenNonces.size < 256) return
    for (const [k, exp] of this.seenNonces) {
      if (exp <= now) this.seenNonces.delete(k)
    }
  }
}
