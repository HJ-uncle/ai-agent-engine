import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { auditRepositoryJob, auditRepositoryJobAsync, repositoryOwnerIdentity, repositoryOwnerIdentityAsync } from './repository-process.js'
import { repositoryJobName } from './repository-platform.js'

export type LeaseKind = 'in-process' | 'repository-child'
export interface LeaseOwner { pid: number; generation: string; acquiredAt: string; resource: string; tenantId?: string; sessionId?: string; recoveryKind?: 'workspace-binding-metadata'; birth?: string; leaseKind?: LeaseKind }
export interface ResourceLease { owner: Readonly<LeaseOwner>; assertOwned(): void; release(): void }

export interface LeaseWaitOptions { waitMs?: number; signal?: AbortSignal; operation?: string }

// Hints only: every wake-up must still win the exclusive file create. Keep
// other processes (and other worker threads) on a bounded polling fallback.
const localLeases = new Set<string>()
const waiters = new Map<string, Set<() => void>>()
export function hasLocalLease(file: string): boolean { return localLeases.has(file) }

function waitForRelease(file: string, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const pending = waiters.get(file) ?? new Set<() => void>()
    const wake = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', wake)
      pending.delete(wake)
      if (!pending.size) waiters.delete(file)
      resolve()
    }
    const timer = setTimeout(wake, ms)
    pending.add(wake)
    waiters.set(file, pending)
    signal?.addEventListener('abort', wake, { once: true })
    if (signal?.aborted) wake()
  })
}

function current(file: string): LeaseOwner | undefined {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) throw new Error('Resource lease must not be a symbolic link')
    if (stat.size > 16 * 1024) throw new Error('Resource lease metadata is too large')
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!value || typeof value !== 'object') throw new Error('Resource lease metadata is invalid')
    const candidate = value as Partial<LeaseOwner>
    if (!Number.isSafeInteger(candidate.pid) || candidate.pid! <= 0 || typeof candidate.generation !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(candidate.generation) || typeof candidate.acquiredAt !== 'string' || typeof candidate.resource !== 'string') throw new Error('Resource lease metadata is invalid')
    return candidate as LeaseOwner
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

export function readResourceLease(file: string): Readonly<LeaseOwner> | undefined {
  return current(file)
}

/** This guard owns only synchronous metadata recovery, never Git descendants.
 * Its exact process identity ending is therefore sufficient to retire it. */
export function acquireResourceRecoveryLease(file: string, context: { tenantId: string; sessionId: string }): ResourceLease {
  const guard = file + '.recovery.lock'
  const held = current(guard)
  if (held) {
    if (held.recoveryKind !== 'workspace-binding-metadata' || held.tenantId !== context.tenantId || held.sessionId !== context.sessionId
      || typeof held.birth !== 'string' || !/^\d{15,20}$/.test(held.birth))
      throw new Error('Workspace recovery guard identity is unverifiable')
    const proof = auditRepositoryJob(repositoryJobName(held.generation), { pid: held.pid, birth: held.birth, alive: true })
    if (!proof.verified) throw new Error('Workspace recovery is still running')
    const latest = current(guard)
    if (!latest || latest.generation !== held.generation || latest.pid !== held.pid || latest.birth !== held.birth)
      throw new Error('Workspace recovery guard ownership changed')
    const archive = `${guard}.recovered-${held.generation}.json`
    if (fs.existsSync(archive)) throw new Error('Workspace recovery guard archive already exists')
    fs.renameSync(guard, archive)
  }
  const identity = repositoryOwnerIdentity()
  return acquireResourceLease(guard, 'workspace session recovery', context, { recoveryKind: 'workspace-binding-metadata', birth: identity.birth })
}

export async function acquireResourceRecoveryLeaseAsync(file: string, context: { tenantId: string; sessionId: string }): Promise<ResourceLease> {
  const guard = file + '.recovery.lock'
  const held = current(guard)
  if (held) {
    if (held.recoveryKind !== 'workspace-binding-metadata' || held.tenantId !== context.tenantId || held.sessionId !== context.sessionId
      || typeof held.birth !== 'string' || !/^\d{15,20}$/.test(held.birth))
      throw new Error('Workspace recovery guard identity is unverifiable')
    const proof = await auditRepositoryJobAsync(repositoryJobName(held.generation), { pid: held.pid, birth: held.birth, alive: true })
    if (!proof.verified) throw new Error('Workspace recovery is still running')
    const latest = current(guard)
    if (!latest || latest.generation !== held.generation || latest.pid !== held.pid || latest.birth !== held.birth)
      throw new Error('Workspace recovery guard ownership changed')
    const archive = `${guard}.recovered-${held.generation}.json`
    if (fs.existsSync(archive)) throw new Error('Workspace recovery guard archive already exists')
    fs.renameSync(guard, archive)
  }
  const identity = await repositoryOwnerIdentityAsync()
  return acquireResourceLease(guard, 'workspace session recovery', context, { recoveryKind: 'workspace-binding-metadata', birth: identity.birth })
}

