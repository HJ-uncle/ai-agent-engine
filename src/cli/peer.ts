import { connectEngine } from './engine.js'
import type { CliOptions } from './args.js'
import type {
  CatalogDiffSummary,
  DiscoveredPeerRecord,
  MeshDispatchRunRecord,
  MeshHandoffResult,
  MeshScheduleResult,
  MeshStatusSnapshot,
  MeshSyncBatchResult,
  OfflineQueueTask,
  PairingTicket,
  PeerWakeupResult,
  RelayStatusSnapshot,
  TrustedPeerRecord,
} from '../mesh/types.js'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function apiJson<T>(
  baseUrl: string,
  headers: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const json = await res.json().catch(() => ({})) as { code?: number; message?: string; data?: T }
  if (!res.ok || (typeof json.code === 'number' && json.code >= 40000)) {
    throw new Error(json.message || `引擎请求失败（HTTP ${res.status}）`)
  }
  return json.data as T
}

function resolvePeerId(target: string, peers: readonly TrustedPeerRecord[]): string {
  const exact = peers.find(p => p.nodeId === target || p.displayName === target)
  if (exact) return exact.nodeId
  const prefix = peers.filter(p => p.nodeId.startsWith(target) || p.displayName.toLowerCase().includes(target.toLowerCase()))
  if (prefix.length === 1) return prefix[0].nodeId
  if (prefix.length > 1) {
    throw new Error(`目标设备「${target}」匹配到多台设备，请提供更精确的 nodeId。`)
  }
  return target
}

