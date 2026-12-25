import { isManagedChildTenant, isPersonalAccountTenant } from '../auth/account-scope.js'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { acquireResourceLease, acquireResourceLeaseAsync, hasLocalLease, type LeaseKind, type LeaseWaitOptions, recoverOrphanInProcessLease, sweepOrphanInProcessLeases, type ResourceLease } from './binding-lease.js'
import { recoverGitBindingLease } from './binding-git-recovery.js'
import type { AgentContext } from '../core/agent-context/index.js'
import { getSecurityMode } from '../security/policy-engine.js'
import { canonicalFilePathSync } from '../shared/file-version.js'
import { serviceForOwner, type ExecutionOwner } from '../core/collaboration/execution-owner.js'

/** Reject traversal hidden behind an HTTP client's percent-encoding pass. */
function hasEncodedPathTraversal(value: string): boolean {
  let current = value
  for (let depth = 0; depth < 8; depth += 1) {
    if (current.includes('\u0000')) return true
    // Keep ordinary names such as `100%done.txt` valid. Once a real escape is
    // present, malformed escapes are rejected instead of reaching a parser
    // with a different decoding policy.
    if (!/%[0-9a-f]{2}/i.test(current)) return false
    let decoded: string
    try { decoded = decodeURIComponent(current) } catch { return true }
    if (decoded === current) return false
    current = decoded
    if (current.includes('\u0000') || current.replace(/\\/g, '/').split('/').some(segment => segment === '..')) return true
  }
  return true
}

type CtxLike = Pick<AgentContext, 'tenantId' | 'sessionId' | 'workspacePaths' | 'cwd' | 'projectRoot' | 'scratchDir'>
  & Pick<Partial<AgentContext>, 'executionOwner' | 'runId' | 'rootRunId' | 'turnId' | 'parentSessionId'>
interface ChildWorkspaceScope {
  kind?: 'root' | 'child'
  parent: CtxLike
  snapshot: Readonly<WorkspaceBindingSnapshot>
  roots: readonly string[]
  scratch: string
}
type Bindings = Map<string, string> & { epochs: Map<string, string> }
type BindingLeaseOptions = LeaseWaitOptions & { leaseKind?: LeaseKind }
type BindOptions = LeaseWaitOptions & { forceRebind?: boolean }
export interface WorkspaceBindingSnapshot { root: string; epoch: string }
export interface BoundWorkspacePathOptions {
  /** Allow paths inside the session scratch directory (default: true). */
  allowScratch?: boolean
  /** Reject any symbolic link component along the path even when it points inside a bound root (default: false). */
  forbidSymlinkComponents?: boolean
}
export interface WorkspaceBindingGuard { snapshot: Readonly<WorkspaceBindingSnapshot>; assertCurrent(): void }
export interface WorkspaceBindingLease extends WorkspaceBindingGuard { resource:{file:string;generation:string;pid:number} }

export class WorkspaceManager {
  private readonly root: string
  private readonly allowedRoots: string[]
  private readonly childScopes = new WeakMap<ExecutionOwner, ChildWorkspaceScope>()

  constructor(root?: string) {
    this.root = path.resolve(root ?? process.env.WORKSPACE_ROOT ?? './workspace')
    this.allowedRoots = [...new Set([
      this.root,
      ...(process.env.AETHER_ALLOWED_WORKSPACE_ROOTS ?? '').split(path.delimiter).filter(Boolean).map(value => path.resolve(value))
    ])]
    // Archive verified orphan in-process locks left by an earlier abnormal exit
    // so the next engine boot is never blocked by stale session/state locks.
    sweepOrphanInProcessLeases(this.bindingsFile())
  }

