import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyWorkspaceDeltaArchive,
  buildWorkspaceFileManifest,
  computeWorkspaceDeltaPlan,
  createMeshAuthHeader,
  diffSessionCatalogs,
  MeshAuthVerifier,
  MeshService,
  packWorkspaceDeltaFiles,
  parsePairUrl,
  type MeshSessionCatalogItem,
} from '../index.js'
import { getOrCreateNodeIdentity, signWithNodeIdentity } from '../../portability/node-identity.js'
import { parseCliArgs } from '../../cli/args.js'

describe('Aether Peer Mesh (Phase 3A)', () => {
  let tmpRoot: string
  let nodeADir: string
  let nodeBDir: string
  let nodeA: MeshService | null = null
  let nodeB: MeshService | null = null

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-mesh-test-'))
    nodeADir = path.join(tmpRoot, 'node-a')
    nodeBDir = path.join(tmpRoot, 'node-b')
    fs.mkdirSync(nodeADir, { recursive: true })
    fs.mkdirSync(nodeBDir, { recursive: true })
  })

  afterEach(async () => {
    await nodeA?.stop()
    await nodeB?.stop()
    nodeA = null
    nodeB = null
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('upgrades v1 node-identity.json smoothly to v2 Ed25519 while preserving nodeId', () => {
    const v1File = path.join(nodeADir, 'node-identity.json')
    fs.writeFileSync(v1File, JSON.stringify({
      version: 1,
      nodeId: 'legacy-node-1234',
      machineFingerprint: 'sha256:abcdef0123456789',
      createdAt: 1700000000000,
    }))

    const upgraded = getOrCreateNodeIdentity(nodeADir)
    expect(upgraded.version).toBe(2)
    expect(upgraded.nodeId).toBe('legacy-node-1234')
    expect(upgraded.machineFingerprint).toBe('sha256:abcdef0123456789')
    expect(upgraded.publicKeyFingerprint).toHaveLength(16)
    expect(upgraded.publicKey.length).toBeGreaterThan(20)
  })

  it('enforces Ed25519 signatures, anti-replay nonces, and trust-level boundaries', () => {
    const idA = getOrCreateNodeIdentity(nodeADir)
    const idB = getOrCreateNodeIdentity(nodeBDir)
    const verifier = new MeshAuthVerifier()

    const peerRecord = {
      nodeId: idA.nodeId,
      displayName: 'Node A',
      deviceClass: 'desktop' as const,
      publicKey: idA.publicKey,
      publicKeyFingerprint: idA.publicKeyFingerprint,
      trustLevel: 'view' as const,
      endpoints: ['http://127.0.0.1:41000'],
      tags: [],
      pairedAt: Date.now(),
      lastSeenAt: Date.now(),
    }

    const header = createMeshAuthHeader({
      identity: idA,
      targetNodeId: idB.nodeId,
      method: 'GET',
      urlPath: '/api/v1/mesh/catalog?tenantId=default',
    })

    // First use with requiredTrust='view' passes
    const authed = verifier.verifyHeader({
      header,
      localNodeId: idB.nodeId,
      method: 'GET',
      urlPath: '/api/v1/mesh/catalog?tenantId=default',
      requiredTrust: 'view',
      resolvePeer: (id) => (id === idA.nodeId ? peerRecord : null),
    })
    expect(authed.nodeId).toBe(idA.nodeId)

    // Replaying exact same token must be rejected
    expect(() => verifier.verifyHeader({
      header,
      localNodeId: idB.nodeId,
      method: 'GET',
      urlPath: '/api/v1/mesh/catalog',
      requiredTrust: 'view',
      resolvePeer: (id) => (id === idA.nodeId ? peerRecord : null),
    })).toThrow('重复请求令牌')

    // Trust escalation ('view' peer calling 'sync' endpoint) must fail with 403
    const syncHeader = createMeshAuthHeader({
      identity: idA,
      targetNodeId: idB.nodeId,
      method: 'POST',
      urlPath: '/api/v1/mesh/sessions/s1/bundle',
    })
    expect(() => verifier.verifyHeader({
      header: syncHeader,
      localNodeId: idB.nodeId,
      method: 'POST',
      urlPath: '/api/v1/mesh/sessions/s1/bundle',
      requiredTrust: 'sync',
      resolvePeer: (id) => (id === idA.nodeId ? peerRecord : null),
    })).toThrow('权限')
  })

  it('pairs two live MeshService instances over HTTP with 6-digit code, locks after bad attempts, and probes profile', async () => {
    nodeA = new MeshService({ globalDir: nodeADir, disableMulticast: true })
    nodeB = new MeshService({ globalDir: nodeBDir, disableMulticast: true })

    // Default disabled = zero network overhead
    expect(nodeA.getStatus().running).toBe(false)

    const statusA = await nodeA.configure({
      enabled: true,
      displayName: 'Office-PC',
      deviceClass: 'desktop',
      listenHost: '127.0.0.1',
      listenPort: 0,
      tags: ['dev'],
    })
    const statusB = await nodeB.configure({
      enabled: true,
      displayName: 'Edge-Pi-01',
      deviceClass: 'iot-edge',
      listenHost: '127.0.0.1',
      listenPort: 0,
      tags: ['arm64', 'sensor'],
    })
    expect(statusA.running).toBe(true)
    expect(statusB.running).toBe(true)

    const endpointB = statusB.endpoints[0]
    // Unauthenticated call to B must be rejected with 401
    const unauthRes = await fetch(`${endpointB}/api/v1/mesh/profile`)
    expect(unauthRes.status).toBe(401)

    // Open pairing on B, verify pairUrl roundtrip & wrong code rejection
    const ticket = nodeB.openPairing('sync')
    const parsedUrl = parsePairUrl(ticket.pairUrl)
    expect(parsedUrl?.code).toBe(ticket.code)
    expect(parsedUrl?.endpoint).toBe(endpointB)

    const wrongCode = ticket.code === '000000' ? '999999' : '000000'
    await expect(nodeA.pairWithPeer({ endpoint: endpointB, code: wrongCode })).rejects.toThrow('配对码')

    // Valid pairing via pairUrl succeeds mutually
    const pairedPeer = await nodeA.pairWithPeer({ pairUrl: ticket.pairUrl })
    expect(pairedPeer.nodeId).toBe(statusB.nodeId)
    expect(pairedPeer.displayName).toBe('Edge-Pi-01')
    expect(nodeB.listPeers().some(p => p.nodeId === statusA.nodeId)).toBe(true)

    // Ticket is single-use: re-using must fail
    await expect(nodeA.pairWithPeer({ endpoint: endpointB, code: ticket.code })).rejects.toThrow('未开启配对')

    // Signed live probe returns B's capability profile
    const probe = await nodeA.probePeer(statusB.nodeId)
    expect(probe.online).toBe(true)
    expect(probe.profile?.deviceClass).toBe('iot-edge')
    expect(probe.profile?.capabilities.tags).toEqual(['arm64', 'sensor'])
  })

  it('computes accurate session catalog diff and Git workspace affinity', () => {
    const repoDir = path.join(tmpRoot, 'local-repo')
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(repoDir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/aether/demo.git\n')

    const makeItem = (id: string, seq: number, hash: string, updatedAt: number, gitRemote?: string): MeshSessionCatalogItem => ({
      sessionId: id,
      title: `Session ${id}`,
      mode: gitRemote ? 'bound-project' : 'managed-scratch',
      agentId: null,
      createdAt: 1000,
      updatedAt,
      turnCount: seq,
      messageCount: seq * 2,
      subagentCount: 0,
      isRunning: false,
      revision: { historyDbSeq: seq, contentHash: hash, lamportSeq: seq },
      workspace: gitRemote
        ? { mode: 'bound-project', originalPath: '/remote/demo', normalizedName: 'demo', gitRemote, fileCount: 5, totalBytes: 500 }
        : { mode: 'managed-scratch', fileCount: 0, totalBytes: 0 },
    })

    const diff = diffSessionCatalogs({
      peerNodeId: 'peer-1',
      peerDisplayName: 'Server-1',
      peerOnline: true,
      knownProjectPaths: [repoDir],
      localItems: [
        makeItem('same', 2, 'hash-2', 2000),
        makeItem('local-only', 1, 'hash-l', 1500),
        makeItem('remote-ahead', 2, 'hash-old', 2000),
        makeItem('diverged', 3, 'hash-a', 3000),
      ],
      remoteItems: [
        makeItem('same', 2, 'hash-2', 2000),
        makeItem('remote-only', 4, 'hash-r', 4000, 'git@github.com:aether/demo.git'),
        makeItem('remote-ahead', 5, 'hash-new', 5000),
        makeItem('diverged', 3, 'hash-b', 3100),
      ],
    })

    expect(diff.counts.inSync).toBe(1)
    expect(diff.counts.localOnly).toBe(1)
    expect(diff.counts.remoteOnly).toBe(1)
    expect(diff.counts.remoteAhead).toBe(1)
    expect(diff.counts.diverged).toBe(1)

    const remoteOnly = diff.entries.find(e => e.sessionId === 'remote-only')
    expect(remoteOnly?.workspaceAffinity).toBe('same-git-remote')
    expect(remoteOnly?.matchedLocalWorkspacePath).toBe(repoDir)
  })

  it('computes and applies minimal workspace delta while excluding .env and node_modules', () => {
    const srcWs = path.join(tmpRoot, 'ws-src')
    const dstWs = path.join(tmpRoot, 'ws-dst')
    fs.mkdirSync(path.join(srcWs, 'src'), { recursive: true })
    fs.mkdirSync(path.join(srcWs, 'node_modules', 'pkg'), { recursive: true })
    fs.mkdirSync(path.join(dstWs, 'src'), { recursive: true })

    fs.writeFileSync(path.join(srcWs, 'src', 'unchanged.ts'), 'export const a = 1\n')
    fs.writeFileSync(path.join(srcWs, 'src', 'changed.ts'), 'export const b = 2 // new\n')
    fs.writeFileSync(path.join(srcWs, '.env'), 'SECRET=topsecret\n')
    fs.writeFileSync(path.join(srcWs, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1')

    fs.writeFileSync(path.join(dstWs, 'src', 'unchanged.ts'), 'export const a = 1\n')
    fs.writeFileSync(path.join(dstWs, 'src', 'changed.ts'), 'export const b = 1 // old\n')
    fs.writeFileSync(path.join(dstWs, 'src', 'obsolete.ts'), 'remove me')

    const srcManifest = buildWorkspaceFileManifest(srcWs)
    const dstManifest = buildWorkspaceFileManifest(dstWs)
    expect(srcManifest.files.map(f => f.relativePosixPath).sort()).toEqual(['src/changed.ts', 'src/unchanged.ts'])

    const plan = computeWorkspaceDeltaPlan({
      sourceFiles: srcManifest.files,
      targetFiles: dstManifest.files,
      workspacePath: dstWs,
      propagateDeletes: true,
    })
    expect(plan.unchangedCount).toBe(1)
    expect(plan.changedFiles.map(f => f.relativePosixPath)).toEqual(['src/changed.ts'])
    expect(plan.deletedRelativePaths).toEqual(['src/obsolete.ts'])

    const archive = packWorkspaceDeltaFiles(srcWs, plan.changedFiles.map(f => f.relativePosixPath))
    const applied = applyWorkspaceDeltaArchive({
      targetDir: dstWs,
      archiveBuffer: archive,
      deletedRelativePaths: plan.deletedRelativePaths,
    })
    expect(applied.appliedFiles).toBe(1)
    expect(applied.deletedFiles).toBe(1)
    expect(fs.readFileSync(path.join(dstWs, 'src', 'changed.ts'), 'utf8')).toContain('new')
    expect(fs.existsSync(path.join(dstWs, 'src', 'obsolete.ts'))).toBe(false)
    expect(fs.existsSync(path.join(dstWs, '.env'))).toBe(false)
  })

  it('parses aether peer CLI arguments cleanly', () => {
    const enable = parseCliArgs(['peer', 'enable', '--name', 'lab-pi', '--class', 'iot-edge', '--tags', 'arm64,lab'])
    expect(enable.command).toBe('peer-enable')
    expect(enable.peerName).toBe('lab-pi')
    expect(enable.peerClass).toBe('iot-edge')
    expect(enable.peerTags).toEqual(['arm64', 'lab'])

    const sync = parseCliArgs(['peer', 'sync', 'Office-PC', 'sess-1,sess-2', '--direction', 'push', '--workspace', 'delta', '--json'])
    expect(sync.command).toBe('peer-sync')
    expect(sync.peerTarget).toBe('Office-PC')
    expect(sync.peerSessionIds).toEqual(['sess-1', 'sess-2'])
    expect(sync.peerDirection).toBe('push')
    expect(sync.peerWorkspaceMode).toBe('delta')
    expect(sync.json).toBe(true)
  })

  it('tolerates symmetric ±75s clock skew in both directions and rejects >120s skew', () => {
    const idL = getOrCreateNodeIdentity(nodeADir)
    const idR = getOrCreateNodeIdentity(nodeBDir)
    const verifierL = new MeshAuthVerifier()
    const verifierR = new MeshAuthVerifier()

    const peerR = {
      nodeId: idR.nodeId, displayName: 'Right', deviceClass: 'desktop' as const,
      publicKey: idR.publicKey, publicKeyFingerprint: idR.publicKeyFingerprint,
      trustLevel: 'sync' as const, endpoints: [], tags: [], pairedAt: 0, lastSeenAt: 0,
    }
    const peerL = {
      nodeId: idL.nodeId, displayName: 'Left', deviceClass: 'desktop' as const,
      publicKey: idL.publicKey, publicKeyFingerprint: idL.publicKeyFingerprint,
      trustLevel: 'sync' as const, endpoints: [], tags: [], pairedAt: 0, lastSeenAt: 0,
    }

    const makeToken = (iss: typeof idL, aud: string, iat: number) => {
      const claims = { iss: iss.nodeId, aud, iat, exp: iat + 60_000, jti: `j-${Math.random()}`, m: 'GET', p: '/api/v1/mesh/profile' }
      const enc = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
      return `Aether-Node ${enc}.${signWithNodeIdentity(enc, iss)}`
    }

    const now = Date.now()
    // +75s skew (sender ahead) and -75s skew (sender behind) must BOTH pass symmetrically
    expect(verifierL.verifyHeader({
      header: makeToken(idR, idL.nodeId, now + 75_000),
      localNodeId: idL.nodeId, method: 'GET', urlPath: '/api/v1/mesh/profile',
      requiredTrust: 'view', resolvePeer: () => peerR,
    }).nodeId).toBe(idR.nodeId)

    expect(verifierR.verifyHeader({
      header: makeToken(idL, idR.nodeId, now - 75_000),
      localNodeId: idR.nodeId, method: 'GET', urlPath: '/api/v1/mesh/profile',
      requiredTrust: 'view', resolvePeer: () => peerL,
    }).nodeId).toBe(idL.nodeId)

    // +130s skew must be rejected
    expect(() => verifierL.verifyHeader({
      header: makeToken(idR, idL.nodeId, now + 130_000),
      localNodeId: idL.nodeId, method: 'GET', urlPath: '/api/v1/mesh/profile',
      requiredTrust: 'view', resolvePeer: () => peerR,
    })).toThrow('时钟偏移')
  })

  it('emits real-time events on passive pairing and bilateral unpair, and surfaces peerError on offline diff', async () => {
    nodeA = new MeshService({ globalDir: nodeADir, disableMulticast: true })
    nodeB = new MeshService({ globalDir: nodeBDir, disableMulticast: true })
    await nodeA.configure({ enabled: true, displayName: 'Left', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false })
    await nodeB.configure({ enabled: true, displayName: 'Right', listenHost: '127.0.0.1', listenPort: 0, mdnsEnabled: false })

    const eventsA: string[] = []
    const eventsB: string[] = []
    const unsubA = nodeA.subscribeEvents(ev => eventsA.push(`${ev.kind}:${ev.role ?? ev.reason ?? ''}`))
    const unsubB = nodeB.subscribeEvents(ev => eventsB.push(`${ev.kind}:${ev.role ?? ev.reason ?? ''}`))

    const ticket = nodeA.openPairing('sync')
    await nodeB.pairWithPeer({ pairUrl: ticket.pairUrl })
    expect(eventsA).toContain('pairing_changed:')
    expect(eventsA).toContain('peer_paired:responder')
    expect(eventsB).toContain('peer_paired:initiator')
    expect(nodeA.getStatus().activePairingTicket).toBeNull()

    const nodeAId = nodeA.getIdentity().nodeId
    const nodeBId = nodeB.getIdentity().nodeId

    // Bilateral unpair while both nodes are online notifies nodeB in real time
    nodeA.removePeer(nodeBId)
    await new Promise(r => setTimeout(r, 200))
    expect(nodeB.listPeers().some(p => p.nodeId === nodeAId)).toBe(false)
    expect(eventsB).toContain('peer_removed:removed_by_peer')

    // Re-pair, stop nodeB, and verify diffPeerCatalog exposes peerError instead of silently pretending empty
    const ticket2 = nodeA.openPairing('sync')
    await nodeB.pairWithPeer({ pairUrl: ticket2.pairUrl })
    await nodeB.stop()
    const offlineDiff = await nodeA.diffPeerCatalog(nodeBId, 'default')
    expect(offlineDiff.peerOnline).toBe(false)
    expect(offlineDiff.peerErrorCode).toBe('PEER_UNREACHABLE')
    expect(offlineDiff.peerError).toBeTruthy()

    unsubA()
    unsubB()
  })
})
