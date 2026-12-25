import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveGlobalDir } from '../portability/storage-paths.js'
import type { DeviceClass, MeshConfig, MeshNodeRole, PeerTrustLevel, PeerWakeupConfig, TrustedPeerRecord } from './types.js'

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, filePath)
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

function inferDefaultDeviceClass(): DeviceClass {
  if (process.env.AETHER_DEVICE_CLASS === 'iot-edge' || process.env.AETHER_DEVICE_CLASS === 'server' || process.env.AETHER_DEVICE_CLASS === 'desktop') {
    return process.env.AETHER_DEVICE_CLASS
  }
  if (process.env.AETHER_DESKTOP_OWNED === '1') return 'desktop'
  if (process.platform === 'linux' && (process.arch === 'arm' || process.arch === 'arm64')) {
    return os.totalmem() <= 4 * 1024 * 1024 * 1024 ? 'iot-edge' : 'server'
  }
  return process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'server' : 'desktop'
}

export function defaultMeshConfig(): MeshConfig {
  return {
    version: 1,
    enabled: false,
    role: 'host',
    displayName: os.hostname() || 'aether-node',
    deviceClass: inferDefaultDeviceClass(),
    listenHost: '0.0.0.0',
    listenPort: 0,
    mdnsEnabled: true,
    tags: [],
    defaultTrustLevel: 'dispatch',
  }
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32)
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
      if (out.length >= 16) break
    }
  }
  return out
}

function normalizeEndpoint(raw: string): string | null {
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    return `${u.protocol}//${u.host}`
  } catch {
    return null
  }
}

export class MeshPeerStore {
  private readonly dir: string
  private readonly configPath: string
  private readonly peersPath: string
  private lastKnownPeers: TrustedPeerRecord[] | null = null

  constructor(globalDirOverride?: string) {
    this.dir = globalDirOverride ? path.resolve(globalDirOverride) : resolveGlobalDir()
    this.configPath = path.join(this.dir, 'mesh-config.json')
    this.peersPath = path.join(this.dir, 'peers.json')
  }

  readConfig(): MeshConfig {
    const defaults = defaultMeshConfig()
    try {
      const stat = fs.lstatSync(this.configPath)
      if (!stat.isFile() || stat.isSymbolicLink()) return defaults
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<MeshConfig>
      return {
        version: 1,
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
        role: parsed.role === 'client' || parsed.role === 'host' ? parsed.role : defaults.role,
        displayName: typeof parsed.displayName === 'string' && parsed.displayName.trim()
          ? parsed.displayName.trim().slice(0, 64)
          : defaults.displayName,
        deviceClass: parsed.deviceClass === 'desktop' || parsed.deviceClass === 'server' || parsed.deviceClass === 'iot-edge'
          ? parsed.deviceClass
          : defaults.deviceClass,
        listenHost: typeof parsed.listenHost === 'string' && parsed.listenHost.trim()
          ? parsed.listenHost.trim()
          : defaults.listenHost,
        listenPort: typeof parsed.listenPort === 'number' && Number.isInteger(parsed.listenPort) && parsed.listenPort >= 0 && parsed.listenPort <= 65535
          ? parsed.listenPort
          : defaults.listenPort,
        mdnsEnabled: typeof parsed.mdnsEnabled === 'boolean' ? parsed.mdnsEnabled : defaults.mdnsEnabled,
        tags: sanitizeTags(parsed.tags),
        defaultTrustLevel: parsed.defaultTrustLevel === 'view' || parsed.defaultTrustLevel === 'sync' || parsed.defaultTrustLevel === 'dispatch'
          ? parsed.defaultTrustLevel
          : defaults.defaultTrustLevel,
        relayUrl: typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() ? parsed.relayUrl.trim() : undefined,
        relayEnabled: typeof parsed.relayEnabled === 'boolean' ? parsed.relayEnabled : false,
        maxBandwidthBps: typeof parsed.maxBandwidthBps === 'number' && Number.isFinite(parsed.maxBandwidthBps) && parsed.maxBandwidthBps >= 0
          ? Math.trunc(parsed.maxBandwidthBps)
          : 0,
      }
    } catch {
      return defaults
    }
  }

  updateConfig(patch: Partial<Omit<MeshConfig, 'version'>>): MeshConfig {
    const current = this.readConfig()
    const next: MeshConfig = {
      version: 1,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      role: (patch.role === 'host' || patch.role === 'client' ? patch.role : current.role) as MeshNodeRole,
      displayName: typeof patch.displayName === 'string' && patch.displayName.trim()
        ? patch.displayName.trim().slice(0, 64)
        : current.displayName,
      deviceClass: patch.deviceClass === 'desktop' || patch.deviceClass === 'server' || patch.deviceClass === 'iot-edge'
        ? patch.deviceClass
        : current.deviceClass,
      listenHost: typeof patch.listenHost === 'string' && patch.listenHost.trim()
        ? patch.listenHost.trim()
        : current.listenHost,
      listenPort: typeof patch.listenPort === 'number' && Number.isInteger(patch.listenPort) && patch.listenPort >= 0 && patch.listenPort <= 65535
        ? patch.listenPort
        : current.listenPort,
      mdnsEnabled: typeof patch.mdnsEnabled === 'boolean' ? patch.mdnsEnabled : current.mdnsEnabled,
      tags: patch.tags !== undefined ? sanitizeTags(patch.tags) : current.tags,
      defaultTrustLevel: patch.defaultTrustLevel === 'view' || patch.defaultTrustLevel === 'sync' || patch.defaultTrustLevel === 'dispatch'
        ? patch.defaultTrustLevel
        : current.defaultTrustLevel,
      relayUrl: patch.relayUrl !== undefined
        ? (typeof patch.relayUrl === 'string' && patch.relayUrl.trim() ? patch.relayUrl.trim() : undefined)
        : current.relayUrl,
      relayEnabled: typeof patch.relayEnabled === 'boolean' ? patch.relayEnabled : current.relayEnabled,
      maxBandwidthBps: typeof patch.maxBandwidthBps === 'number' && Number.isFinite(patch.maxBandwidthBps) && patch.maxBandwidthBps >= 0
        ? Math.trunc(patch.maxBandwidthBps)
        : current.maxBandwidthBps,
    }
    writeJsonAtomic(this.configPath, next)
    return next
  }

