import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveGlobalDir, sha256Hex } from './storage-paths.js'

export interface NodeIdentity {
  version: 1
  nodeId: string
  machineFingerprint: string
  createdAt: number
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
  try {
    const stat = fs.lstatSync(file)
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<NodeIdentity>
      if (
        parsed
        && parsed.version === 1
        && typeof parsed.nodeId === 'string' && parsed.nodeId.length >= 8
        && typeof parsed.machineFingerprint === 'string' && parsed.machineFingerprint.startsWith('sha256:')
        && typeof parsed.createdAt === 'number'
      ) {
        return parsed as NodeIdentity
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      /* regenerate safely below */
    }
  }

  const nodeId = randomUUID()
  const identity: NodeIdentity = {
    version: 1,
    nodeId,
    machineFingerprint: computeMachineFingerprint(nodeId),
    createdAt: Date.now(),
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
