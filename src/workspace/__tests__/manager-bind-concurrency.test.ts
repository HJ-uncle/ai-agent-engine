import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { WorkspaceManager } from '../manager.js'
import { acquireResourceLease } from '../binding-lease.js'

let fixture = ''
let root = ''
let project = ''
let bindingsFile = ''

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-bind-concurrency-'))
  root = path.join(fixture, 'private')
  project = path.join(fixture, 'project')
  bindingsFile = path.join(fixture, 'workspace-bindings.json')
  fs.mkdirSync(root)
  fs.mkdirSync(project)
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', bindingsFile)
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(fixture, { recursive: true, force: true })
})

describe('WorkspaceManager asynchronous binding', () => {
  it('waits for an active session bind instead of returning WORKSPACE_LEASE_BUSY', async () => {
    const manager = new WorkspaceManager(root)
    const ctx = { tenantId: 'tenant', sessionId: 'session' }
    const leaseFile = `${bindingsFile}.session-${createHash('sha256').update('tenant\u0000session').digest('hex')}.lock`
    const holder = acquireResourceLease(leaseFile, 'workspace session', ctx)

    let settled = false
    const pending = manager.bindSnapshotAsync(ctx, project, 1_000).then(result => {
      settled = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(settled).toBe(false)

    holder.release()
    await expect(pending).resolves.toMatchObject({ root: fs.realpathSync(project) })
  })

  it('waits before writing once, refuses live owners and marks upload leases for verified recovery', async () => {
    const manager = new WorkspaceManager(root)
    const ctx = { tenantId: 'tenant', sessionId: 'session' }
    const file = `${bindingsFile}.session-${createHash('sha256').update('tenant\u0000session').digest('hex')}.lock`
    const snapshot = manager.bindingReadGuard(ctx).snapshot
    const holder = acquireResourceLease(file, 'workspace session', ctx, { leaseKind: 'in-process' })
    const write = vi.fn(async () => JSON.parse(fs.readFileSync(file, 'utf8')))
    await expect(manager.withBindingLease(ctx, snapshot, write, { waitMs: 30, leaseKind: 'in-process' })).rejects.toMatchObject({ code: 'WORKSPACE_LEASE_BUSY' })
    holder.assertOwned()
    expect(write).not.toHaveBeenCalled()
    const upload = manager.withBindingLease(ctx, snapshot, write, { waitMs: 3000, leaseKind: 'in-process' })
    setTimeout(() => holder.release(), 60)
    await expect(upload).resolves.toMatchObject({ leaseKind: 'in-process', birth: expect.any(String) })
    expect(write).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('read guards do not wait for Git, but reject a binding changed during I/O', async () => {
    const manager = new WorkspaceManager(root)
    const ctx = { tenantId: 'tenant', sessionId: 'session' }
    manager.bind(ctx, project)
    const leaseFile = `${bindingsFile}.session-${createHash('sha256').update('tenant\u0000session').digest('hex')}.lock`
    const guard = manager.bindingReadGuard(ctx)
    const holder = acquireResourceLease(leaseFile, 'Git status', ctx)
    try {
      expect(guard.snapshot.root).toBe(fs.realpathSync(project))
      expect(() => guard.assertCurrent()).not.toThrow()
    } finally { holder.release() }
    const other = path.join(fixture, 'other')
    fs.mkdirSync(other)
    manager.bindSnapshot(ctx, other)
    expect(() => guard.assertCurrent()).toThrow('Workspace binding changed')
  })
})