/** Exclusive files work across manager instances and processes. A crashed owner
 * is reported, never guessed dead or silently displaced while its child may live. */
export function acquireResourceLease(file: string, resource: string, context?: { tenantId: string; sessionId: string }, recovery?: Pick<LeaseOwner, 'recoveryKind' | 'birth' | 'leaseKind'>): ResourceLease {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const birth = recovery?.birth ?? (recovery?.leaseKind === 'in-process' ? repositoryOwnerIdentity().birth : undefined)
  const owner: LeaseOwner = Object.freeze({ pid: process.pid, generation: randomUUID(), acquiredAt: new Date().toISOString(), resource, ...context, ...recovery, ...(birth ? { birth } : {}) })
  let descriptor: number
  try {
    if (fs.existsSync(file + '.recovery.lock')) throw Object.assign(new Error('Resource recovery is in progress'), { code: 'EEXIST' })
    descriptor = fs.openSync(file, 'wx', 0o600)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    let held: LeaseOwner | undefined, ownerMetadataError: string | undefined
    try { held = current(file) }
    catch (metadataError) { ownerMetadataError = metadataError instanceof Error ? metadataError.message : String(metadataError) }
    const problem = new Error(`Resource is busy: ${resource}; owner pid=${held?.pid ?? 'unknown'} generation=${held?.generation ?? 'unreadable'}. Retry after the operation closes; orphan leases require verified recovery.`)
    Object.assign(problem, { code: 'WORKSPACE_LEASE_BUSY', leaseFile: file, owner: held, ownerMetadataError })
    throw problem
  }
  try { fs.writeFileSync(descriptor, JSON.stringify(owner) + '\n', 'utf8'); fs.fsyncSync(descriptor) }
  catch (error) { fs.closeSync(descriptor); fs.unlinkSync(file); throw error }
  fs.closeSync(descriptor)
  // Recovery may start after the pre-open check. Do not admit side effects
  // from that window, and never remove a replacing generation while yielding.
  if (fs.existsSync(file + '.recovery.lock')) {
    if (current(file)?.generation === owner.generation) fs.unlinkSync(file)
    throw Object.assign(new Error(`Resource is busy: ${resource}; recovery is in progress`), { code: 'WORKSPACE_LEASE_BUSY', leaseFile: file })
  }
  let released = false
  const assertOwned = () => {
    if (released || current(file)?.generation !== owner.generation) throw new Error('Resource lease ownership changed')
  }
  localLeases.add(file)
  return { owner, assertOwned, release() {
    if (released) return
    try {
      assertOwned()
      fs.unlinkSync(file)
      released = true
    } finally {
      localLeases.delete(file)
      waiters.get(file)?.forEach(wake => wake())
    }
  } }
}

/** Pure in-process leases (uploads, metadata binds/unbinds, state writes) never
 * spawn persistent external descendants; verifying exact (pid, birth) exit via
 * native audit is sufficient to archive an orphan lease safely. */
export function recoverOrphanInProcessLease(file: string, context?: { tenantId?: string; sessionId?: string }): boolean {
  if (!fs.existsSync(file) && !fs.existsSync(file + '.recovery.lock')) return false
  const guardContext = { tenantId: context?.tenantId ?? '*', sessionId: context?.sessionId ?? '*' }
  let recovery: ResourceLease
  try { recovery = acquireResourceRecoveryLease(file, guardContext) }
  catch { return false }
  try {
    const initial = readResourceLease(file)
    if (!initial || initial.leaseKind !== 'in-process' || typeof initial.birth !== 'string' || !/^\d{15,20}$/.test(initial.birth)) return false
    if (context?.tenantId !== undefined && initial.tenantId !== context.tenantId) return false
    if (context?.sessionId !== undefined && initial.sessionId !== context.sessionId) return false
    const proof = auditRepositoryJob(repositoryJobName(initial.generation), { pid: initial.pid, birth: initial.birth, alive: true })
    if (!proof.verified) return false
    const latest = readResourceLease(file)
    if (!latest || latest.pid !== initial.pid || latest.generation !== initial.generation
      || latest.birth !== initial.birth || latest.leaseKind !== 'in-process') return false
    const archived = `${file}.recovered-${latest.generation}.json`
    if (fs.existsSync(archived)) return false
    recovery.assertOwned()
    fs.renameSync(file, archived)
    return true
  } catch {
    return false
  } finally { recovery.release() }
}

