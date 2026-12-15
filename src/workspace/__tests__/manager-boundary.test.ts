import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WorkspaceManager } from '../manager.js'
import { clearSecurityMode, setSecurityMode } from '../../security/policy-engine.js'

const made: string[] = []
afterEach(() => {
  clearSecurityMode('tenant', 'session')
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-workspace-boundary-'))
  made.push(root)
  const privateRoot = path.join(root, 'private')
  const allowed = path.join(root, 'projects')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(allowed, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  return { root, privateRoot, allowed, outside }
}

describe('WorkspaceManager boundary validation', () => {
  it.each(['../escape', 'a/b', 'a\\b', 'C:drive', 'CON', ''])('rejects unsafe session identifier %s', id => {
    const f = fixture()
    const manager = new WorkspaceManager(f.privateRoot)
    expect(() => manager.getPath({ tenantId: 'tenant', sessionId: id })).toThrow(/valid identifier/)
  })

  it('rejects a junction that resolves outside the selected project in safe mode', () => {
    const f = fixture()
    const oldAuth = process.env.AUTH_ENABLED
    process.env.AUTH_ENABLED = 'false'
    const project = path.join(f.allowed, 'project')
    fs.mkdirSync(project)
    const link = path.join(project, 'linked')
    try { fs.symlinkSync(f.outside, link, 'junction') } catch { if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth; return }
    fs.writeFileSync(path.join(f.outside, 'canary.txt'), 'outside')
    const manager = new WorkspaceManager(f.privateRoot)
    const ctx = { tenantId: 'tenant', sessionId: 'session', projectRoot: project, cwd: project, workspacePaths: [project] }
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
    try { expect(() => manager.resolveSafePath(ctx, 'linked/canary.txt')).toThrow(/outside/) }
    finally { if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth }
  })

  it('prevents a second authenticated tenant from binding an overlapping project', () => {
    const f = fixture()
    fs.mkdirSync(f.privateRoot, { recursive: true })
    const old = process.env.AUTH_ENABLED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AUTH_ENABLED = 'true'
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.allowed
    try {
      const manager = new WorkspaceManager(f.privateRoot)
      manager.bind({ tenantId: 'a', sessionId: 's' }, f.allowed)
      fs.mkdirSync(path.join(f.allowed, 'child'))
      expect(() => manager.bind({ tenantId: 'b', sessionId: 's' }, path.join(f.allowed, 'child'))).toThrow(/another tenant/)
    } finally {
      if (old === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = old
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('restores a bound project after a manager instance is recreated', () => {
    const f = fixture()
    const project = path.join(f.allowed, 'persistent-project')
    fs.mkdirSync(project)
    const oldAuth = process.env.AUTH_ENABLED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AUTH_ENABLED = 'false'
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.allowed
    try {
      const first = new WorkspaceManager(f.privateRoot)
      expect(first.bind({ tenantId: 'tenant', sessionId: 'session' }, project)).toBe(fs.realpathSync(project))
      const second = new WorkspaceManager(f.privateRoot)
      expect(second.getWorkingDirectory({ tenantId: 'tenant', sessionId: 'session' })).toBe(fs.realpathSync(project))
    } finally {
      if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('allows a desktop-owned embedded engine to bind a user-selected project outside its scratch root', () => {
    const f = fixture()
    const selected = path.join(f.outside, 'desktop-selected')
    fs.mkdirSync(selected, { recursive: true })
    const oldAuth = process.env.AUTH_ENABLED
    const oldDesktop = process.env.AETHER_DESKTOP_OWNED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AUTH_ENABLED = 'false'
    process.env.AETHER_DESKTOP_OWNED = '1'
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.allowed
    try {
      const manager = new WorkspaceManager(f.privateRoot)
      expect(manager.bind({ tenantId: 'tenant', sessionId: 'desktop-session' }, selected)).toBe(fs.realpathSync(selected))
    } finally {
      if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth
      if (oldDesktop === undefined) delete process.env.AETHER_DESKTOP_OWNED; else process.env.AETHER_DESKTOP_OWNED = oldDesktop
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('restores a desktop-owned external project after the binding process is recreated', () => {
    const f = fixture()
    const selected = path.join(f.outside, 'desktop-restored')
    fs.mkdirSync(selected, { recursive: true })
    const oldAuth = process.env.AUTH_ENABLED
    const oldDesktop = process.env.AETHER_DESKTOP_OWNED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AUTH_ENABLED = 'false'
    process.env.AETHER_DESKTOP_OWNED = '1'
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.allowed
    try {
      const first = new WorkspaceManager(f.privateRoot)
      expect(first.bind({ tenantId: 'tenant', sessionId: 'desktop-restored' }, selected)).toBe(fs.realpathSync(selected))
      const second = new WorkspaceManager(f.privateRoot)
      expect(second.getWorkingDirectory({ tenantId: 'tenant', sessionId: 'desktop-restored' })).toBe(fs.realpathSync(selected))
    } finally {
      if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth
      if (oldDesktop === undefined) delete process.env.AETHER_DESKTOP_OWNED; else process.env.AETHER_DESKTOP_OWNED = oldDesktop
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('keeps the allow-list requirement for a non-desktop no-auth engine', () => {
    const f = fixture()
    const selected = path.join(f.outside, 'untrusted-selected')
    fs.mkdirSync(selected, { recursive: true })
    const oldAuth = process.env.AUTH_ENABLED
    const oldDesktop = process.env.AETHER_DESKTOP_OWNED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AUTH_ENABLED = 'false'
    delete process.env.AETHER_DESKTOP_OWNED
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.allowed
    try {
      const manager = new WorkspaceManager(f.privateRoot)
      expect(() => manager.bind({ tenantId: 'tenant', sessionId: 'untrusted-session' }, selected)).toThrow(/outside the engine allowed workspace roots/)
    } finally {
      if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth
      if (oldDesktop === undefined) delete process.env.AETHER_DESKTOP_OWNED; else process.env.AETHER_DESKTOP_OWNED = oldDesktop
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('does not restore overlapping no-auth bindings after authentication is enabled', () => {
    const f = fixture()
    const project = path.join(f.allowed, 'shared')
    fs.mkdirSync(path.join(project, 'child'), { recursive: true })
    const oldAuth = process.env.AUTH_ENABLED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.allowed
    try {
      process.env.AUTH_ENABLED = 'false'
      new WorkspaceManager(f.privateRoot).bind({ tenantId: 'a', sessionId: 's' }, project)
      new WorkspaceManager(f.privateRoot).bind({ tenantId: 'b', sessionId: 's' }, path.join(project, 'child'))
      process.env.AUTH_ENABLED = 'true'
      expect(() => new WorkspaceManager(f.privateRoot).getWorkingDirectory({ tenantId: 'a', sessionId: 's' })).toThrow(/overlaps/)
      expect(() => new WorkspaceManager(f.privateRoot).getWorkingDirectory({ tenantId: 'b', sessionId: 's' })).toThrow(/overlaps/)
    } finally {
      if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('rejects binding the authenticated private root itself', () => {
    const f = fixture()
    fs.mkdirSync(f.privateRoot, { recursive: true })
    const oldAuth = process.env.AUTH_ENABLED
    const oldAllowed = process.env.AETHER_ALLOWED_WORKSPACE_ROOTS
    process.env.AUTH_ENABLED = 'true'
    process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = f.privateRoot
    try { expect(() => new WorkspaceManager(f.privateRoot).bind({ tenantId: 'tenant', sessionId: 'session' }, f.privateRoot)).toThrow(/private workspace root/) }
    finally {
      if (oldAuth === undefined) delete process.env.AUTH_ENABLED; else process.env.AUTH_ENABLED = oldAuth
      if (oldAllowed === undefined) delete process.env.AETHER_ALLOWED_WORKSPACE_ROOTS; else process.env.AETHER_ALLOWED_WORKSPACE_ROOTS = oldAllowed
    }
  })

  it('resolveBoundWorkspacePath enforces bound workspaces across modes, multi-workspace, scratch and symlinks', () => {
    const f = fixture()
    const primary = path.join(f.allowed, 'primary')
    const secondary = path.join(f.allowed, 'secondary')
    const outside = f.outside
    fs.mkdirSync(path.join(primary, 'real'), { recursive: true })
    fs.mkdirSync(secondary, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    const manager = new WorkspaceManager(f.privateRoot)
    const ctx = { tenantId: 'default', sessionId: 'bound-path-session', cwd: primary, projectRoot: primary, workspacePaths: [primary, secondary] }
    manager.bind(ctx, primary)
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'full-access')
    try {
      // Non-safe mode: resolveSafePath allows outside, but resolveBoundWorkspacePath rejects it
      expect(manager.resolveSafePath(ctx, path.join(outside, 'ext.txt'))).toBe(path.join(outside, 'ext.txt'))
      expect(() => manager.resolveBoundWorkspacePath(ctx, path.join(outside, 'ext.txt'))).toThrow(/outside any bound workspace/)
      // Multi-workspace: secondary bound root is allowed
      expect(manager.resolveBoundWorkspacePath(ctx, path.join(secondary, 'doc.png'))).toBe(path.join(secondary, 'doc.png'))
      // Scratch option: allowed by default, rejected when allowScratch is false
      const scratchFile = path.join(manager.getScratchDirectory(ctx), 'draft.txt')
      expect(manager.resolveBoundWorkspacePath(ctx, scratchFile)).toBe(scratchFile)
      expect(() => manager.resolveBoundWorkspacePath(ctx, scratchFile, { allowScratch: false })).toThrow(/outside any bound workspace/)
      // Internal symlink: allowed by default, rejected when forbidSymlinkComponents is true
      const linkDir = path.join(primary, 'linked')
      fs.symlinkSync(path.join(primary, 'real'), linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      expect(manager.resolveBoundWorkspacePath(ctx, path.join(linkDir, 'a.txt'))).toBe(path.join(linkDir, 'a.txt'))
      expect(() => manager.resolveBoundWorkspacePath(ctx, path.join(linkDir, 'a.txt'), { forbidSymlinkComponents: true })).toThrow(/symbolic link/)
    } finally {
      clearSecurityMode(ctx.tenantId, ctx.sessionId)
    }
  })
})
