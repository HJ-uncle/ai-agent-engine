import { normalizeGitRemote } from '../portability/workspace-fingerprint.js'
import type {
  MeshScheduleResult,
  NodeCapabilityProfile,
  ScheduleConstraints,
  ScoredPeerCandidate,
  TrustedPeerRecord,
} from './types.js'

export interface PeerScheduleProbeInput {
  peer: TrustedPeerRecord
  online: boolean
  latencyMs?: number
  profile?: NodeCapabilityProfile
}

/**
 * Capability-aware multi-factor node scheduler.
 * Evaluates trust boundary (must be `dispatch`), hardware resources, required/preferred tags,
 * active concurrency load, RTT latency, device class preference, and Git workspace affinity.
 */
export function scorePeerCandidates(
  probes: readonly PeerScheduleProbeInput[],
  constraints: ScheduleConstraints = {},
): MeshScheduleResult {
  const requiredTags = (constraints.requiredTags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean)
  const preferredTags = (constraints.preferredTags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean)
  const normalizedWantedRemote = constraints.gitRemote ? normalizeGitRemote(constraints.gitRemote) : null
  const allowSet = constraints.candidateNodeIds?.length ? new Set(constraints.candidateNodeIds) : null

  const candidates: ScoredPeerCandidate[] = probes.map(({ peer, online, latencyMs, profile }) => {
    const reasons: string[] = []
    const effectiveProfile = profile ?? peer.lastProfile
    const deviceClass = effectiveProfile?.deviceClass ?? peer.deviceClass

    if (allowSet && !allowSet.has(peer.nodeId)) {
      return {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        deviceClass,
        online,
        eligible: false,
        score: 0,
        latencyMs,
        reasons,
        disqualifyReason: '不在指定候选节点范围内',
        profile: effectiveProfile,
      }
    }

    if (peer.trustLevel !== 'dispatch') {
      return {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        deviceClass,
        online,
        eligible: false,
        score: 0,
        latencyMs,
        reasons,
        disqualifyReason: `信任等级为 ${peer.trustLevel}，需要 dispatch 权限`,
        profile: effectiveProfile,
      }
    }

    if (!online || !effectiveProfile) {
      return {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        deviceClass,
        online: false,
        eligible: false,
        score: 0,
        latencyMs,
        reasons,
        disqualifyReason: '节点当前离线或无法探活',
        profile: effectiveProfile,
      }
    }

    // Trust permits dispatch; it does not mean the peer has an executor installed.
    if (profile?.nodeId !== peer.nodeId || profile.capabilities?.taskExecution !== true) {
      return {
        nodeId: peer.nodeId, displayName: peer.displayName, deviceClass, online, eligible: false,
        score: 0, latencyMs, reasons, profile: effectiveProfile,
        disqualifyReason: '设备未配置任务执行器或版本过旧',
      }
    }

    const peerTags = new Set([
      ...peer.tags.map(t => t.toLowerCase()),
      ...(effectiveProfile.capabilities.tags ?? []).map(t => t.toLowerCase()),
    ])

    for (const reqTag of requiredTags) {
      if (!peerTags.has(reqTag)) {
        return {
          nodeId: peer.nodeId,
          displayName: peer.displayName,
          deviceClass,
          online: true,
          eligible: false,
          score: 0,
          latencyMs,
          reasons,
          disqualifyReason: `缺少必需标签「${reqTag}」`,
          profile: effectiveProfile,
        }
      }
    }

    if (constraints.minFreeMemMB && effectiveProfile.resources.freeMemMB < constraints.minFreeMemMB) {
      return {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        deviceClass,
        online: true,
        eligible: false,
        score: 0,
        latencyMs,
        reasons,
        disqualifyReason: `可用内存 ${effectiveProfile.resources.freeMemMB}MB 低于要求 ${constraints.minFreeMemMB}MB`,
        profile: effectiveProfile,
      }
    }

    if (constraints.minCpuCores && effectiveProfile.resources.cpuCores < constraints.minCpuCores) {
      return {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        deviceClass,
        online: true,
        eligible: false,
        score: 0,
        latencyMs,
        reasons,
        disqualifyReason: `CPU 核心数 ${effectiveProfile.resources.cpuCores} 低于要求 ${constraints.minCpuCores}`,
        profile: effectiveProfile,
      }
    }

    // Scoring model (0 ~ 100+ transparent additive points)
    let score = 40
    reasons.push('在线且具备 dispatch 权限 (+40)')

    // 1. Device class preference
    if (constraints.preferredDeviceClass) {
      if (deviceClass === constraints.preferredDeviceClass) {
        score += 18
        reasons.push(`匹配偏好形态 ${deviceClass} (+18)`)
      }
    } else if (deviceClass === 'server') {
      score += 10
      reasons.push('服务器形态优先 (+10)')
    } else if (deviceClass === 'desktop') {
      score += 6
      reasons.push('桌面端形态 (+6)')
    }

    // 2. Runtime load & concurrency headroom
    const maxConc = Math.max(1, effectiveProfile.runtime.maxConcurrency || 2)
    const active = Math.max(0, effectiveProfile.runtime.activeRuns || 0)
    const loadRatio = Math.min(1, active / maxConc)
    const idleBonus = Math.round((1 - loadRatio) * (constraints.preferIdle === false ? 10 : 20))
    score += idleBonus
    reasons.push(active === 0 ? `空闲无负载 (+${idleBonus})` : `当前并发 ${active}/${maxConc} (+${idleBonus})`)

    // 3. Hardware headroom (CPU + free RAM)
    const memScore = Math.min(12, Math.round(effectiveProfile.resources.freeMemMB / 1024))
    const cpuScore = Math.min(10, Math.round(effectiveProfile.resources.cpuCores / 2))
    score += memScore + cpuScore
    reasons.push(`算力余量 ${effectiveProfile.resources.cpuCores}C/${effectiveProfile.resources.freeMemMB}MB (+${memScore + cpuScore})`)

    // 4. Network RTT latency bonus
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      const rttBonus = latencyMs <= 20 ? 10 : latencyMs <= 80 ? 7 : latencyMs <= 250 ? 3 : 0
      if (rttBonus > 0) {
        score += rttBonus
        reasons.push(`低延迟 ${latencyMs}ms (+${rttBonus})`)
      }
    }

    // 5. Preferred tag matches
    let matchedPreferred = 0
    for (const tag of preferredTags) {
      if (peerTags.has(tag)) matchedPreferred += 1
    }
    if (matchedPreferred > 0) {
      const tagBonus = Math.min(15, matchedPreferred * 6)
      score += tagBonus
      reasons.push(`命中 ${matchedPreferred} 个偏好标签 (+${tagBonus})`)
    }

    // 6. Git repository affinity (avoids copying full workspace!)
    if (normalizedWantedRemote) {
      const hasRepo = (effectiveProfile.capabilities.repoRemotes ?? [])
        .some(remote => normalizeGitRemote(remote) === normalizedWantedRemote)
      if (hasRepo) {
        score += 18
        reasons.push('节点已有同 Git 仓库，可零拷贝/增量续跑 (+18)')
      }
    }

    return {
      nodeId: peer.nodeId,
      displayName: peer.displayName,
      deviceClass,
      online: true,
      eligible: true,
      score,
      latencyMs,
      reasons,
      profile: effectiveProfile,
    }
  })

  candidates.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999)
  })

  return {
    recommended: candidates.find(c => c.eligible) ?? null,
    candidates,
    evaluatedAt: Date.now(),
  }
}
