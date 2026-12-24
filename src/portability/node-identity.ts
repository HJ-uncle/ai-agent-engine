import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto'
import { resolveGlobalDir, sha256Hex } from './storage-paths.js'

export interface NodeIdentity {
  version: 1 | 2
  nodeId: string
  machineFingerprint: string
  createdAt: number
  /** Ed25519 SPKI DER encoded as base64url (present on v2+). */
  publicKey: string
  /** Ed25519 PKCS8 DER encoded as base64url (present on v2+, never transmitted). */
  privateKey: string
  /** Short 16-hex SHA-256 fingerprint of publicKey for pairing / mDNS display. */
  publicKeyFingerprint: string
}

function generateEd25519Pair(): { publicKey: string; privateKey: string; publicKeyFingerprint: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer
  const pubB64 = pubDer.toString('base64url')
  const privB64 = privDer.toString('base64url')
  const publicKeyFingerprint = sha256Hex(pubDer).slice(0, 16)
  return { publicKey: pubB64, privateKey: privB64, publicKeyFingerprint }
}

export function computePublicKeyFingerprint(publicKeyBase64Url: string): string {
  const der = Buffer.from(publicKeyBase64Url, 'base64url')
  return sha256Hex(der).slice(0, 16)
}

export function signWithNodeIdentity(data: Buffer | string, identity: Pick<NodeIdentity, 'privateKey'>): string {
  const key = createPrivateKey({
    key: Buffer.from(identity.privateKey, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  })
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  return cryptoSign(null, payload, key).toString('base64url')
}

export function verifyNodeSignature(
  data: Buffer | string,
  signatureBase64Url: string,
  publicKeyBase64Url: string,
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyBase64Url, 'base64url'),
      format: 'der',
      type: 'spki',
    })
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    const sig = Buffer.from(signatureBase64Url, 'base64url')
    return cryptoVerify(null, payload, key, sig)
  } catch {
    return false
  }
}

function computeMachineFingerprint(saltNodeId: string): string {
  // Stable host identity combining OS traits + persisted nodeId so two different
  // machines never collide while the same machine consistently hits L1 direct-ref.
  const raw = JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    homedir: path.resolve(os.homedir()),
    salt: saltNodeId,
  })
  return `sha256:${sha256Hex(raw)}`
}

export function getOrCreateNodeIdentity(globalDirOverride?: string): NodeIdentity {
  const dir = globalDirOverride ? path.resolve(globalDirOverride) : resolveGlobalDir()
  const file = path.join(dir, 'node-identity.json')
  let existingV1: { nodeId: string; machineFingerprint: string; createdAt: number } | null = null

  try {
    const stat = fs.lstatSync(file)
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<NodeIdentity>
      if (
        parsed
        && typeof parsed.nodeId === 'string' && parsed.nodeId.length >= 8
        && typeof parsed.machineFingerprint === 'string' && parsed.machineFingerprint.startsWith('sha256:')
        && typeof parsed.createdAt === 'number'
      ) {
        if (
          parsed.version === 2
          && typeof parsed.publicKey === 'string' && parsed.publicKey.length > 20
          && typeof parsed.privateKey === 'string' && parsed.privateKey.length > 20
          && typeof parsed.publicKeyFingerprint === 'string' && parsed.publicKeyFingerprint.length === 16
        ) {
          return parsed as NodeIdentity
        }
        if (parsed.version === 1) {
          // Smoothly upgrade v1 identity to v2 while preserving original nodeId & machineFingerprint
          existingV1 = {
            nodeId: parsed.nodeId,
            machineFingerprint: parsed.machineFingerprint,
            createdAt: parsed.createdAt,
          }
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      /* regenerate safely below */
    }
  }

  const keys = generateEd25519Pair()
  const nodeId = existingV1?.nodeId ?? randomUUID()
  const identity: NodeIdentity = {
    version: 2,
    nodeId,
    machineFingerprint: existingV1?.machineFingerprint ?? computeMachineFingerprint(nodeId),
    createdAt: existingV1?.createdAt ?? Date.now(),
    ...keys,
  }

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(identity, null, 2) + '\n', 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.renameSync(tmp, file)
    } catch {
      fs.rmSync(tmp, { force: true })
    }
  } catch {
    // Read-only / restricted environments still get a deterministic in-process identity.
  }

  return identity
}
