import dgram from 'node:dgram'
import os from 'node:os'
import type {
  DeviceClass,
  DiscoveredPeerRecord,
  DiscoveryAnnouncement,
  DiscoveryTransport,
} from './types.js'

const MULTICAST_ADDR = '239.255.77.77'
const MULTICAST_PORT = 41234
const PACKET_MAGIC = 'aether-mesh-v1'
const ANNOUNCE_INTERVAL_MS = 5_000
const PEER_STALE_MS = 18_000

interface BeaconPacket {
  magic: typeof PACKET_MAGIC
  kind: 'beacon' | 'probe'
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  fp: string
  port: number
  pairingOpen: boolean
}

export function listLocalLanIPv4Addresses(): string[] {
  const interfaces = os.networkInterfaces()
  const results: string[] = []
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        results.push(entry.address)
      }
    }
  }
  return results
}

/**
 * Zero-dependency LAN discovery over UDP multicast (239.255.77.77:41234).
 * Never broadcasts session metadata, paths, or secrets — only minimal node identity & port.
 */
export class LanMulticastDiscovery implements DiscoveryTransport {
  readonly name = 'lan-multicast'
  private socket: dgram.Socket | null = null
  private timer: NodeJS.Timeout | null = null
  private announcement: DiscoveryAnnouncement | null = null
  private active = false
  private readonly peers = new Map<string, DiscoveredPeerRecord>()
  private readonly isPairedFn: (nodeId: string) => boolean
  private readonly multicastPort: number

  constructor(opts: { isPaired: (nodeId: string) => boolean; multicastPort?: number }) {
    this.isPairedFn = opts.isPaired
    this.multicastPort = opts.multicastPort ?? MULTICAST_PORT
  }

  isActive(): boolean {
    return this.active
  }

  async start(announcement: DiscoveryAnnouncement): Promise<void> {
    this.announcement = announcement
    if (this.active) {
      this.broadcast('beacon')
      return
    }

    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.socket = sock

    sock.on('error', () => {
      // Keep engine resilient when LAN multicast is unavailable (e.g., restricted sandbox / offline host).
    })

    sock.on('message', (msg, rinfo) => {
      this.handleMessage(msg, rinfo.address)
    })

    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      sock.once('error', () => {
        this.active = false
        try { sock.close() } catch { /* ignore */ }
        this.socket = null
        done()
      })
      sock.bind(this.multicastPort, () => {
        try {
          sock.setBroadcast(true)
          sock.setMulticastTTL(2)
          sock.addMembership(MULTICAST_ADDR)
          this.active = true
        } catch {
          // Even if multicast membership fails on a loopback-only interface, keep inactive cleanly.
          this.active = false
        }
        done()
      })
    })

    if (this.active) {
      this.broadcast('probe')
      this.broadcast('beacon')
      this.timer = setInterval(() => {
        this.pruneStale()
        this.broadcast('beacon')
      }, ANNOUNCE_INTERVAL_MS)
      this.timer.unref?.()
    }
  }

  updateAnnouncement(announcement: DiscoveryAnnouncement): void {
    this.announcement = announcement
    if (this.active) {
      this.broadcast('beacon')
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.active = false
    this.peers.clear()
    const sock = this.socket
    this.socket = null
    if (sock) {
      await new Promise<void>(resolve => {
        try {
          sock.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
  }

  getDiscovered(): DiscoveredPeerRecord[] {
    this.pruneStale()
    return Array.from(this.peers.values()).map(p => ({
      ...p,
      paired: this.isPairedFn(p.nodeId),
    }))
  }

  private broadcast(kind: 'beacon' | 'probe'): void {
    if (!this.socket || !this.announcement || !this.active) return
    const packet: BeaconPacket = {
      magic: PACKET_MAGIC,
      kind,
      nodeId: this.announcement.nodeId,
      displayName: this.announcement.displayName,
      deviceClass: this.announcement.deviceClass,
      fp: this.announcement.publicKeyFingerprint,
      port: this.announcement.port,
      pairingOpen: this.announcement.pairingOpen,
    }
    const payload = Buffer.from(JSON.stringify(packet), 'utf8')
    try {
      this.socket.send(payload, 0, payload.length, this.multicastPort, MULTICAST_ADDR)
    } catch {
      /* ignore transient network errors */
    }
  }

  private handleMessage(msg: Buffer, senderAddress: string): void {
    if (!this.announcement || msg.byteLength > 2048) return
    let packet: Partial<BeaconPacket>
    try {
      packet = JSON.parse(msg.toString('utf8')) as Partial<BeaconPacket>
    } catch {
      return
    }
    if (
      packet.magic !== PACKET_MAGIC
      || typeof packet.nodeId !== 'string'
      || packet.nodeId === this.announcement.nodeId
      || typeof packet.port !== 'number'
      || packet.port < 1
      || packet.port > 65535
      || typeof packet.fp !== 'string'
    ) {
      return
    }

    const host = senderAddress.replace(/^::ffff:/, '')
    const now = Date.now()
    this.peers.set(packet.nodeId, {
      nodeId: packet.nodeId,
      displayName: typeof packet.displayName === 'string' && packet.displayName.trim() ? packet.displayName.slice(0, 64) : host,
      deviceClass: packet.deviceClass === 'server' || packet.deviceClass === 'iot-edge' ? packet.deviceClass : 'desktop',
      publicKeyFingerprint: packet.fp.slice(0, 16),
      host,
      port: packet.port,
      endpoint: `http://${host}:${packet.port}`,
      pairingOpen: Boolean(packet.pairingOpen),
      paired: this.isPairedFn(packet.nodeId),
      lastSeenAt: now,
    })

    if (packet.kind === 'probe') {
      this.broadcast('beacon')
    }
  }

  private pruneStale(): void {
    const cutoff = Date.now() - PEER_STALE_MS
    for (const [id, peer] of this.peers) {
      if (peer.lastSeenAt < cutoff) {
        this.peers.delete(id)
      }
    }
  }
}
