import { randomUUID } from 'node:crypto'
import { MeshError, type ExecutionLeaseRecord } from './types.js'

const DEFAULT_LEASE_TTL_MS = 30_000
const MIN_LEASE_TTL_MS = 5_000
const MAX_LEASE_TTL_MS = 300_000

/**
 * Single-writer ExecutionLease manager with monotonic fencing epochs.
 * Prevents split-brain concurrent execution on the same sessionId across LAN/IoT nodes.
 */
export class ExecutionLeaseManager {
  private readonly leases = new Map<string, ExecutionLeaseRecord>()
  private readonly epochs = new Map<string, number>()

  private pruneExpired(now = Date.now()): void {
    for (const [sessionId, lease] of this.leases.entries()) {
      if (lease.expiresAt <= now) {
        this.leases.delete(sessionId)
      }
    }
  }

  private clampTtl(ttlMs?: number): number {
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) return DEFAULT_LEASE_TTL_MS
    return Math.min(MAX_LEASE_TTL_MS, Math.max(MIN_LEASE_TTL_MS, Math.trunc(ttlMs)))
  }

  acquire(input: {
    sessionId: string
    ownerNodeId: string
    ownerDisplayName: string
    purpose: ExecutionLeaseRecord['purpose']
    ttlMs?: number
    force?: boolean
  }): ExecutionLeaseRecord {
    const now = Date.now()
    this.pruneExpired(now)
    const ttl = this.clampTtl(input.ttlMs)
    const existing = this.leases.get(input.sessionId)

    if (existing && existing.ownerNodeId !== input.ownerNodeId && !input.force) {
      throw new MeshError(
        'LEASE_CONFLICT',
        `会话「${input.sessionId}」当前正由节点「${existing.ownerDisplayName}」持有执行租约（epoch=${existing.epoch}），请等待完成或显式强制接管。`,
        409,
        { currentLease: existing },
      )
    }

    // Re-entrant acquisition by the same owner renews without bumping epoch unnecessarily,
    // while handoff / new owner / forced takeover strictly increments the monotonic fencing epoch.
    if (existing && existing.ownerNodeId === input.ownerNodeId && !input.force) {
      const updated: ExecutionLeaseRecord = {
        ...existing,
        purpose: input.purpose,
        renewedAt: now,
        expiresAt: now + ttl,
      }
      this.leases.set(input.sessionId, updated)
      return updated
    }

    const nextEpoch = (this.epochs.get(input.sessionId) ?? 0) + 1
    this.epochs.set(input.sessionId, nextEpoch)
    const record: ExecutionLeaseRecord = {
      sessionId: input.sessionId,
      leaseId: `lease_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      ownerNodeId: input.ownerNodeId,
      ownerDisplayName: input.ownerDisplayName,
      epoch: nextEpoch,
      acquiredAt: now,
      renewedAt: now,
      expiresAt: now + ttl,
      purpose: input.purpose,
    }
    this.leases.set(input.sessionId, record)
    return record
  }

  renew(input: {
    sessionId: string
    leaseId: string
    ownerNodeId: string
    ttlMs?: number
  }): ExecutionLeaseRecord {
    const now = Date.now()
    this.pruneExpired(now)
    const existing = this.leases.get(input.sessionId)
    if (!existing) {
      throw new MeshError('LEASE_NOT_FOUND', `会话「${input.sessionId}」的租约已过期或不存在。`, 404)
    }
    if (existing.leaseId !== input.leaseId || existing.ownerNodeId !== input.ownerNodeId) {
      throw new MeshError(
        'LEASE_CONFLICT',
        `租约已被其他节点接管（当前 owner=${existing.ownerDisplayName}, epoch=${existing.epoch}）。`,
        409,
        { currentLease: existing },
      )
    }
    const ttl = this.clampTtl(input.ttlMs)
    const renewed: ExecutionLeaseRecord = {
      ...existing,
      renewedAt: now,
      expiresAt: now + ttl,
    }
    this.leases.set(input.sessionId, renewed)
    return renewed
  }

  release(input: {
    sessionId: string
    leaseId?: string
    ownerNodeId?: string
    force?: boolean
  }): boolean {
    const now = Date.now()
    this.pruneExpired(now)
    const existing = this.leases.get(input.sessionId)
    if (!existing) return false
    if (!input.force) {
      if (input.leaseId && existing.leaseId !== input.leaseId) return false
      if (input.ownerNodeId && existing.ownerNodeId !== input.ownerNodeId) return false
    }
    this.leases.delete(input.sessionId)
    return true
  }

  /** Assert that an incoming write carries a valid fencing epoch for the current holder. */
  assertFencingEpoch(sessionId: string, ownerNodeId: string, epoch: number): void {
    const now = Date.now()
    this.pruneExpired(now)
    const existing = this.leases.get(sessionId)
    if (!existing) {
      throw new MeshError('LEASE_NOT_FOUND', `会话「${sessionId}」未持有有效执行租约。`, 409)
    }
    if (existing.ownerNodeId !== ownerNodeId || existing.epoch !== epoch) {
      throw new MeshError(
        'LEASE_CONFLICT',
        `过期 fencing epoch=${epoch}（当前有效 epoch=${existing.epoch}，持有者 ${existing.ownerDisplayName}）。`,
        409,
        { currentLease: existing },
      )
    }
  }

  get(sessionId: string): ExecutionLeaseRecord | null {
    this.pruneExpired()
    return this.leases.get(sessionId) ?? null
  }

  list(): ExecutionLeaseRecord[] {
    this.pruneExpired()
    return Array.from(this.leases.values()).sort((a, b) => b.acquiredAt - a.acquiredAt)
  }

  clear(): void {
    this.leases.clear()
  }
}