export async function recoverOrphanInProcessLeaseAsync(file: string, context?: { tenantId?: string; sessionId?: string }): Promise<boolean> {
  if (!fs.existsSync(file) && !fs.existsSync(file + '.recovery.lock')) return false
  const guardContext = { tenantId: context?.tenantId ?? '*', sessionId: context?.sessionId ?? '*' }
  let recovery: ResourceLease
  try { recovery = await acquireResourceRecoveryLeaseAsync(file, guardContext) }
  catch { return false }
  try {
    const initial = readResourceLease(file)
    if (!initial || initial.leaseKind !== 'in-process' || typeof initial.birth !== 'string' || !/^\d{15,20}$/.test(initial.birth)) return false
    if (context?.tenantId !== undefined && initial.tenantId !== context.tenantId) return false
    if (context?.sessionId !== undefined && initial.sessionId !== context.sessionId) return false
    const proof = await auditRepositoryJobAsync(repositoryJobName(initial.generation), { pid: initial.pid, birth: initial.birth, alive: true })
    if (!proof.verified) return false
    const latest = readResourceLease(file)
    if (!latest || latest.pid !== initial.pid || latest.generation !== initial.generation
      || latest.birth !== initial.birth || latest.leaseKind !== 'in-process') return false
    const archived = `${file}.recovered-${latest.generation}.json`
    if (fs.existsSync(archived)) return false
    recovery.assertOwned()
    fs.renameSync(file, archived)
    return true
  } catch {
    return false
  } finally { recovery.release() }
}

/** Startup sweep: archive verified orphan in-process session/state locks beside
 * the bindings file so an earlier crash cannot block the next engine boot. */
export function sweepOrphanInProcessLeases(bindingsFile: string): string[] {
  const dir = path.dirname(bindingsFile)
  const base = path.basename(bindingsFile)
  const recovered: string[] = []
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return recovered }
  for (const name of entries) {
    const isSessionLock = name.startsWith(`${base}.session-`) && name.endsWith('.lock') && !name.endsWith('.recovery.lock')
    const isWriteLock = name === `${base}.write.lock`
    if (!isSessionLock && !isWriteLock) continue
    const target = path.join(dir, name)
    try {
      if (recoverOrphanInProcessLease(target)) recovered.push(target)
    } catch { /* Never block engine startup on an unreadable lock file. */ }
  }
  return recovered
}

/** Read requests may queue behind a short lease. A fixed deadline preserves
 * failure visibility; stale owner files are never removed by this wait unless
 * verified as an exited in-process orphan lease. */
export async function acquireResourceLeaseAsync(
  file: string,
  resource: string,
  context: { tenantId: string; sessionId: string } | undefined,
  waitMs = 0,
  options?: Pick<LeaseOwner, 'leaseKind'> & Pick<LeaseWaitOptions, 'signal' | 'operation'>
): Promise<ResourceLease> {
  const start = performance.now()
  const deadline = start + Math.max(0, Math.min(waitMs || 0, 30_000))
  const signal = options?.signal
  let triedRecovery = false
  let acquired: number | undefined
  const diagnose = () => {
    const now = performance.now()
    const waited = (acquired ?? now) - start
    const held = acquired === undefined ? 0 : now - acquired
    if (waited < 250 && held < 1000) return
    const label = options?.operation
    const operation = label && /^[a-z][a-z0-9_.:-]{0,47}$/i.test(label) ? label : 'workspace'
    console.warn('[workspace] slow lease', { operation, acquired: acquired !== undefined, waitMs: Math.round(waited), holdMs: Math.round(held) })
  }
  try {
    if (options?.leaseKind === 'in-process') {
      await repositoryOwnerIdentityAsync()
    }
    for (;;) {
      signal?.throwIfAborted()
      try {
        // Only the recovery metadata belongs in the cross-process lock file.
        const lease = acquireResourceLease(file, resource, context, { leaseKind: options?.leaseKind })
        acquired = performance.now()
        return { ...lease, release() { try { lease.release() } finally { diagnose() } } }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'WORKSPACE_LEASE_BUSY') throw error
        const local = hasLocalLease(file)
        if (!local && !triedRecovery) {
          triedRecovery = true
          if (await recoverOrphanInProcessLeaseAsync(file, context)) continue
        }
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw error
        await waitForRelease(file, Math.ceil(local ? remaining : Math.min(20, remaining)), signal)
        signal?.throwIfAborted()
        if (performance.now() >= deadline) throw error
      }
    }
  } catch (error) {
    diagnose()
    throw error
  }
}
