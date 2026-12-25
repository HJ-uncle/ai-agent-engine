import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseCliArgs } from '../../cli/args.js'
import { MeshDispatchManager } from '../dispatch.js'
import { ExecutionLeaseManager } from '../lease.js'
import { MeshService } from '../mesh-service.js'
import { MeshRelayHub } from '../relay.js'
import { scorePeerCandidates } from '../scheduler.js'
import { buildWolMagicPacket, triggerPeerWakeup } from '../wakeup.js'
import type { TrustedPeerRecord } from '../types.js'

const tempDirs: string[] = []
const runningServices: MeshService[] = []
const runningHubs: MeshRelayHub[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = fn()
    if (val) return val
    await new Promise(r => setTimeout(r, 60))
  }
  throw new Error('waitFor timed out')
}

afterEach(async () => {
  while (runningServices.length > 0) {
    await runningServices.pop()!.stop().catch(() => {})
  }
  while (runningHubs.length > 0) {
    await runningHubs.pop()!.stop().catch(() => {})
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 3B & 3C: Execution Lease, Scheduling, Remote Approval, E2EE Relay, Chunked Resume & Wakeup', () => {
  it('enforces single-writer ExecutionLease with monotonic fencing epochs and split-brain protection', () => {
    const mgr = new ExecutionLeaseManager()
    const lease1 = mgr.acquire({
      sessionId: 'sess-lease-1',
      ownerNodeId: 'node-a',
      ownerDisplayName: 'Desktop-A',
      purpose: 'session-handoff',
      ttlMs: 30_000,
    })
    expect(lease1.epoch).toBe(1)

    // Another node cannot acquire while lease is active
    expect(() => mgr.acquire({
      sessionId: 'sess-lease-1',
      ownerNodeId: 'node-b',
      ownerDisplayName: 'Server-B',
      purpose: 'remote-dispatch',
    })).toThrow(/LEASE_CONFLICT|持有执行租约/)

    // Forced takeover succeeds and monotonically increments epoch
    const lease2 = mgr.acquire({
      sessionId: 'sess-lease-1',
      ownerNodeId: 'node-b',
      ownerDisplayName: 'Server-B',
      purpose: 'remote-dispatch',
      force: true,
    })
    expect(lease2.epoch).toBe(2)
    expect(lease2.ownerNodeId).toBe('node-b')

    // Old node with stale fencing epoch is rejected
    expect(() => mgr.assertFencingEpoch('sess-lease-1', 'node-a', 1)).toThrow(/epoch/)
    expect(() => mgr.assertFencingEpoch('sess-lease-1', 'node-b', 2)).not.toThrow()

    expect(mgr.release({ sessionId: 'sess-lease-1', ownerNodeId: 'node-b' })).toBe(true)
    expect(mgr.get('sess-lease-1')).toBeNull()
  })

  it('scores candidate peers by trust, tags, resources, load, RTT and Git affinity', () => {
    const makePeer = (nodeId: string, name: string, trust: TrustedPeerRecord['trustLevel'], tags: string[]): TrustedPeerRecord => ({
      nodeId,
      displayName: name,
      deviceClass: 'server',
      publicKey: 'pk',
      publicKeyFingerprint: 'fp',
      trustLevel: trust,
      endpoints: ['http://127.0.0.1:9999'],
      tags,
      pairedAt: 1,
      lastSeenAt: 1,
    })

    const result = scorePeerCandidates([
      {
        peer: makePeer('p-sync', 'SyncOnly', 'sync', ['gpu']),
        online: true,
        latencyMs: 5,
        profile: {
          nodeId: 'p-sync', displayName: 'SyncOnly', deviceClass: 'server', platform: 'linux', arch: 'x64',
          engineVersion: '2.2.5', publicKeyFingerprint: 'fp',
          resources: { cpuCores: 16, freeMemMB: 16384, totalMemMB: 32768 },
          capabilities: { repoRemotes: [], tags: ['gpu'] },
          runtime: { status: 'idle', activeRuns: 0, maxConcurrency: 4 },
        },
      },
      {
        peer: makePeer('p-iot', 'Pi-Edge', 'dispatch', ['arm64']),
        online: true,
        latencyMs: 30,
        profile: {
          nodeId: 'p-iot', displayName: 'Pi-Edge', deviceClass: 'iot-edge', platform: 'linux', arch: 'arm64',
          engineVersion: '2.2.5', publicKeyFingerprint: 'fp',
          resources: { cpuCores: 4, freeMemMB: 1024, totalMemMB: 4096 },
          capabilities: { taskExecution: true, repoRemotes: [], tags: ['arm64'] },
          runtime: { status: 'idle', activeRuns: 0, maxConcurrency: 2 },
        },
      },
      {
        peer: makePeer('p-gpu', 'GPU-Build-Box', 'dispatch', ['gpu', 'docker']),
        online: true,
        latencyMs: 8,
        profile: {
          nodeId: 'p-gpu', displayName: 'GPU-Build-Box', deviceClass: 'server', platform: 'linux', arch: 'x64',
          engineVersion: '2.2.5', publicKeyFingerprint: 'fp',
          resources: { cpuCores: 16, freeMemMB: 24576, totalMemMB: 32768 },
          capabilities: { taskExecution: true, repoRemotes: ['https://github.com/aether/demo.git'], tags: ['gpu', 'docker'] },
          runtime: { status: 'idle', activeRuns: 0, maxConcurrency: 4 },
        },
      },
    ], {
      requiredTags: ['gpu'],
      gitRemote: 'git@github.com:aether/demo.git',
    })

    expect(result.recommended?.nodeId).toBe('p-gpu')
    expect(result.candidates.find(c => c.nodeId === 'p-sync')?.eligible).toBe(false)
    expect(result.candidates.find(c => c.nodeId === 'p-iot')?.eligible).toBe(false)
    expect(result.recommended?.reasons.some(r => r.includes('同 Git 仓库'))).toBe(true)
  })

  it('rejects direct calls without an executor and publishes only one terminal event on early cancel', async () => {
    const manager = new MeshDispatchManager()
    const input = { kind: 'remote-turn', sessionId: 'direct', sourceNodeId: 'a', targetNodeId: 'b', targetDisplayName: 'B',
      leaseEpoch: 1, prompt: 'do not echo', workspaceMode: 'none' } as const
    expect(() => manager.startLocalExecution(input)).toThrow('未配置任务执行器')
    expect(manager.getActiveRunCount()).toBe(0)
    let started = false
    manager.setExecutor(async () => { started = true; return 'unexpected' })
    const run = manager.startLocalExecution(input)
    manager.cancel(run.runId)
    await new Promise(done => setImmediate(done))
    expect(started).toBe(false)
    expect(manager.getEvents(run.runId).map(event => event.type)).toEqual(['status', 'cancelled'])
  })

  it('rejects both dispatch kinds and continuation before syncing or leasing without an executor', async () => {
    const source = new MeshService({ globalDir: makeTempDir('mesh-source-'), disableMulticast: true })
    const target = new MeshService({ globalDir: makeTempDir('mesh-target-'), disableMulticast: true })
    runningServices.push(source, target)
    for (const node of [source, target]) {
      await node.configure({ enabled: true, listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false })
    }
    const peer = await source.pairWithPeer({ pairUrl: target.openPairing('dispatch').pairUrl, trustLevel: 'dispatch' })
    const task = { peerNodeId: peer.nodeId, sessionId: 'mesh-test', prompt: '17*23', workspaceMode: 'none' as const }
    for (const kind of ['remote-turn', 'subagent-offload'] as const) {
      await expect(source.dispatchRemoteTask('default', { ...task, kind })).rejects.toMatchObject({ code: 'DISPATCH_UNAVAILABLE' })
    }
    await expect(source.handoffSession('default', { ...task, continuePrompt: task.prompt })).rejects.toMatchObject({ code: 'DISPATCH_UNAVAILABLE' })
    expect((await source.schedulePeer()).recommended).toBeFalsy()
    expect(target.listLeases()).toEqual([])
    expect(target.listDispatchRuns()).toEqual([])
    expect(source.listDispatchRuns()).toEqual([])

    // The same paired node becomes eligible once the host installs an executor.
    target.setTaskExecutor(async ctx => {
      if (ctx.prompt === 'approval') {
        const decision = await ctx.requestApproval({ toolName: 'execute_cmd', summary: 'Run build?' })
        if (!decision.approved) throw new Error('approval denied')
      }
      if (ctx.prompt === 'fail') throw new Error('target failed')
      if (ctx.prompt === 'wait') await new Promise<void>(done => ctx.signal.addEventListener('abort', () => done(), { once: true }))
      return String(ctx.prompt.split('*').map(Number).reduce((a, b) => a * b))
    })
    for (const kind of ['remote-turn', 'subagent-offload'] as const) {
      const result = await source.dispatchRemoteTask('default', { ...task, kind, sessionId: kind })
      const id = result.run!.runId
      await waitFor(() => source.getDispatchRun(id)?.finishedAt)
      expect(source.getDispatchRun(id)).toMatchObject({ kind, runId: id, status: 'completed', outputText: '391' })
      expect(target.getDispatchRun(id)).toMatchObject({ kind, runId: id, status: 'completed', outputText: '391' })
    }
    for (const kind of ['remote-turn', 'subagent-offload'] as const) {
      const dispatch = async (prompt: string) => (await source.dispatchRemoteTask('default', { ...task, kind, prompt })).run!.runId
      const denied = await dispatch('approval')
      const approval = await waitFor(() => source.getDispatchRun(denied)?.pendingApprovals[0])
      await source.respondRemoteApproval({ runId: denied, approvalId: approval.approvalId, approved: false })
      await waitFor(() => source.getDispatchRun(denied)?.finishedAt)
      expect(source.getDispatchRun(denied)).toMatchObject({ kind, status: 'failed', error: 'approval denied', outputText: '' })
      const failed = await dispatch('fail')
      await waitFor(() => source.getDispatchRun(failed)?.finishedAt)
      expect(source.getDispatchRun(failed)).toMatchObject({ kind, status: 'failed', error: 'target failed' })
      const pending = await dispatch('wait')
      await source.cancelRemoteRun(pending)
      await waitFor(() => target.listLeases().length === 0)
      expect(target.getDispatchRun(pending)?.status).toBe('cancelled')
      expect(source.getDispatchRun(pending)?.status).toBe('cancelled')
    }
    const before = target.listDispatchRuns().length
    await expect(source.dispatchRemoteTask('default', { ...task, workspaceMode: 'full', sessionId: 'missing-context' }))
      .rejects.toMatchObject({ code: 'SYNC_FAILED' })
    expect(target.listLeases()).toEqual([])
    expect(target.listDispatchRuns()).toHaveLength(before)
  })

  it('dispatches remote task via scheduler, streams live events and passes approval bidirectionally across 2 nodes', async () => {
    const dirA = makeTempDir('mesh-3b-a-')
    const dirB = makeTempDir('mesh-3b-b-')
    const nodeA = new MeshService({ globalDir: dirA, disableMulticast: true })
    const nodeB = new MeshService({ globalDir: dirB, disableMulticast: true })
    runningServices.push(nodeA, nodeB)

    await nodeA.configure({ enabled: true, displayName: 'MacBook-A', deviceClass: 'desktop', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'dispatch' })
    await nodeB.configure({ enabled: true, displayName: 'GPU-Server-B', deviceClass: 'server', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, tags: ['gpu', 'build'], defaultTrustLevel: 'dispatch' })

    // Attach a remote executor on Node B that pauses for cross-device approval before finishing
    nodeB.setTaskExecutor(async (ctx) => {
      ctx.emitDelta('正在远端 GPU 节点准备构建...\n')
      const decision = await ctx.requestApproval({
        toolName: 'execute_cmd',
        summary: '允许在 GPU-Server-B 上执行 docker build?',
        riskLevel: 'high',
      })
      if (!decision.approved) {
        throw new Error(`审批被拒绝：${decision.reason ?? ''}`)
      }
      ctx.emitDelta('审批通过！已完成远端构建与产物校验。')
      return '审批通过！已完成远端构建与产物校验。'
    })

    const ticketB = nodeB.openPairing('dispatch')
    await nodeA.pairWithPeer({ pairUrl: ticketB.pairUrl, trustLevel: 'dispatch' })

    // Auto-select GPU-Server-B via capability scheduler
    const dispatched = await nodeA.dispatchRemoteTask('default', {
      constraints: { requiredTags: ['gpu'] },
      kind: 'subagent-offload',
      sessionId: 'sess-remote-build',
      prompt: 'Run CUDA verification suite',
      agentRole: 'executor',
      workspaceMode: 'none',
    })

    expect(dispatched.run).toBeDefined()
    const runId = dispatched.run!.runId

    // Wait until Node A's live companion mirror observes the pending approval request from Node B
    const approval = await waitFor(() => {
      const mirrored = nodeA.getDispatchRun(runId)
      return mirrored?.pendingApprovals[0]
    })
    expect(approval.toolName).toBe('execute_cmd')
    expect(approval.riskLevel).toBe('high')

    // Approve on Node A -> securely passed through to Node B
    const resolved = await nodeA.respondRemoteApproval({
      runId,
      approvalId: approval.approvalId,
      approved: true,
      reason: '已在桌面端确认',
    })
    expect(resolved.status).toBe('approved')

    // Wait until mirrored run completes with streamed output
    const finished = await waitFor(() => {
      const r = nodeA.getDispatchRun(runId)
      return r?.status === 'completed' ? r : null
    })
    expect(finished.outputText).toContain('审批通过！已完成远端构建与产物校验。')
  })

  it('tunnels peer RPC through E2EE Reverse WSS Relay when direct LAN endpoint is unreachable, hiding plaintext from hub', async () => {
    const hub = new MeshRelayHub()
    runningHubs.push(hub)
    const { url: relayUrl } = await hub.start({ host: '127.0.0.1', port: 0 })

    const dirA = makeTempDir('mesh-relay-a-')
    const dirB = makeTempDir('mesh-relay-b-')
    const nodeA = new MeshService({ globalDir: dirA, disableMulticast: true })
    const nodeB = new MeshService({ globalDir: dirB, disableMulticast: true })
    runningServices.push(nodeA, nodeB)

    await nodeA.configure({ enabled: true, displayName: 'Laptop-WAN', deviceClass: 'desktop', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'dispatch', relayEnabled: true, relayUrl })
    await nodeB.configure({ enabled: true, displayName: 'NAT-IoT-Sensor', deviceClass: 'iot-edge', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'dispatch', relayEnabled: true, relayUrl })

    // Pair first over LAN, then break Node B's direct HTTP endpoint on Node A to simulate NAT isolation
    const ticketB = nodeB.openPairing('dispatch')
    const peerB = await nodeA.pairWithPeer({ pairUrl: ticketB.pairUrl, trustLevel: 'dispatch' })

    // Wait until both peers see each other on the relay hub
    await waitFor(() => nodeA.getRelayStatus().onlinePeersViaRelay.includes(peerB.nodeId))

    // Overwrite Node B's stored direct endpoint with an unreachable dead port so signedPeerFetch MUST use E2EE Relay
    const peersFile = path.join(dirA, 'peers.json')
    const stored = JSON.parse(fs.readFileSync(peersFile, 'utf8')) as { version: number; peers: TrustedPeerRecord[] }
    stored.peers[0].endpoints = ['http://127.0.0.1:1']
    fs.writeFileSync(peersFile, JSON.stringify(stored, null, 2))

    const probe = await nodeA.probePeer(peerB.nodeId)
    expect(probe.online).toBe(true)
    expect(probe.endpoint).toBe(`relay://${peerB.nodeId}`)
    expect(probe.profile?.displayName).toBe('NAT-IoT-Sensor')

    const secretSessionId = 'top-secret-iot-session-9981'
    const lease = await nodeA.acquirePeerLease(peerB.nodeId, {
      sessionId: secretSessionId,
      purpose: 'remote-dispatch',
    })
    expect(lease.sessionId).toBe(secretSessionId)

    // Verify ZERO plaintext leaked to the untrusted relay hub
    expect(hub.forwardedFrames.length).toBeGreaterThanOrEqual(2)
    for (const rawFrame of hub.forwardedFrames) {
      expect(rawFrame).not.toContain(secretSessionId)
      expect(rawFrame).not.toContain('/api/v1/mesh/lease')
      expect(rawFrame).not.toContain('NAT-IoT-Sensor')
    }
  })

  it('supports 512KB chunked resumable transfer skipping already-uploaded chunks and verifying whole SHA-256', async () => {
    const dirA = makeTempDir('mesh-chunk-a-')
    const dirB = makeTempDir('mesh-chunk-b-')
    const nodeA = new MeshService({ globalDir: dirA, disableMulticast: true })
    const nodeB = new MeshService({ globalDir: dirB, disableMulticast: true })
    runningServices.push(nodeA, nodeB)

    await nodeA.configure({ enabled: true, displayName: 'Sender', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'sync' })
    await nodeB.configure({ enabled: true, displayName: 'Receiver', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'sync' })

    const ticketB = nodeB.openPairing('sync')
    const peerB = await nodeA.pairWithPeer({ pairUrl: ticketB.pairUrl, trustLevel: 'sync' })

    // 1.2 MiB payload -> 3 chunks at 512 KiB
    const payload = randomBytes(1200 * 1024)
    const wholeSha = createHash('sha256').update(payload).digest('hex')
    const transferId = `xfer_${wholeSha.slice(0, 20)}`

    // Pre-seed chunk #0 directly on Receiver's transfer store to simulate an interrupted earlier upload
    const chunk0 = payload.subarray(0, 512 * 1024)
    const chunk0Sha = createHash('sha256').update(chunk0).digest('hex')
    const { ChunkedTransferStore } = await import('../chunked-transfer.js')
    const receiverStore = new ChunkedTransferStore(dirB)
    receiverStore.initOrResume({
      transferId,
      sessionId: 'sess-chunk-1',
      kind: 'workspace-delta',
      totalBytes: payload.byteLength,
      chunkSize: 512 * 1024,
      wholeSha256: wholeSha,
    })
    receiverStore.putChunk({ transferId, chunkIndex: 0, chunkSha256: chunk0Sha, data: chunk0 })

    // Now resume upload from Node A -> should skip chunk #0 and only upload chunks #1 and #2
    const res = await nodeA.pushBufferChunkedWithResume({
      peerNodeId: peerB.nodeId,
      sessionId: 'sess-chunk-1',
      kind: 'workspace-delta',
      buffer: payload,
      chunkSize: 512 * 1024,
    })

    expect(res.transfer.totalChunks).toBe(3)
    expect(res.transfer.resumedChunks).toBe(1)
    expect(res.transfer.uploadedChunks).toBe(2)
    expect(res.transfer.wholeSha256).toBe(wholeSha)
  })

  it('queues tasks for offline peers, drains upon reconnection, builds WOL magic packet & triggers HTTP wakeup webhook', async () => {
    // 1. WOL magic packet format verification (6x 0xFF + 16x MAC = 102 bytes)
    const magic = buildWolMagicPacket('AA:BB:CC:DD:EE:FF')
    expect(magic.byteLength).toBe(102)
    expect(magic.subarray(0, 6).equals(Buffer.alloc(6, 0xff))).toBe(true)
    expect(magic.subarray(6, 12).toString('hex')).toBe('aabbccddeeff')
    expect(magic.subarray(96, 102).toString('hex')).toBe('aabbccddeeff')

    // 2. Webhook wakeup verification against a local HTTP listener
    let receivedEvent = ''
    const hookServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        receivedEvent = JSON.parse(body).event
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise<void>(r => hookServer.listen(0, '127.0.0.1', r))
    const hookPort = (hookServer.address() as { port: number }).port

    try {
      const wakeRes = await triggerPeerWakeup({
        peerNodeId: 'iot-sleep-1',
        peerDisplayName: 'Edge-Node-1',
        wakeup: { webhookUrl: `http://127.0.0.1:${hookPort}/wake` },
      })
      expect(wakeRes.triggered).toEqual(['webhook'])
      expect(wakeRes.webhookStatus).toBe(200)
      expect(receivedEvent).toBe('aether.peer.wakeup')
    } finally {
      await new Promise<void>(r => hookServer.close(() => r()))
    }

    // 3. Offline queue store-and-forward + drain after peer comes back online
    const dirA = makeTempDir('mesh-queue-a-')
    const dirB = makeTempDir('mesh-queue-b-')
    const nodeA = new MeshService({ globalDir: dirA, disableMulticast: true })
    const nodeB = new MeshService({ globalDir: dirB, disableMulticast: true })
    runningServices.push(nodeA, nodeB)

    await nodeA.configure({ enabled: true, displayName: 'Client-A', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'dispatch' })
    await nodeB.configure({ enabled: true, displayName: 'Edge-B', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false, defaultTrustLevel: 'dispatch' })
    const fixedPortB = nodeB.getStatus().listenPort
    await nodeB.configure({ listenPort: fixedPortB })

    const ticketB = nodeB.openPairing('dispatch')
    const peerB = await nodeA.pairWithPeer({ pairUrl: ticketB.pairUrl, trustLevel: 'dispatch' })

    // Simulate Edge-B going offline
    await nodeB.stop()

    const queued = await nodeA.dispatchRemoteTask('default', {
      peerNodeId: peerB.nodeId,
      sessionId: 'sess-offline-1',
      prompt: 'Collect sensor telemetry',
      enqueueIfOffline: true,
    })
    expect(queued.queuedTask).toBeDefined()
    expect(nodeA.listOfflineQueue(peerB.nodeId)).toHaveLength(1)

    nodeB.setTaskExecutor(async () => 'sensor=42')
    // Bring Edge-B back online on its saved port and drain queue
    await nodeB.start()
    const drainStats = await nodeA.drainOfflineQueue('default', peerB.nodeId, true)
    expect(drainStats.delivered).toBe(1)
    await waitFor(() => nodeA.listDispatchRuns().some(run => run.status === 'completed' && run.outputText === 'sensor=42'))
    expect(drainStats.failed).toBe(0)
  })

  it('parses all Phase 3B/3C aether peer CLI subcommands cleanly', () => {
    expect(parseCliArgs(['peer', 'schedule', '--tags', 'gpu,docker', '--class', 'server'])).toMatchObject({
      command: 'peer-schedule', peerTags: ['gpu', 'docker'], peerClass: 'server',
    })
    expect(parseCliArgs(['peer', 'handoff', 'GPU-Box', 's1', '--workspace', 'delta', '--prompt', '继续构建', '--force'])).toMatchObject({
      command: 'peer-handoff', peerTarget: 'GPU-Box', sessionId: 's1', peerWorkspaceMode: 'delta', prompt: '继续构建', peerForce: true,
    })
    expect(parseCliArgs(['peer', 'dispatch', 's2', '--prompt', '跑测试', '--role', 'executor', '--enqueue-offline', '--wake-offline'])).toMatchObject({
      command: 'peer-dispatch', sessionId: 's2', prompt: '跑测试', peerRole: 'executor', peerEnqueueOffline: true, peerWakeOffline: true,
    })
    expect(parseCliArgs(['peer', 'queue', 'drain', '--peer', 'Edge-1'])).toMatchObject({
      command: 'peer-queue', peerQueueAction: 'drain', peerTarget: 'Edge-1',
    })
    expect(parseCliArgs(['peer', 'wake', 'Edge-1', '--mac', 'AA:BB:CC:DD:EE:FF'])).toMatchObject({
      command: 'peer-wake', peerTarget: 'Edge-1', peerWolMac: 'AA:BB:CC:DD:EE:FF',
    })
    expect(parseCliArgs(['peer', 'relay', 'wss://relay.example.com/mesh-relay'])).toMatchObject({
      command: 'peer-relay', peerRelayAction: 'connect', peerRelayUrl: 'wss://relay.example.com/mesh-relay',
    })
  })
})
