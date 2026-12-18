import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { WorkspaceManager } from '../manager.js'
import { acquireResourceLease, acquireResourceLeaseAsync } from '../binding-lease.js'

let fixture = ''
let root = ''
let project = ''
let bindingsFile = ''

beforeEach(() => {
  const base = path.resolve('.e2e-tmp', 'manager-bind-concurrency')
  fs.mkdirSync(base, { recursive: true })
  fixture = fs.mkdtempSync(path.join(base, 'case-'))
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
  vi.useRealTimers()
  vi.restoreAllMocks()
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

  it('coalesces racing first selections, skips Git for an existing root and fences explicit rebinds', async () => {
    const manager = new WorkspaceManager(root)
    const ctx = { tenantId: 'tenant', sessionId: 'session' }
    const [first, second] = await Promise.all([manager.bindSnapshotAsync(ctx, project), manager.bindSnapshotAsync(ctx, project)])
    expect(first).toEqual(second)
    const rename = vi.spyOn(fs, 'renameSync')
    await manager.withBindingLease(ctx, first, async lease => {
      const owner = JSON.parse(fs.readFileSync(lease.resource.file, 'utf8'))
      expect(owner.leaseKind).toBe('repository-child')
      expect(owner).not.toHaveProperty('operation')
      await expect(manager.bindSnapshotAsync(ctx, project + path.sep, 0)).resolves.toEqual(first)
      await expect(manager.bindSnapshotAsync(ctx, project, { waitMs: 0, forceRebind: true })).rejects.toMatchObject({ code: 'WORKSPACE_LEASE_BUSY' })
      expect(rename).not.toHaveBeenCalled()
    }, { leaseKind: 'repository-child', operation: 'git.status' })
    const changed = await manager.bindSnapshotAsync(ctx, project, { forceRebind: true })
    expect(changed.epoch).not.toEqual(first.epoch)
    const mutation = vi.fn()
    await expect(manager.withBindingCommit(ctx, first, mutation)).rejects.toThrow('Workspace binding changed')
    expect(mutation).not.toHaveBeenCalled()
    await manager.withBindingCommit(ctx, changed, lease => {
      expect(JSON.parse(fs.readFileSync(lease.resource.file, 'utf8')).leaseKind).toBe('in-process')
      lease.assertCurrent()
      mutation()
    })
    expect(mutation).toHaveBeenCalledTimes(1)
  })

  it('cancels queued commits and state writes without changing the selection or leaking locks', async () => {
    const manager = new WorkspaceManager(root)
    const ctx = { tenantId: 'tenant', sessionId: 'session' }
    const snapshot = manager.bindSnapshot(ctx, project)
    const mutation = vi.fn()
    const state = acquireResourceLease(`${bindingsFile}.write.lock`, 'workspace binding state')
    const bind = new AbortController()
    const pending = manager.unbindSnapshotAsync(ctx, { signal: bind.signal })
    await Promise.resolve()
    const commit = new AbortController()
    const queued = manager.withBindingCommit(ctx, snapshot, mutation, { signal: commit.signal })
    commit.abort()
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    bind.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    state.assertOwned()
    state.release()
    expect(mutation).not.toHaveBeenCalled()
    expect(manager.getBindingSnapshot(ctx)).toEqual(snapshot)
    expect(fs.readdirSync(fixture).filter(name => name.endsWith('.lock'))).toEqual([])
  })

  it('wakes immediately on local release and emits only redacted slow diagnostics', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = path.join(fixture, 'private.lock')
    const owner = acquireResourceLease(file, project)
    const pending = acquireResourceLeaseAsync(file, project, undefined, 3000, { operation: 'git.status' })
    vi.advanceTimersByTime(300)
    owner.release()
    const next = await pending // No simulated time passes between release and admission.
    next.release()
    const last = await acquireResourceLeaseAsync(file, project, undefined, 0, { operation: project })
    vi.advanceTimersByTime(1001)
    last.release()
    expect(warn.mock.calls).toEqual([
      ['[workspace] slow lease', { acquired: true, operation: 'git.status', waitMs: 300, holdMs: 0 }],
      ['[workspace] slow lease', { acquired: true, operation: 'workspace', waitMs: 0, holdMs: 1001 }]
    ])
    expect(vi.getTimerCount()).toBe(0)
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
