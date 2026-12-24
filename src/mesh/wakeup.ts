import dgram from 'node:dgram'
import { MeshError, type PeerWakeupConfig, type PeerWakeupResult } from './types.js'

const MAC_CLEAN_RE = /^[0-9a-f]{12}$/i

/**
 * Parse a MAC address (AA:BB:CC:DD:EE:FF or AA-BB-CC-DD-EE-FF) into a standard
 * 102-byte Wake-on-LAN Magic Packet (6x 0xFF + 16x 6-byte MAC).
 */
export function buildWolMagicPacket(macAddress: string): Buffer {
  const hex = macAddress.trim().replace(/[:-]/g, '')
  if (!MAC_CLEAN_RE.test(hex)) {
    throw new MeshError('INVALID_INPUT', `无效的 MAC 地址格式：${macAddress}（示例：AA:BB:CC:DD:EE:FF）`, 400)
  }
  const macBytes = Buffer.from(hex, 'hex')
  const packet = Buffer.alloc(6 + 16 * 6)
  packet.fill(0xff, 0, 6)
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6)
  }
  return packet
}

export async function sendWolMagicPacket(
  macAddress: string,
  options: { broadcastAddress?: string; port?: number } = {},
): Promise<void> {
  const packet = buildWolMagicPacket(macAddress)
  const broadcast = options.broadcastAddress?.trim() || '255.255.255.255'
  const port = options.port && options.port > 0 && options.port <= 65535 ? options.port : 9

  await new Promise<void>((resolve, reject) => {
    const socket = dgram.createSocket('udp4')
    socket.once('error', (err) => {
      socket.close()
      reject(new MeshError('WAKEUP_FAILED', `发送 WOL 魔术包失败：${err.message}`, 502))
    })
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true)
        socket.send(packet, 0, packet.length, port, broadcast, (err) => {
          socket.close()
          if (err) reject(new MeshError('WAKEUP_FAILED', `广播 WOL 魔术包失败：${err.message}`, 502))
          else resolve()
        })
      } catch (err) {
        socket.close()
        reject(err)
      }
    })
  })
}

/**
 * Trigger configured wakeup hooks (Wake-on-LAN and/or HTTP/MQTT webhook) for a sleeping LAN/IoT peer.
 */
export async function triggerPeerWakeup(input: {
  peerNodeId: string
  peerDisplayName: string
  wakeup?: PeerWakeupConfig
}): Promise<PeerWakeupResult> {
  const cfg = input.wakeup
  if (!cfg || (!cfg.wolMac && !cfg.webhookUrl)) {
    throw new MeshError(
      'WAKEUP_FAILED',
      `设备「${input.peerDisplayName}」未配置唤醒方式（请先配置 WOL MAC 地址或唤醒 Webhook）。`,
      400,
    )
  }

  const triggered: Array<'wol' | 'webhook'> = []
  let wolSent = false
  let webhookStatus: number | undefined

  if (cfg.wolMac) {
    await sendWolMagicPacket(cfg.wolMac, {
      broadcastAddress: cfg.wolBroadcast,
      port: cfg.wolPort,
    })
    triggered.push('wol')
    wolSent = true
  }

  if (cfg.webhookUrl) {
    let parsed: URL
    try {
      parsed = new URL(cfg.webhookUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('protocol')
      }
    } catch {
      throw new MeshError('INVALID_INPUT', '唤醒 Webhook 必须是合法的 http:// 或 https:// 地址。', 400)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const resp = await fetch(parsed.toString(), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          ...(cfg.webhookToken ? { authorization: `Bearer ${cfg.webhookToken}` } : {}),
        },
        body: JSON.stringify({
          event: 'aether.peer.wakeup',
          nodeId: input.peerNodeId,
          displayName: input.peerDisplayName,
          timestamp: Date.now(),
        }),
      })
      webhookStatus = resp.status
      if (!resp.ok) {
        throw new MeshError('WAKEUP_FAILED', `唤醒 Webhook 返回 HTTP ${resp.status}。`, 502)
      }
      triggered.push('webhook')
    } catch (error) {
      if (error instanceof MeshError) throw error
      throw new MeshError(
        'WAKEUP_FAILED',
        `调用唤醒 Webhook 失败：${error instanceof Error ? error.message : String(error)}`,
        502,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    peerNodeId: input.peerNodeId,
    triggered,
    ...(wolSent ? { wolSent } : {}),
    ...(webhookStatus !== undefined ? { webhookStatus } : {}),
    message: `已向「${input.peerDisplayName}」发送唤醒信号（${triggered.join(' + ')}）`,
  }
}