  private acquireInProcessLease(file: string, resource: string, context?: { tenantId: string; sessionId: string }): ResourceLease {
    try {
      return acquireResourceLease(file, resource, context, { leaseKind: 'in-process' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'WORKSPACE_LEASE_BUSY' && recoverOrphanInProcessLease(file, context)) {
        return acquireResourceLease(file, resource, context, { leaseKind: 'in-process' })
      }
      throw error
    }
  }

  /**
   * Workspace selection is user state, not process state. Keep it beside the
   * configured engine database so a remote engine restart cannot silently
   * send an existing session back to its scratch directory. The optional
   * override is useful for managed deployments and isolated tests.
   */
  private bindingsFile(): string {
    const configured = process.env.AETHER_WORKSPACE_BINDINGS_FILE
    if (configured?.trim()) return path.resolve(configured)
    const dbFile = path.resolve(process.env.DATA_DIR ?? path.join(this.root, '..', 'agent.db'))
    // Keep test/custom roots self-contained. Production deployments may set
    // DATA_DIR to place this small state file beside the main database.
    return process.env.DATA_DIR ? path.join(path.dirname(dbFile), 'workspace-bindings.json') :
      path.join(this.root, '.aether-workspace-bindings.json')
  }

  private readBindings(): Bindings {
    const file = this.bindingsFile()
    const bindings: Bindings = Object.assign(new Map<string, string>(), { epochs: new Map<string, string>() })
    let parsed: unknown
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('binding state must not be a symbolic link')
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return bindings
      throw new Error(`Workspace binding state is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!parsed || typeof parsed !== 'object' || (parsed as any).version !== 1 || !Array.isArray((parsed as any).bindings)) {
      throw new Error('Workspace binding state is invalid')
    }
    for (const item of (parsed as any).bindings) {
      if (!item || typeof item !== 'object' || typeof item.tenantId !== 'string' ||
        typeof item.sessionId !== 'string' || typeof item.workspaceRoot !== 'string') {
        throw new Error('Workspace binding state contains an invalid entry')
      }
      this.validateId(item.tenantId, 'tenantId')
      this.validateId(item.sessionId, 'sessionId')
      if (!path.isAbsolute(item.workspaceRoot)) throw new Error('Workspace binding state contains a relative path')
      const key = `${item.tenantId}\u0000${item.sessionId}`
      if (bindings.has(key)) throw new Error('Workspace binding state contains duplicate session bindings')
      // Retain unavailable/disallowed selections. Reading that session must
      // report the problem, never quietly change its development directory.
      bindings.set(key, path.resolve(item.workspaceRoot))
      if (item.epoch !== undefined && (typeof item.epoch !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.epoch))) {
        throw new Error('Workspace binding state contains an invalid epoch')
      }
      bindings.epochs.set(key, item.epoch ?? `legacy:${createHash('sha256').update(key + '\0' + path.resolve(item.workspaceRoot)).digest('hex')}`)
    }
    return bindings
  }

  private persistBindings(state: Bindings): void {
    const file = this.bindingsFile()
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Workspace binding state must not be a symbolic link')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const bindings = [...state.entries()].map(([key, workspaceRoot]) => {
      const separator = key.indexOf('\u0000')
      const epoch = state.epochs.get(key)
      return { tenantId: key.slice(0, separator), sessionId: key.slice(separator + 1), workspaceRoot,
        ...(epoch && !epoch.startsWith('legacy:') ? { epoch } : {}) }
    })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      const descriptor = fs.openSync(temporary, 'wx', 0o600)
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ version: 1, bindings }, null, 2) + '\n', 'utf8')
        fs.fsyncSync(descriptor)
      } finally { fs.closeSync(descriptor) }
      fs.renameSync(temporary, file)
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* preserve original error */ }
      throw error
    }
  }

  private validateBoundDirectory(ctx: CtxLike, bound: string, bindings: Map<string, string>): string {
    if (!fs.existsSync(bound) || !fs.statSync(bound).isDirectory()) throw new Error('Bound workspace is no longer available')
    const canonical = fs.realpathSync(bound)
    const actual = canonicalFilePathSync(bound)
    // A desktop-owned, no-auth engine may bind an operator-selected local
    // project outside its private scratch root.  `bindSnapshot` already uses
    // the same exception when accepting the selection; applying it here keeps
    // persisted bindings valid after restart instead of rejecting the exact
    // project that was just selected.
    const allowDesktopSelection = process.env.AETHER_DESKTOP_OWNED === '1' && !this.isAuthenticated(ctx.tenantId)
    if (!allowDesktopSelection && !this.allowedRoots.some(base => this.isContained(canonicalFilePathSync(base), actual))) {
      throw new Error('Bound workspace is outside the engine allowed workspace roots')
    }
    if (this.shouldEnforceTenantDirectory(ctx.tenantId, actual)) {
      this.assertTenantDirectory(ctx.tenantId,actual,bindings)
    }
    return canonical
  }

  private isAuthenticated(tenantId: string): boolean { return process.env.AUTH_ENABLED !== 'false' || isManagedChildTenant(tenantId) }

  /**
   * Desktop-owned no-auth engines use the OS directory picker as the operator
   * grant. Account tenants still need the private-root partition, however, so
   * a primary account cannot select a child account's private workspace.
   */
  private shouldEnforceTenantDirectory(tenantId: string, actual: string): boolean {
    if (this.isAuthenticated(tenantId)) return true
    if (process.env.AETHER_DESKTOP_OWNED !== '1') return isPersonalAccountTenant(tenantId)
    const privateRoot = this.canonicalPrivateRoot()
    return this.isContained(privateRoot, actual) || this.isContained(actual, privateRoot)
  }

  /** A containing directory also conveys access to every nested private space. Paths here are canonical. */
  private assertTenantDirectory(tenantId: string, actual: string, bindings: Map<string,string>): void {
    const privateRoot = this.canonicalPrivateRoot()
    if (this.isContained(actual,privateRoot)) throw new Error('The private workspace root or its parent cannot be selected')
    if (this.isContained(privateRoot,actual) && path.relative(privateRoot,actual).split(path.sep)[0] !== tenantId) {
      throw new Error('workspaceRoot belongs to another tenant')
    }
    for (const [key,owned] of bindings) {
      if (key.split('\u0000')[0] === tenantId || !fs.existsSync(owned) || !fs.statSync(owned).isDirectory()) continue
      const other=canonicalFilePathSync(owned)
      if (this.isContained(other,actual) || this.isContained(actual,other)) throw new Error('workspaceRoot overlaps a directory already bound to another tenant')
    }
  }

  private canonicalPrivateRoot(): string {
    // Keep a not-yet-created private root's final path component. canonicalFilePathSync
    // intentionally folds missing paths to their existing parent, which would make
    // a sibling project look like the private root until the first session initializes.
    return fs.existsSync(this.root) ? canonicalFilePathSync(this.root) : path.resolve(this.root)
  }

  /** IDs are path components, never user supplied paths. Keep this strict on
   * every API entry so the private tenant/session root cannot be redirected. */
  private validateId(value: string | undefined, label: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.trim() !== value ||
      value === '.' || value === '..' || value.includes('\0') || /[\\/]/.test(value) ||
      /[:*?"<>|]/.test(value) || /[\u0000-\u001f]/.test(value) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(value)) {
      throw new Error(`${label} is not a valid identifier`)
    }
    return value
  }

  private assertContext(ctx: Pick<CtxLike, 'tenantId' | 'sessionId'>): void {
    this.validateId(ctx.tenantId, 'tenantId')
    this.validateId(ctx.sessionId, 'sessionId')
  }

  // getPath remains the private session directory: API deletion/upload callers rely on it.
  getPath(ctx: CtxLike): string {
    this.assertContext(ctx)
    return path.join(this.root, ctx.tenantId, ctx.sessionId)
  }

  getScratchDirectory(ctx: CtxLike): string {
    this.assertContext(ctx)
    const child = this.childScope(ctx)
    if (child) return child.scratch
    return isManagedChildTenant(ctx.tenantId) ? this.getPath(ctx) : path.resolve(ctx.scratchDir ?? this.getPath(ctx))
  }

  /** Called by trusted child construction, never by an HTTP/model supplied context. */
  inheritPluginRootWorkspace(root: AgentContext, bound: CtxLike, snapshot: Readonly<WorkspaceBindingSnapshot>): void {
    if (!root.executionOwner) throw new Error('Plugin workspace delegation requires a live root owner')
    const service = serviceForOwner(root.executionOwner)
    service.assertDispatch(root.executionOwner)
    const binding = service.record(root.executionOwner).binding
    if (binding.kind !== 'root' || binding.tenantId !== root.tenantId || binding.sessionId !== root.sessionId
      || binding.rootRunId !== root.rootRunId || binding.turnId !== root.turnId || bound.tenantId !== root.tenantId)
      throw new Error('Plugin workspace owner mismatch')
    const parent: CtxLike = { tenantId: bound.tenantId, sessionId: bound.sessionId, cwd: bound.cwd,
      projectRoot: bound.projectRoot, workspacePaths: bound.workspacePaths, scratchDir: bound.scratchDir }
    this.bindingReadGuard(parent, snapshot).assertCurrent()
    this.childScopes.set(root.executionOwner, { kind: 'root', parent, snapshot,
      roots: [canonicalFilePathSync(snapshot.root)], scratch: path.resolve(root.scratchDir ?? this.getPath(root)) })
  }

  /** Called by trusted child construction, never by an HTTP/model supplied context. */
  inheritChildWorkspace(child: AgentContext, parent: AgentContext, frozenRoots: readonly string[]): void {
    if (!child.executionOwner || !parent.executionOwner) throw new Error('Workspace inheritance requires live parent and child owners')
    const service = serviceForOwner(child.executionOwner)
    if (service !== serviceForOwner(parent.executionOwner)) throw new Error('Workspace inheritance owner mismatch')
    service.assertDispatch(child.executionOwner)
    const b = service.collaboration.executionBinding(service.producerForExecution(child.executionOwner))
    const p = service.record(parent.executionOwner).binding
    if (b.kind !== 'child' || p.kind !== 'root' || b.tenantId !== child.tenantId || b.sessionId !== child.sessionId
      || b.invocationRunId !== child.runId || b.rootRunId !== p.rootRunId || b.rootAttemptId !== p.rootAttemptId
      || b.rootSessionId !== parent.sessionId || p.sessionId !== parent.sessionId || p.tenantId !== parent.tenantId
      || child.parentSessionId !== parent.sessionId) throw new Error('Workspace inheritance owner mismatch')
    const delegated = this.childScope(parent)
    const parentContext: CtxLike = delegated?.parent ?? { tenantId: parent.tenantId, sessionId: parent.sessionId,
      workspacePaths: parent.workspacePaths ? [...parent.workspacePaths] : undefined,
      projectRoot: parent.projectRoot, cwd: parent.cwd, scratchDir: parent.scratchDir }
    const snapshot = this.getBindingSnapshot(parentContext)
    const parentRoots = this.getPaths(parentContext).map(root => canonicalFilePathSync(root))
    const roots = [...new Set(frozenRoots.map(root => canonicalFilePathSync(root)))].filter(root =>
      parentRoots.some(allowed => this.isContained(allowed, root)))
    if (!roots.some(root => this.isContained(root, canonicalFilePathSync(snapshot.root)))) throw new Error('Child workspace is outside the current parent binding')
    const scratch = path.resolve(child.scratchDir ?? this.getPath(child))
    this.childScopes.set(child.executionOwner, { kind: 'child', parent: parentContext, snapshot, roots, scratch })
  }

  private childScope(ctx: CtxLike): ChildWorkspaceScope | undefined {
    const scope = ctx.executionOwner ? this.childScopes.get(ctx.executionOwner) : undefined
    if (!scope || !ctx.executionOwner) return undefined
    const service = serviceForOwner(ctx.executionOwner)
    service.assertDispatch(ctx.executionOwner)
    const binding = service.collaboration.executionBinding(service.producerForExecution(ctx.executionOwner))
    if (binding.kind !== (scope.kind ?? 'child') || binding.tenantId !== ctx.tenantId || binding.sessionId !== ctx.sessionId
      || scope.kind !== 'root' && (binding.invocationRunId !== ctx.runId || binding.rootSessionId !== ctx.parentSessionId)
      || binding.rootRunId !== ctx.rootRunId || binding.turnId !== ctx.turnId) throw new Error('Child workspace owner mismatch')
    const current = this.getBindingSnapshot(scope.parent)
    if (current.root !== scope.snapshot.root || current.epoch !== scope.snapshot.epoch) throw new Error('Parent workspace binding changed during child execution')
    return scope
  }

  getWorkingDirectory(ctx: CtxLike): string {
    return this.getBindingSnapshot(ctx).root
  }

  getBindingSnapshot(ctx: CtxLike): Readonly<WorkspaceBindingSnapshot> {
    this.assertContext(ctx)
    const child = this.childScope(ctx)
    if (child) return child.snapshot
    const bindings = this.readBindings()
    const bound = bindings.get(this.bindingKey(ctx))
    if (bound) return Object.freeze({ root: this.validateBoundDirectory(ctx, bound, bindings), epoch: bindings.epochs.get(this.bindingKey(ctx))! })
    // Authenticated requests must bind through the operator-checked endpoint;
    // request context paths are not an authorization mechanism.
    if (this.isAuthenticated(ctx.tenantId)) {
      const root = this.getScratchDirectory(ctx)
      return Object.freeze({ root, epoch: `scratch:${createHash('sha256').update(this.bindingKey(ctx) + '\0' + root).digest('hex')}` })
    }
    const root = path.resolve(ctx.cwd ?? ctx.projectRoot ?? ctx.workspacePaths?.[0] ?? this.getScratchDirectory(ctx))
    if ((ctx.cwd || ctx.projectRoot || ctx.workspacePaths?.length) && this.shouldEnforceTenantDirectory(ctx.tenantId, canonicalFilePathSync(root))) {
      this.assertTenantDirectory(ctx.tenantId,canonicalFilePathSync(root),bindings)
    }
    return Object.freeze({ root, epoch: `unbound:${createHash('sha256').update(this.bindingKey(ctx) + '\0' + root).digest('hex')}` })
  }

  private sessionLeaseFile(ctx: Pick<CtxLike, 'tenantId' | 'sessionId'>): string {
    const child = this.childScope(ctx as CtxLike)
    return `${this.bindingsFile()}.session-${createHash('sha256').update(this.bindingKey(child?.parent ?? ctx)).digest('hex')}.lock`
  }

  /** Read-only listing and preview capture the same binding before and after
   * their async I/O. They must not wait for a long Git scan of the same session;
   * a concurrent rebind still invalidates the response instead of mixing roots. */
  bindingReadGuard(ctx: CtxLike, expected?: WorkspaceBindingSnapshot): WorkspaceBindingGuard {
    return this.bindingGuard(ctx, expected, 'during read')
  }

  private bindingGuard(ctx: CtxLike, expected: WorkspaceBindingSnapshot | undefined, phase: 'during read' | 'before dispatch'): WorkspaceBindingGuard {
    const snapshot = this.getBindingSnapshot(ctx)
    if (expected && (expected.root !== snapshot.root || expected.epoch !== snapshot.epoch)) throw new Error('Workspace binding changed; refresh the task target before retrying')
    return {
      snapshot,
      assertCurrent: () => {
        const next = this.getBindingSnapshot(ctx)
        if (snapshot.root !== next.root || snapshot.epoch !== next.epoch) throw new Error(`Workspace binding changed ${phase}; operation rejected`)
      }
    }
  }

  hasInheritedReadScope(ctx: CtxLike): boolean {
    return this.childScope(ctx)?.kind === 'child'
  }

  /** Read-only tools inherit the live parent's path policy. Writable and
   * command tools must keep using resolveSafePath: this never grants writes. */
  resolveReadPath(ctx: CtxLike, userPath: string): string {
    const child = this.childScope(ctx)
    if (!child || child.kind === 'root') return this.resolveSafePath(ctx, userPath)
    return this.resolveSafePathForSnapshot(child.parent, child.snapshot, userPath)
  }

  resolveReadPathForSnapshot(ctx: CtxLike, snapshot: Readonly<WorkspaceBindingSnapshot>, userPath: string): string {
    const child = this.childScope(ctx)
    if (!child || child.kind === 'root') return this.resolveSafePathForSnapshot(ctx, snapshot, userPath)
    if (snapshot.root !== child.snapshot.root || snapshot.epoch !== child.snapshot.epoch) throw new Error('Child workspace snapshot mismatch')
    return this.resolveSafePathForSnapshot(child.parent, child.snapshot, userPath)
  }

  private isSessionAttachmentPath(userPath: string): boolean {
    if (!userPath || path.isAbsolute(userPath)) return false
    const normalized = userPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
    if (normalized.split('/').some(segment => segment === '..')) return false
    return normalized === '.ae/attachments' || normalized.startsWith('.ae/attachments/')
  }

  /** Use an already captured binding for a read-only path lookup. This avoids
   * repeatedly synchronously parsing workspace-bindings.json for one request. */
  resolveSafePathForSnapshot(ctx: CtxLike, snapshot: Readonly<WorkspaceBindingSnapshot>, userPath: string): string {
    return this.resolvePathForSnapshot(ctx, snapshot, userPath, { enforceBoundWorkspaces: false })
  }

  /** Resolve a path that must stay inside a bound workspace root regardless of
   * securityMode (including standard / full-access). */
  resolveBoundWorkspacePathForSnapshot(
    ctx: CtxLike,
    snapshot: Readonly<WorkspaceBindingSnapshot>,
    userPath: string,
    options: BoundWorkspacePathOptions = {},
  ): string {
    return this.resolvePathForSnapshot(ctx, snapshot, userPath, {
      enforceBoundWorkspaces: true,
      allowScratch: options.allowScratch,
      forbidSymlinkComponents: options.forbidSymlinkComponents,
    })
  }

  private resolvePathForSnapshot(
    ctx: CtxLike,
    snapshot: Readonly<WorkspaceBindingSnapshot>,
    userPath: string,
    options: { enforceBoundWorkspaces: boolean; allowScratch?: boolean; forbidSymlinkComponents?: boolean },
  ): string {
    this.assertContext(ctx)
    if (typeof userPath !== 'string' || userPath.includes('\0') || hasEncodedPathTraversal(userPath)) throw new Error('Path is invalid')
    const scratch = this.getScratchDirectory(ctx)
    if (this.hasSymlinkComponent(this.root, scratch)) throw new Error('Workspace session root contains a symbolic link')
    let resolved = path.resolve(snapshot.root, userPath)
    if (snapshot.root !== scratch && this.isSessionAttachmentPath(userPath)) {
      const scratchResolved = path.resolve(scratch, userPath)
      // Store session draft/chat attachments in the global per-session scratch workspace
      // so user project directories stay clean; fall back to legacy project attachments on read.
      resolved = fs.existsSync(scratchResolved) || !fs.existsSync(resolved) ? scratchResolved : resolved
    }
    const child = this.childScope(ctx)
    if (child && (snapshot.root !== child.snapshot.root || snapshot.epoch !== child.snapshot.epoch)) throw new Error('Child workspace snapshot mismatch')
    const securityCtx = child ? child.parent : ctx
    if (!options.enforceBoundWorkspaces && getSecurityMode(securityCtx.tenantId, securityCtx.sessionId) !== 'safe') {
      if (isPersonalAccountTenant(securityCtx.tenantId)) {
        const target=canonicalFilePathSync(resolved)
        // Ordinary in-workspace reads need no second pass over all bindings.
        if (!this.isContained(canonicalFilePathSync(snapshot.root),target) && !this.isContained(canonicalFilePathSync(scratch),target)) {
          this.assertTenantDirectory(securityCtx.tenantId,target,this.readBindings())
        }
      }
      return resolved
    }
    const actual = canonicalFilePathSync(resolved)
    const allowScratch = options.allowScratch !== false
    const allowed = child
      ? (allowScratch ? [...child.roots, scratch] : [...child.roots])
      : (allowScratch ? [snapshot.root, scratch] : [snapshot.root])
    if (!child && !this.isAuthenticated(ctx.tenantId)) {
      if (ctx.projectRoot) allowed.push(path.resolve(ctx.projectRoot))
      allowed.push(...(ctx.workspacePaths ?? []).map(value => path.resolve(value)))
    }
    const matchedBase = [...new Set(allowed)].find(base => {
      const actualBase = canonicalFilePathSync(base)
      return this.hasAllowedPathSpelling(base, resolved, actualBase, actual) && this.isContained(actualBase, actual)
    })
    if (!matchedBase) throw new Error(`Path "${userPath}" is outside any bound workspace`)
    if (options.forbidSymlinkComponents) {
      const actualBase = canonicalFilePathSync(matchedBase)
      const checkBase = this.isContained(matchedBase, resolved) ? matchedBase : actualBase
      if (this.hasSymlinkComponent(checkBase, resolved)) throw new Error(`Path "${userPath}" contains a symbolic link`)
    }
    return resolved
  }

  /** Hold the selection through asynchronous side effects. CAS also guards
   * every actual dispatch against direct external state edits while awaiting. */
  async withBindingLease<T>(ctx: CtxLike, expected: WorkspaceBindingSnapshot | undefined, action: (lease: WorkspaceBindingLease) => Promise<T>, wait: number | BindingLeaseOptions = 0): Promise<T> {
    this.assertContext(ctx)
    const options = typeof wait === 'number' ? { waitMs: wait } : wait
    options.signal?.throwIfAborted()
    const file = this.sessionLeaseFile(ctx)
    const context = { tenantId: ctx.tenantId!, sessionId: ctx.sessionId! }
    if (!hasLocalLease(file) && (fs.existsSync(file) || fs.existsSync(file + '.recovery.lock'))) {
      const current = this.getBindingSnapshot(ctx)
      await recoverGitBindingLease(file, current.root, context, commonDir => this.canAccessExternalGitCommonDir(ctx, commonDir, current.root))
    }
    // Only pure file operations opt in: Git descendants need their own recovery proof.
    const held = await acquireResourceLeaseAsync(file, 'workspace session', context, options.waitMs, options)
    try {
      options.signal?.throwIfAborted()
      const guard = this.bindingGuard(ctx, expected, 'before dispatch')
      held.assertOwned()
      return await action({
        snapshot: guard.snapshot,
        assertCurrent() { held.assertOwned(); guard.assertCurrent() },
        resource: { file, generation: held.owner.generation, pid: held.owner.pid }
      })
    } finally { held.release() }
  }

  /** Stage expensive work under a read guard first. Commit only against that
   * exact snapshot, without spawning descendants or retrying the mutation. */
  withBindingCommit<T>(ctx: CtxLike, expected: WorkspaceBindingSnapshot, action: (lease: WorkspaceBindingLease) => T | Promise<T>, options: LeaseWaitOptions = {}): Promise<T> {
    return this.withBindingLease(ctx, expected, async lease => action(lease), {
      waitMs: 3000, operation: 'commit', ...options, leaseKind: 'in-process'
    })
  }

  /** Git recovery may release only the exact interrupted selection lease that
   * its native-audited repository owner recorded before any child dispatch.
   *
   * A repository lock can outlive an engine process or be recovered by a
   * different session that happens to share the same physical repository.
   * In those cases the binding receipt is useful evidence, but it is not a
   * release certificate for this session.  Keep the external/stale binding
   * lease in place and let its owner (or a later explicit recovery) handle it.
   */
  recoverInterruptedGitBinding(ctx: CtxLike, expected: WorkspaceBindingSnapshot, resource:{file:string;generation:string;pid:number;root:string;epoch:string}, originalPid:number): boolean {
    this.assertContext(ctx)
    const file=this.sessionLeaseFile(ctx),snapshot=this.getBindingSnapshot(ctx)
    if(fs.existsSync(file+'.recovery.lock')) return false
    const samePath=(left:string,right:string):boolean=>{
      if(!path.isAbsolute(left) || !path.isAbsolute(right)) return false
      const a=path.resolve(left),b=path.resolve(right)
      return process.platform==='win32' ? a.toLowerCase()===b.toLowerCase() : a===b
    }
    // A mismatch identifies a stale lease from another session, an older
    // binding selection, or a newer engine owner.  It is safe to retain it,
    // but unsafe to remove it just because the repository lease was verified.
    if(!samePath(resource.file,file) || resource.pid!==originalPid || resource.root!==expected.root || resource.epoch!==expected.epoch || snapshot.root!==expected.root || snapshot.epoch!==expected.epoch) return false
    let held: {pid?:number;generation?:string}
    try {
      const stat=fs.lstatSync(file)
      if(stat.isSymbolicLink() || stat.size>16*1024) return false
      held=JSON.parse(fs.readFileSync(file,'utf8')) as typeof held
    } catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT') return false
      // The file is not ours to repair when its metadata cannot be trusted.
      // Keep it for explicit operator investigation instead of blocking the
      // verified repository recovery with a second error.
      return false
    }
    if(held.pid!==resource.pid || held.generation!==resource.generation) return false
    try {
      if(fs.existsSync(file+'.recovery.lock')) return false
      fs.renameSync(file,`${file}.recovered-${resource.generation}.json`)
      return true
    } catch(error) {
      if((error as NodeJS.ErrnoException).code==='ENOENT') return false
      throw error
    }
  }

  /** Automation follows an explicit project selection; scratch is not a selected project. */
  getBoundDirectory(ctx: Pick<CtxLike, 'tenantId' | 'sessionId'>): string | null {
    this.assertContext(ctx)
    const bindings = this.readBindings()
    const bound = bindings.get(this.bindingKey(ctx))
    return bound ? this.validateBoundDirectory(ctx, bound, bindings) : null
  }

  /** Raw previous selection for explicit rebind cleanup; unlike read guards this tolerates a missing old root. */
  getStoredBindingSnapshot(ctx: Pick<CtxLike, 'tenantId' | 'sessionId'>): Readonly<WorkspaceBindingSnapshot> {
    this.assertContext(ctx)
    const bindings = this.readBindings()
    const bound = bindings.get(this.bindingKey(ctx))
    return bound ? Object.freeze({ root: bound, epoch: bindings.epochs.get(this.bindingKey(ctx))! }) : this.getBindingSnapshot(ctx)
  }

  /** Read persisted selections without exposing the private scratch layout as the selected root. */
  listBoundDirectories(tenantId: string): Array<{ sessionId: string; workspaceRoot: string; bindingEpoch: string }> {
    this.validateId(tenantId, 'tenantId')
    const bindings = this.readBindings()
    const prefix = `${tenantId}\u0000`
    const result: Array<{ sessionId: string; workspaceRoot: string; bindingEpoch: string }> = []
    for (const [key, root] of bindings) {
      if (!key.startsWith(prefix)) continue
      const sessionId = key.slice(prefix.length)
      const workspaceRoot = this.validateBoundDirectory({ tenantId, sessionId }, root, bindings)
      result.push({ sessionId, workspaceRoot, bindingEpoch: bindings.epochs.get(key)! })
    }
    return result
  }

  /** Move a persisted selection to a renamed session without renaming the user's project directory. */
  renameBoundDirectory(
    oldContext: Pick<CtxLike, 'tenantId' | 'sessionId'>,
    nextContext: Pick<CtxLike, 'tenantId' | 'sessionId'>,
  ): Readonly<WorkspaceBindingSnapshot> | null {
    this.assertContext(oldContext)
    this.assertContext(nextContext)
    const oldKey = this.bindingKey(oldContext)
    const nextKey = this.bindingKey(nextContext)
    if (oldKey === nextKey) return this.getBindingSnapshot(oldContext)
    const session = this.acquireInProcessLease(this.sessionLeaseFile(oldContext), 'workspace session', { tenantId: oldContext.tenantId!, sessionId: oldContext.sessionId! })
    try {
      const state = this.acquireInProcessLease(`${this.bindingsFile()}.write.lock`, 'workspace binding state')
      try {
        const bindings = this.readBindings()
        const bound = bindings.get(oldKey)
        if (!bound) return null
        if (bindings.has(nextKey)) throw new Error('Target session already has a workspace binding')
        const validated = this.validateBoundDirectory(oldContext, bound, bindings)
        const epoch = randomUUID()
        bindings.delete(oldKey)
        bindings.epochs.delete(oldKey)
        bindings.set(nextKey, validated)
        bindings.epochs.set(nextKey, epoch)
        this.persistBindings(bindings)
        return Object.freeze({ root: validated, epoch })
      } finally { state.release() }
    } finally { session.release() }
  }
  /** Private per-tenant scratch container used only for legacy session history APIs. */
  getTenantDirectory(tenantId: string): string {
    this.validateId(tenantId, 'tenantId')
    return path.join(this.root, tenantId)
  }

  /** Forget a session selection without deleting the selected user project. */
  clearBinding(ctx: Pick<CtxLike, 'tenantId' | 'sessionId'>): void {
    this.assertContext(ctx)
    const session = this.acquireInProcessLease(this.sessionLeaseFile(ctx), 'workspace session', { tenantId: ctx.tenantId!, sessionId: ctx.sessionId! })
    try {
      const state = this.acquireInProcessLease(`${this.bindingsFile()}.write.lock`, 'workspace binding state')
      try {
        const bindings = this.readBindings()
        const key = this.bindingKey(ctx)
        if (!bindings.has(key)) return
        bindings.delete(key)
        bindings.epochs.delete(key)
        this.persistBindings(bindings)
      } finally { state.release() }
    } finally { session.release() }
  }
  getPaths(ctx: CtxLike): string[] {
    this.assertContext(ctx)
    const child = this.childScope(ctx)
    // Frozen permission roots may come from legacy continuations in arbitrary
    // order. The relative-path base is always the inherited binding, never the
    // first output/scratch directory mentioned in that permission list.
    if (child) return [...new Set([child.snapshot.root, ...child.roots, child.scratch])]
    const paths = [this.getWorkingDirectory(ctx), this.getScratchDirectory(ctx)]
    if (!this.isAuthenticated(ctx.tenantId)) {
      paths.push(...(ctx.projectRoot ? [path.resolve(ctx.projectRoot)] : []))
      paths.push(...(ctx.workspacePaths ?? []).map(p => path.resolve(p)))
    }
    return [...new Set(paths)]
  }

  /**
   * Bind a session to an explicitly selected project.
   *
   * The embedded desktop engine is a single-user, instance-token protected
   * process.  In that mode the directory picker is the operator grant, so a
   * project selected in the desktop app must not be rejected merely because
   * it lives outside the engine's private scratch directory.  Remote and
   * authenticated engines continue to require their declared allow-list.
   */
  bind(ctx: CtxLike, workspaceRoot: string): string {
    return this.bindSnapshot(ctx, workspaceRoot).root
  }

  bindSnapshot(ctx: CtxLike, workspaceRoot: string): Readonly<WorkspaceBindingSnapshot> {
    this.assertContext(ctx)
    const session = this.acquireInProcessLease(this.sessionLeaseFile(ctx), 'workspace session', { tenantId: ctx.tenantId!, sessionId: ctx.sessionId! })
    try {
      const state = this.acquireInProcessLease(`${this.bindingsFile()}.write.lock`, 'workspace binding state')
      try {
        return this.commitSelection(ctx, workspaceRoot, true)
      } finally { state.release() }
    } finally { session.release() }
  }

  private selection(ctx: CtxLike, workspaceRoot: string, bindings: Bindings): string {
    const desktop = process.env.AETHER_DESKTOP_OWNED === '1' && !this.isAuthenticated(ctx.tenantId)
    return this.validateSelectedDirectory(ctx.tenantId, workspaceRoot, bindings, !desktop)
  }

  private commitSelection(ctx: CtxLike, workspaceRoot: string, force: boolean): Readonly<WorkspaceBindingSnapshot> {
    const bindings = this.readBindings()
    const root = this.selection(ctx, workspaceRoot, bindings)
    const key = this.bindingKey(ctx)
    if (!force && bindings.get(key) === root) return Object.freeze({ root, epoch: bindings.epochs.get(key)! })
    const epoch = randomUUID()
    bindings.set(key, root)
    bindings.epochs.set(key, epoch)
    this.persistBindings(bindings)
    return Object.freeze({ root, epoch })
  }

  /** Re-selecting a validated persisted directory is a read, even during Git.
   * Recheck under both locks when racing another first bind. */
  async bindSnapshotAsync(ctx: CtxLike, workspaceRoot: string, wait: number | BindOptions = 30_000): Promise<Readonly<WorkspaceBindingSnapshot>> {
    this.assertContext(ctx)
    const options = typeof wait === 'number' ? { waitMs: wait } : wait
    options.signal?.throwIfAborted()
    const file = this.sessionLeaseFile(ctx)
    const bindings = this.readBindings()
    const selected = this.selection(ctx, workspaceRoot, bindings)
    const key = this.bindingKey(ctx)
    if (!options.forceRebind && bindings.get(key) === selected) return Object.freeze({ root: selected, epoch: bindings.epochs.get(key)! })
    if (!hasLocalLease(file) && (fs.existsSync(file) || fs.existsSync(file + '.recovery.lock'))) {
      await recoverGitBindingLease(file, selected, { tenantId: ctx.tenantId!, sessionId: ctx.sessionId! },
        commonDir => this.canAccessExternalGitCommonDir(ctx, commonDir, selected))
    }
    return this.commitBindingState(ctx, { operation: 'bind', ...options }, () => this.commitSelection(ctx, workspaceRoot, !!options.forceRebind))
  }

  async unbindSnapshotAsync(ctx: CtxLike, wait: number | LeaseWaitOptions = 30_000): Promise<Readonly<WorkspaceBindingSnapshot>> {
    this.assertContext(ctx)
    const options = typeof wait === 'number' ? { waitMs: wait } : wait
    return this.commitBindingState(ctx, { operation: 'unbind', ...options }, () => {
      const bindings = this.readBindings()
      const key = this.bindingKey(ctx)
      if (bindings.delete(key)) {
        bindings.epochs.delete(key)
        this.persistBindings(bindings)
      }
      return this.getBindingSnapshot(ctx)
    })
  }

  /** Selection changes must tolerate a missing previous project. They use
   * session -> state ordering, not a read guard against the previous root. */
  private async commitBindingState<T>(ctx: CtxLike, options: LeaseWaitOptions, commit: () => T): Promise<T> {
    const waitMs = options.waitMs ?? 30_000
    const lease = { ...options, leaseKind: 'in-process' as const }
    const session = await acquireResourceLeaseAsync(this.sessionLeaseFile(ctx), 'workspace session',
      { tenantId: ctx.tenantId!, sessionId: ctx.sessionId! }, waitMs, lease)
    try {
      const state = await acquireResourceLeaseAsync(`${this.bindingsFile()}.write.lock`, 'workspace binding state', undefined, waitMs, lease)
      try {
        options.signal?.throwIfAborted()
        session.assertOwned()
        state.assertOwned()
        return commit()
      } finally { state.release() }
    } finally { session.release() }
  }

  /** Authorize an external linked worktree's shared common Git directory under
   * the same directory and tenant boundaries as workspace selection, while
   * keeping private scratch workspaces strictly self-contained. */
  canAccessExternalGitCommonDir(ctx: CtxLike, commonDir: string, workspaceRoot?: string): boolean {
    try {
      this.assertContext(ctx)
      const child = this.childScope(ctx)
      if (child && child.kind !== 'root') return false
      if (typeof commonDir !== 'string' || !commonDir.trim() || !path.isAbsolute(commonDir)
        || commonDir.length > 4096 || /[\u0000-\u001f\u007f]/.test(commonDir)) return false
      const resolvedCommon = path.resolve(commonDir)
      const commonLstat = fs.lstatSync(resolvedCommon)
      if (commonLstat.isSymbolicLink() || !commonLstat.isDirectory()) return false
      const actualCommon = canonicalFilePathSync(resolvedCommon)
      const privateRoot = this.canonicalPrivateRoot()
      const currentRoot = workspaceRoot ?? this.getBindingSnapshot(ctx).root
      const actualWorkspace = canonicalFilePathSync(path.resolve(currentRoot))
      // Private scratch workspaces may never reach outside their session folder
      // via linked worktree metadata, and no external commonDir (or its parent
      // repository root) may enter or enclose the private workspace root.
      if (this.isContained(privateRoot, actualWorkspace)) return false
      if (this.isContained(privateRoot, actualCommon) || this.isContained(actualCommon, privateRoot)) return false
      const repoRoot = path.basename(actualCommon).toLowerCase() === '.git' ? path.dirname(actualCommon) : undefined
      if (repoRoot && repoRoot !== actualCommon
        && (this.isContained(privateRoot, repoRoot) || this.isContained(repoRoot, privateRoot))) {
        return false
      }
      const allowDesktopSelection = process.env.AETHER_DESKTOP_OWNED === '1' && !this.isAuthenticated(ctx.tenantId)
      if (!allowDesktopSelection && !this.allowedRoots.some(base => this.isContained(canonicalFilePathSync(base), actualCommon))) {
        return false
      }
      if (this.shouldEnforceTenantDirectory(ctx.tenantId, actualCommon)
        || (repoRoot && repoRoot !== actualCommon && this.shouldEnforceTenantDirectory(ctx.tenantId, repoRoot))) {
        const bindings = this.readBindings()
        this.assertTenantDirectory(ctx.tenantId, actualCommon, bindings)
        if (repoRoot && repoRoot !== actualCommon) this.assertTenantDirectory(ctx.tenantId, repoRoot, bindings)
      }
      return true
    } catch {
      return false
    }
  }

  /** Validate an automation workspace directory against server path, private-root,
   * and (for AI tools) existing user-authorized binding boundaries. */
  validateAutomationWorkspacePath(
    tenantId: string,
    workspaceRoot: string,
    options: { requireExistingBinding?: boolean; callerSessionId?: string } = {},
  ): string {
    this.validateId(tenantId, 'tenantId')
    const bindings = this.readBindings()
    const desktop = process.env.AETHER_DESKTOP_OWNED === '1' && !this.isAuthenticated(tenantId)
    const canonical = this.validateSelectedDirectory(tenantId, workspaceRoot, bindings, !desktop)
    if (path.parse(canonical).root === canonical) {
      throw new Error('项目目录不能直接设为系统根目录')
    }
    const actual = canonicalFilePathSync(canonical)
    const privateRoot = this.canonicalPrivateRoot()
    if (this.isContained(privateRoot, actual) || this.isContained(actual, privateRoot)) {
      throw new Error('项目目录不能指向引擎内部工作区目录')
    }
    if (options.requireExistingBinding) {
      const prefix = `${tenantId}\u0000`
      const authorizedRoots: string[] = []
      if (options.callerSessionId) {
        const callerBound = bindings.get(`${prefix}${options.callerSessionId}`)
        if (callerBound) authorizedRoots.push(callerBound)
      }
      for (const [key, boundRoot] of bindings.entries()) {
        if (key.startsWith(prefix)) authorizedRoots.push(boundRoot)
      }
      const allowed = authorizedRoots.some(root => {
        try { return this.isContained(canonicalFilePathSync(root), actual) } catch { return false }
      })
      if (!allowed) {
        throw Object.assign(
          new Error('未授权的新项目目录只能由用户在自动化界面选择，或请先在当前会话中打开该项目目录。'),
          { statusCode: 403, code: 'CRON_WORKSPACE_UNAUTHORIZED' },
        )
      }
    }
    return canonical
  }

  /** Catalogue discovery checks the same directory boundary as binding, without
   * changing any session selection. Single-user desktop contexts already allow
   * explicit local projects; authenticated engines require the operator roots. */
  resolveProjectDirectory(tenantId: string, workspaceRoot: string, allowMissing = false): string {
    this.validateId(tenantId, 'tenantId')
    const authenticated = this.isAuthenticated(tenantId)
    return this.validateSelectedDirectory(tenantId, workspaceRoot, authenticated || isPersonalAccountTenant(tenantId) ? this.readBindings() : new Map(), authenticated, allowMissing)
  }

  private validateSelectedDirectory(tenantId: string, workspaceRoot: string, bindings: Map<string, string>, restrictToAllowedRoots = true, allowMissing = false): string {
    if (typeof workspaceRoot !== 'string' || workspaceRoot.length > 4096 || /[\u0000-\u001f\u007f]/.test(workspaceRoot)) throw new Error('workspaceRoot must be a valid server path')
    if (!workspaceRoot.trim() || !path.isAbsolute(workspaceRoot)) throw new Error('workspaceRoot must be an absolute server path')
    const resolved = path.resolve(workspaceRoot)
    const actual = canonicalFilePathSync(resolved)
    const allowed = this.allowedRoots.some(base => this.hasAllowedPathSpelling(base, resolved, canonicalFilePathSync(base), actual))
    if (restrictToAllowedRoots && !allowed) throw new Error('workspaceRoot is outside the engine allowed workspace roots')
    const exists = fs.existsSync(resolved)
    if (!exists && !allowMissing) throw new Error('workspaceRoot must be an existing directory')
    if (exists && !fs.statSync(resolved).isDirectory()) throw new Error('workspaceRoot must be an existing directory')
    const canonical = exists ? fs.realpathSync(resolved) : actual
    const canonicalAllowed = this.allowedRoots.some(base => this.isContained(canonicalFilePathSync(base), actual))
    if (restrictToAllowedRoots && !canonicalAllowed) throw new Error('workspaceRoot resolves outside the engine allowed workspace roots')
    // A configured root is an operator allow-list, not a tenant sharing grant.
    // In authenticated deployments do not let one tenant bind another tenant's
    // project (including a nested directory). Desktop/no-auth mode retains the
    // existing single-user ability to select any operator-allowed project.
    // A desktop-owned, no-auth process is the single local operator: its directory
    // picker is the authorization boundary, so an account tenant may select the
    // same local projects as the anonymous desktop tenant. Managed child tenants
    // remain authenticated and continue through the tenant boundary below.
    if (this.shouldEnforceTenantDirectory(tenantId, actual)) {
      this.assertTenantDirectory(tenantId,actual,bindings)
    }
    return canonical
  }

  private bindingKey(ctx: Pick<CtxLike, 'tenantId' | 'sessionId'>): string {
    return `${ctx.tenantId ?? 'default'}\u0000${ctx.sessionId ?? 'default'}`
  }


  init(ctx: CtxLike): string {
    const dir = this.getScratchDirectory(ctx)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  resolveSafePath(ctx: CtxLike, userPath: string): string {
    return this.resolveSafePathForSnapshot(ctx, this.getBindingSnapshot(ctx), userPath)
  }

  resolveBoundWorkspacePath(ctx: CtxLike, userPath: string, options?: BoundWorkspacePathOptions): string {
    return this.resolveBoundWorkspacePathForSnapshot(ctx, this.getBindingSnapshot(ctx), userPath, options)
  }

  private isContained(base: string, target: string): boolean {
    const relative = path.relative(path.resolve(base), path.resolve(target))
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  }

  private hasAllowedPathSpelling(base: string, target: string, actualBase: string, actual: string): boolean {
    if (this.isContained(base, target) || this.isContained(actualBase, target)) return true
    // An external link pointing inward is not an 8.3 alias. Returning that
    // spelling could let an unlink/rename act on the external directory entry.
    // Alias fallback therefore requires both real containment and a link-free
    // path. Callers still check real containment for lexically accepted paths.
    return this.isContained(actualBase, actual) && !this.hasSymlinkComponent(path.parse(target).root, target)
  }

  private hasSymlinkComponent(base: string, target: string): boolean {
    const root = path.resolve(base)
    const absolute = path.resolve(target)
    if (!this.isContained(root, absolute)) return false
    let current = root
    for (const part of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
      current = path.join(current, part)
      try { if (fs.lstatSync(current).isSymbolicLink()) return true } catch { break }
    }
    return false
  }

  // P1 placeholder
  async snapshot(ctx: CtxLike): Promise<string> {
    throw new Error('Workspace snapshot not implemented yet (P1 feature)')
  }

  // P1 placeholder
  async restore(snapshotPath: string, ctx: CtxLike): Promise<void> {
    throw new Error('Workspace restore not implemented yet (P1 feature)')
  }
}

// Singleton instance
export const workspaceManager = new WorkspaceManager()