  listPeers(): TrustedPeerRecord[] {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const stat = fs.lstatSync(this.peersPath)
        if (!stat.isFile() || stat.isSymbolicLink()) return []
        const parsed = JSON.parse(fs.readFileSync(this.peersPath, 'utf8')) as { version?: number; peers?: TrustedPeerRecord[] }
        if (!Array.isArray(parsed.peers)) return []
        const valid = parsed.peers.filter(p =>
          p && typeof p.nodeId === 'string' && typeof p.publicKey === 'string' && p.nodeId.length >= 8,
        )
        this.lastKnownPeers = valid
        return valid
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          this.lastKnownPeers = []
          return []
        }
        // On Windows, concurrent atomic renameSync can briefly raise EPERM/EBUSY/EACCES.
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          continue
        }
        return this.lastKnownPeers ? [...this.lastKnownPeers] : []
      }
    }
    return this.lastKnownPeers ? [...this.lastKnownPeers] : []
  }

  getPeer(nodeId: string): TrustedPeerRecord | null {
    return this.listPeers().find(p => p.nodeId === nodeId) ?? null
  }

  upsertPeer(record: TrustedPeerRecord): TrustedPeerRecord {
    const peers = this.listPeers()
    const normalizedEndpoints = Array.from(
      new Set(record.endpoints.map(normalizeEndpoint).filter((x): x is string => Boolean(x))),
    ).slice(0, 8)
    const clean: TrustedPeerRecord = {
      ...record,
      displayName: (record.displayName || record.nodeId).trim().slice(0, 64),
      endpoints: normalizedEndpoints,
      tags: sanitizeTags(record.tags),
    }
    const idx = peers.findIndex(p => p.nodeId === clean.nodeId)
    if (idx >= 0) {
      const mergedEndpoints = Array.from(new Set([...clean.endpoints, ...peers[idx].endpoints])).slice(0, 8)
      peers[idx] = { ...peers[idx], ...clean, endpoints: mergedEndpoints }
    } else {
      peers.push(clean)
    }
    writeJsonAtomic(this.peersPath, { version: 1, peers })
    this.lastKnownPeers = peers
    return idx >= 0 ? peers[idx] : clean
  }

  updatePeerTrust(nodeId: string, trustLevel: PeerTrustLevel): TrustedPeerRecord | null {
    const peers = this.listPeers()
    const idx = peers.findIndex(p => p.nodeId === nodeId)
    if (idx < 0) return null
    peers[idx] = { ...peers[idx], trustLevel }
    writeJsonAtomic(this.peersPath, { version: 1, peers })
    this.lastKnownPeers = peers
    return peers[idx]
  }

  updatePeerWakeup(nodeId: string, wakeup: PeerWakeupConfig): TrustedPeerRecord | null {
    const peers = this.listPeers()
    const idx = peers.findIndex(p => p.nodeId === nodeId)
    if (idx < 0) return null
    const clean: PeerWakeupConfig = {}
    if (typeof wakeup.wolMac === 'string' && wakeup.wolMac.trim()) clean.wolMac = wakeup.wolMac.trim()
    if (typeof wakeup.wolBroadcast === 'string' && wakeup.wolBroadcast.trim()) clean.wolBroadcast = wakeup.wolBroadcast.trim()
    if (typeof wakeup.wolPort === 'number' && Number.isInteger(wakeup.wolPort) && wakeup.wolPort > 0 && wakeup.wolPort <= 65535) {
      clean.wolPort = wakeup.wolPort
    }
    if (typeof wakeup.webhookUrl === 'string' && wakeup.webhookUrl.trim()) clean.webhookUrl = wakeup.webhookUrl.trim()
    if (typeof wakeup.webhookToken === 'string' && wakeup.webhookToken.trim()) clean.webhookToken = wakeup.webhookToken.trim()
    peers[idx] = { ...peers[idx], wakeup: Object.keys(clean).length > 0 ? clean : undefined }
    writeJsonAtomic(this.peersPath, { version: 1, peers })
    this.lastKnownPeers = peers
    return peers[idx]
  }

  removePeer(nodeId: string): boolean {
    const peers = this.listPeers()
    const filtered = peers.filter(p => p.nodeId !== nodeId)
    if (filtered.length === peers.length) return false
    writeJsonAtomic(this.peersPath, { version: 1, peers: filtered })
    this.lastKnownPeers = filtered
    return true
  }
}
