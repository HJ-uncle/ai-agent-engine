/** Recovery admission must fence the check/open gap without deleting a successor. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { acquireResourceLease, acquireResourceLeaseAsync, recoverOrphanInProcessLease, sweepOrphanInProcessLeases, type LeaseOwner } from '../binding-lease.js'
import { repositoryOwnerIdentity } from '../repository-process.js'

let fixture: string
let file: string

beforeEach(() => {
  fixture = path.resolve('.e2e-tmp', `binding-recovery-admission-${randomUUID()}`)
  fs.mkdirSync(fixture, { recursive: true })
  file = path.join(fixture, 'session.lock')
})

afterEach(() => {
  vi.restoreAllMocks()
  const resolved = path.resolve(fixture)
  if (!resolved.startsWith(path.resolve('.e2e-tmp') + path.sep) || !path.basename(resolved).startsWith('binding-recovery-admission-'))
    throw new Error('Unsafe fixture cleanup')
  fs.rmSync(resolved, { recursive: true, force: true })
})

it('does not admit a session when recovery starts between the guard check and exclusive open', () => {
  const open = fs.openSync.bind(fs)
  let interleaved = false
  vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
    if (target === file && flags === 'wx' && !interleaved) {
      interleaved = true
      fs.writeFileSync(file + '.recovery.lock', 'active guard')
    }
    return open(target, flags, mode)
  })
  expect(() => acquireResourceLease(file, 'workspace session')).toThrow('recovery is in progress')
  expect(interleaved).toBe(true)
  expect(fs.existsSync(file)).toBe(false)
  expect(fs.readFileSync(file + '.recovery.lock', 'utf8')).toBe('active guard')
})

it('retains a successor generation when the post-open recovery fence rejects admission', () => {
  const exists = fs.existsSync.bind(fs)
  const successor: LeaseOwner = { pid: process.pid, generation: randomUUID(), acquiredAt: new Date().toISOString(), resource: 'workspace session' }
  let guardChecks = 0
  vi.spyOn(fs, 'existsSync').mockImplementation(target => {
    if (target === file + '.recovery.lock' && ++guardChecks === 2) {
      fs.writeFileSync(file, JSON.stringify(successor))
      fs.writeFileSync(file + '.recovery.lock', 'active guard')
    }
    return exists(target)
  })
  expect(() => acquireResourceLease(file, 'workspace session')).toThrow('recovery is in progress')
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(successor)
})

it('archives a verified orphan in-process lease left by an exited process and unblocks acquisition', async () => {
  const orphan: LeaseOwner = {
    pid: 999999,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: 'workspace session',
    tenantId: 'default',
    sessionId: 'sess-orphan',
    birth: '133500000000000000',
    leaseKind: 'in-process'
  }
  fs.writeFileSync(file, JSON.stringify(orphan) + '\n', 'utf8')
  const lease = await acquireResourceLeaseAsync(file, 'workspace session', { tenantId: 'default', sessionId: 'sess-orphan' }, 0, { leaseKind: 'in-process' })
  try {
    expect(lease.owner.pid).toBe(process.pid)
    expect(lease.owner.leaseKind).toBe('in-process')
    expect(lease.owner.birth).toMatch(/^\d{15,20}$/)
    expect(fs.existsSync(`${file}.recovered-${orphan.generation}.json`)).toBe(true)
  } finally {
    lease.release()
  }
})

it('refuses to recover a live in-process lease held by the current process', () => {
  const held = acquireResourceLease(file, 'workspace session', { tenantId: 'default', sessionId: 'sess-live' }, { leaseKind: 'in-process' })
  try {
    expect(held.owner.birth).toBe(repositoryOwnerIdentity().birth)
    expect(recoverOrphanInProcessLease(file, { tenantId: 'default', sessionId: 'sess-live' })).toBe(false)
    expect(fs.existsSync(file)).toBe(true)
  } finally {
    held.release()
  }
})

it('refuses to auto-recover legacy or non-in-process leases without verified in-process metadata', () => {
  const legacy: LeaseOwner = {
    pid: 999999,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: 'workspace session',
    tenantId: 'default',
    sessionId: 'sess-legacy'
  }
  fs.writeFileSync(file, JSON.stringify(legacy) + '\n', 'utf8')
  expect(recoverOrphanInProcessLease(file, { tenantId: 'default', sessionId: 'sess-legacy' })).toBe(false)
  expect(fs.existsSync(file)).toBe(true)
})

it('sweeps orphan in-process session and write locks during startup while leaving legacy locks intact', () => {
  const bindingsFile = path.join(fixture, '.aether-workspace-bindings.json')
  const sessionLock = `${bindingsFile}.session-abc123.lock`
  const writeLock = `${bindingsFile}.write.lock`
  const legacyLock = `${bindingsFile}.session-legacy.lock`
  const orphanSession: LeaseOwner = {
    pid: 999999,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: 'workspace session',
    tenantId: 'default',
    sessionId: 'sess-1',
    birth: '133500000000000000',
    leaseKind: 'in-process'
  }
  const orphanWrite: LeaseOwner = {
    pid: 999999,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: 'workspace binding state',
    birth: '133500000000000000',
    leaseKind: 'in-process'
  }
  const legacy: LeaseOwner = {
    pid: 999999,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: 'workspace session'
  }
  fs.writeFileSync(sessionLock, JSON.stringify(orphanSession) + '\n', 'utf8')
  fs.writeFileSync(writeLock, JSON.stringify(orphanWrite) + '\n', 'utf8')
  fs.writeFileSync(legacyLock, JSON.stringify(legacy) + '\n', 'utf8')

  const recovered = sweepOrphanInProcessLeases(bindingsFile)
  expect(recovered.sort()).toEqual([sessionLock, writeLock].sort())
  expect(fs.existsSync(sessionLock)).toBe(false)
  expect(fs.existsSync(writeLock)).toBe(false)
  expect(fs.existsSync(legacyLock)).toBe(true)
  expect(fs.existsSync(`${sessionLock}.recovered-${orphanSession.generation}.json`)).toBe(true)
  expect(fs.existsSync(`${writeLock}.recovered-${orphanWrite.generation}.json`)).toBe(true)
})