export async function runPeerCli(options: CliOptions): Promise<number> {
  const connection = await connectEngine(options)
  try {
    const base = connection.rootUrl
    const headers = connection.headers

    if (options.command === 'peer-status') {
      const status = await apiJson<MeshStatusSnapshot>(base, headers, 'GET', '/api/v1/mesh/local/status')
      if (options.json) {
        process.stdout.write(JSON.stringify(status, null, 2) + '\n')
      } else {
        process.stdout.write(
          `设备协同：${status.enabled ? (status.running ? '运行中' : '已启用(未监听)') : '未开启'}\n`
          + `节点名称：${status.displayName} (${status.deviceClass})\n`
          + `节点 ID：${status.nodeId}  指纹：${status.publicKeyFingerprint}\n`
          + `监听地址：${status.endpoints.length ? status.endpoints.join(', ') : '未监听'}\n`
          + `局域网发现：${status.mdnsEnabled ? (status.mdnsActive ? '已激活' : '等待中') : '已关闭'}\n`
          + `已配对设备：${status.trustedPeerCount}  附近发现：${status.discoveredPeerCount}\n`,
        )
      }
      return 0
    }

    if (options.command === 'peer-enable' || options.command === 'peer-disable') {
      const patch: Record<string, unknown> = { enabled: options.command === 'peer-enable' }
      if (options.peerName) patch.displayName = options.peerName
      if (options.peerClass) patch.deviceClass = options.peerClass
      if (options.peerPort !== undefined) patch.listenPort = options.peerPort
      if (options.peerTags) patch.tags = options.peerTags
      const status = await apiJson<MeshStatusSnapshot>(base, headers, 'POST', '/api/v1/mesh/local/config', patch)
      if (options.json) {
        process.stdout.write(JSON.stringify(status, null, 2) + '\n')
      } else if (status.enabled) {
        process.stdout.write(`设备协同已开启：${status.displayName} (${status.endpoints.join(', ') || `port ${status.listenPort}`})\n`)
      } else {
        process.stdout.write('设备协同已关闭。\n')
      }
      return 0
    }

    if (options.command === 'peer-pair') {
      if (options.peerPairOpen) {
        const ticket = await apiJson<PairingTicket>(base, headers, 'POST', '/api/v1/mesh/local/pairing/open', {
          ...(options.peerTrust ? { trustLevel: options.peerTrust } : {}),
        })
        if (options.json) {
          process.stdout.write(JSON.stringify(ticket, null, 2) + '\n')
        } else {
          process.stdout.write(
            `已开启一次性配对（120 秒有效）：\n`
            + `  配对码：${ticket.code}\n`
            + `  设备地址：${ticket.endpoint}\n`
            + `  配对链接：${ticket.pairUrl}\n`,
          )
        }
        return 0
      }

      const peer = await apiJson<TrustedPeerRecord>(base, headers, 'POST', '/api/v1/mesh/local/pair', {
        ...(options.peerPairUrl ? { pairUrl: options.peerPairUrl } : {}),
        ...(options.peerEndpoint ? { endpoint: options.peerEndpoint } : {}),
        ...(options.peerCode ? { code: options.peerCode } : {}),
        ...(options.peerTrust ? { trustLevel: options.peerTrust } : {}),
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(peer, null, 2) + '\n')
      } else {
        process.stdout.write(`配对成功：${peer.displayName} (${peer.nodeId.slice(0, 8)}…) · 权限：${peer.trustLevel}\n`)
      }
      return 0
    }

    if (options.command === 'peer-list') {
      const data = await apiJson<{ trusted: TrustedPeerRecord[]; discovered: DiscoveredPeerRecord[] }>(
        base,
        headers,
        'GET',
        '/api/v1/mesh/local/peers',
      )
      if (options.json) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n')
      } else {
        process.stdout.write(`已配对设备 (${data.trusted.length})：\n`)
        for (const p of data.trusted) {
          process.stdout.write(`  - ${p.displayName} [${p.deviceClass}] id=${p.nodeId} trust=${p.trustLevel} ${p.endpoints[0] ?? ''}\n`)
        }
        process.stdout.write(`附近发现设备 (${data.discovered.length})：\n`)
        for (const d of data.discovered) {
          process.stdout.write(`  - ${d.displayName} [${d.deviceClass}] ${d.endpoint} ${d.paired ? '(已配对)' : d.pairingOpen ? '(等待配对)' : ''}\n`)
        }
      }
      return 0
    }

    if (options.command === 'peer-diff') {
      const list = await apiJson<{ trusted: TrustedPeerRecord[] }>(base, headers, 'GET', '/api/v1/mesh/local/peers')
      const peerId = resolvePeerId(options.peerTarget!, list.trusted)
      const diff = await apiJson<CatalogDiffSummary>(
        base,
        headers,
        'POST',
        `/api/v1/mesh/local/peers/${encodeURIComponent(peerId)}/catalog-diff`,
        { knownProjectPaths: [options.cwd] },
      )
      if (options.json) {
        process.stdout.write(JSON.stringify(diff, null, 2) + '\n')
      } else {
        process.stdout.write(
          `设备：${diff.peerDisplayName} (${diff.peerOnline ? '在线' : '离线'}) · 共 ${diff.counts.total} 个会话 `
          + `(仅对端 ${diff.counts.remoteOnly} / 仅本机 ${diff.counts.localOnly} / 对端领先 ${diff.counts.remoteAhead} / 本机领先 ${diff.counts.localAhead} / 分叉 ${diff.counts.diverged})\n`,
        )
        for (const entry of diff.entries) {
          process.stdout.write(`  [${entry.status}] ${entry.sessionId}  "${entry.title}"  (工作区: ${entry.workspaceAffinity})\n`)
        }
      }
      return 0
    }

    if (options.command === 'peer-sync') {
      const list = await apiJson<{ trusted: TrustedPeerRecord[] }>(base, headers, 'GET', '/api/v1/mesh/local/peers')
      const peerId = resolvePeerId(options.peerTarget!, list.trusted)
      const result = await apiJson<MeshSyncBatchResult>(base, headers, 'POST', '/api/v1/mesh/local/sync', {
        peerNodeId: peerId,
        sessionIds: options.peerSessionIds ?? [],
        direction: options.peerDirection ?? 'pull',
        workspaceMode: options.peerWorkspaceMode ?? 'none',
        targetWorkspaceDir: options.workspaceDir,
        overwriteWorkspace: options.overwriteWorkspace,
        asCopy: options.asCopy,
        knownProjectPaths: [options.cwd],
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      } else {
        process.stdout.write(
          `同步完成（${result.direction} · 工作区:${result.workspaceMode}）：成功 ${result.succeeded} / 失败 ${result.failed} · 传输 ${formatBytes(result.totalTransferredBytes)} · 耗时 ${result.durationMs}ms\n`,
        )
        for (const item of result.results) {
          if (item.ok) {
            process.stdout.write(`  ✓ ${item.sessionId} -> ${item.importedSessionId} (消息 ${item.restoredMessages ?? 0}, 工作区文件 ${item.restoredWorkspaceFiles ?? 0}${item.txId ? `, 撤回 txId=${item.txId}` : ''})\n`)
          } else {
            process.stdout.write(`  ✗ ${item.sessionId}: ${item.error}\n`)
          }
        }
      }
      return result.failed > 0 ? 1 : 0
    }

    if (options.command === 'peer-schedule') {
      const result = await apiJson<MeshScheduleResult>(base, headers, 'POST', '/api/v1/mesh/local/schedule', {
        ...(options.peerTags?.length ? { requiredTags: options.peerTags } : {}),
        ...(options.peerClass ? { preferredDeviceClass: options.peerClass } : {}),
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      } else {
        process.stdout.write(`最优调度建议：${result.recommended ? `${result.recommended.displayName} (得分 ${result.recommended.score})` : '无可用 dispatch 节点'}\n`)
        for (const c of result.candidates) {
          const detail = c.eligible ? `得分 ${c.score} · ${c.reasons.join('；')}` : `不可用：${c.disqualifyReason}`
          process.stdout.write(`  - ${c.displayName} [${c.deviceClass}] ${detail}\n`)
        }
      }
      return 0
    }

    if (options.command === 'peer-handoff') {
      const list = await apiJson<{ trusted: TrustedPeerRecord[] }>(base, headers, 'GET', '/api/v1/mesh/local/peers')
      const peerId = resolvePeerId(options.peerTarget!, list.trusted)
      const res = await apiJson<MeshHandoffResult>(base, headers, 'POST', '/api/v1/mesh/local/handoff', {
        peerNodeId: peerId,
        sessionId: options.sessionId,
        workspaceMode: options.peerWorkspaceMode ?? 'none',
        targetWorkspaceDir: options.workspaceDir,
        overwriteWorkspace: options.overwriteWorkspace,
        continuePrompt: options.prompt,
        forceLease: options.peerForce,
        knownProjectPaths: [options.cwd],
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n')
      } else {
        process.stdout.write(
          `会话接力完成：${res.sessionId} -> ${res.targetDisplayName} (租约 epoch=${res.lease.epoch} · 传输 ${formatBytes(res.syncedBytes)} · ${res.durationMs}ms)`
          + (res.dispatchRun ? ` · 已启动执行 runId=${res.dispatchRun.runId}` : '') + '\n',
        )
      }
      return 0
    }

    if (options.command === 'peer-dispatch') {
      let peerId: string | undefined
      if (options.peerTarget) {
        const list = await apiJson<{ trusted: TrustedPeerRecord[] }>(base, headers, 'GET', '/api/v1/mesh/local/peers')
        peerId = resolvePeerId(options.peerTarget, list.trusted)
      }
      const res = await apiJson<{ run?: MeshDispatchRunRecord; queuedTask?: OfflineQueueTask; selectedPeerNodeId: string }>(
        base, headers, 'POST', '/api/v1/mesh/local/dispatch',
        {
          peerNodeId: peerId,
          constraints: {
            ...(options.peerTags?.length ? { requiredTags: options.peerTags } : {}),
            ...(options.peerClass ? { preferredDeviceClass: options.peerClass } : {}),
          },
          kind: options.peerRole ? 'subagent-offload' : 'remote-turn',
          sessionId: options.sessionId,
          prompt: options.prompt,
          agentRole: options.peerRole,
          workspaceMode: options.peerWorkspaceMode ?? 'none',
          targetWorkspaceDir: options.workspaceDir,
          enqueueIfOffline: options.peerEnqueueOffline,
          wakeIfOffline: options.peerWakeOffline,
          knownProjectPaths: [options.cwd],
        },
      )
      if (options.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n')
      } else if (res.queuedTask) {
        process.stdout.write(`节点离线，任务已进入离线队列：taskId=${res.queuedTask.taskId} -> ${res.queuedTask.peerDisplayName}\n`)
      } else if (res.run) {
        process.stdout.write(`远程委派已启动：runId=${res.run.runId} · 目标=${res.run.targetDisplayName} · 状态=${res.run.status}\n`)
      }
      return 0
    }

    if (options.command === 'peer-queue') {
      let peerId: string | undefined
      if (options.peerTarget) {
        const list = await apiJson<{ trusted: TrustedPeerRecord[] }>(base, headers, 'GET', '/api/v1/mesh/local/peers')
        peerId = resolvePeerId(options.peerTarget, list.trusted)
      }
      if (options.peerQueueAction === 'drain') {
        const stats = await apiJson<{ attempted: number; delivered: number; failed: number }>(
          base, headers, 'POST', '/api/v1/mesh/local/queue/drain',
          { peerNodeId: peerId, forceImmediate: true },
        )
        if (options.json) process.stdout.write(JSON.stringify(stats, null, 2) + '\n')
        else process.stdout.write(`离线队列重放完成：尝试 ${stats.attempted} · 成功 ${stats.delivered} · 失败 ${stats.failed}\n`)
        return stats.failed > 0 ? 1 : 0
      }
      const tasks = await apiJson<OfflineQueueTask[]>(
        base, headers, 'GET',
        peerId ? `/api/v1/mesh/local/queue?peerNodeId=${encodeURIComponent(peerId)}` : '/api/v1/mesh/local/queue',
      )
      if (options.json) {
        process.stdout.write(JSON.stringify(tasks, null, 2) + '\n')
      } else {
        process.stdout.write(`离线队列任务 (${tasks.length})：\n`)
        for (const t of tasks) {
          process.stdout.write(`  - [${t.status}] ${t.taskId} (${t.type}) -> ${t.peerDisplayName} 尝试 ${t.attempts}/${t.maxAttempts}${t.lastError ? ` · ${t.lastError}` : ''}\n`)
        }
      }
      return 0
    }

    if (options.command === 'peer-wake') {
      const list = await apiJson<{ trusted: TrustedPeerRecord[] }>(base, headers, 'GET', '/api/v1/mesh/local/peers')
      const peerId = resolvePeerId(options.peerTarget!, list.trusted)
      if (options.peerWolMac || options.peerWebhookUrl) {
        await apiJson(base, headers, 'PATCH', `/api/v1/mesh/local/peers/${encodeURIComponent(peerId)}/wakeup`, {
          ...(options.peerWolMac ? { wolMac: options.peerWolMac } : {}),
          ...(options.peerWebhookUrl ? { webhookUrl: options.peerWebhookUrl } : {}),
        })
      }
      const res = await apiJson<PeerWakeupResult>(base, headers, 'POST', `/api/v1/mesh/local/peers/${encodeURIComponent(peerId)}/wake`, {})
      if (options.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n')
      else process.stdout.write(`${res.message}\n`)
      return 0
    }

    if (options.command === 'peer-relay') {
      if (options.peerRelayAction === 'status') {
        const status = await apiJson<RelayStatusSnapshot>(base, headers, 'GET', '/api/v1/mesh/local/relay')
        if (options.json) process.stdout.write(JSON.stringify(status, null, 2) + '\n')
        else process.stdout.write(`反向 WSS 中继：${status.connected ? '已连接' : status.enabled ? '重连中' : '未启用'}${status.url ? ` (${status.url})` : ''} · 中继在线设备：${status.onlinePeersViaRelay.length}\n`)
        return 0
      }
      const status = await apiJson<RelayStatusSnapshot>(base, headers, 'POST', '/api/v1/mesh/local/relay', {
        enabled: options.peerRelayAction === 'connect',
        ...(options.peerRelayUrl ? { url: options.peerRelayUrl } : {}),
      })
      if (options.json) process.stdout.write(JSON.stringify(status, null, 2) + '\n')
      else process.stdout.write(`中继配置已更新：${status.connected ? '已连接' : status.enabled ? '连接中' : '已关闭'}${status.url ? ` (${status.url})` : ''}\n`)
      return 0
    }

    return 1
  } finally {
    await connection.close()
  }
}
