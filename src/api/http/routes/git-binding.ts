import path from 'node:path'
import fs from 'node:fs'
import { workspaceManager } from '../../../workspace/index.js'
import { withRepositoryLease, repositoryLeaseStatusAsync, recoverRepositoryLeaseAsync, repositoryLockPath, activeCloneRepositoryLease, rejectBusyRepositoryLease } from '../../../workspace/repository-lease.js'
import { createRepositoryProcessScope } from '../../../workspace/repository-process.js'
import type { WorkspaceBindingSnapshot, WorkspaceBindingGuard, WorkspaceBindingLease } from '../../../workspace/manager.js'
import type { ExternalCommonDirAuthorizer } from '../../../workspace/git-worktree.js'
import { resolveGitWorkspace, type GitWorkspace } from './git-workspace.js'

function externalCommonDirAuthorizer(
  context: { tenantId: string; sessionId: string },
  workspaceRoot: string
): ExternalCommonDirAuthorizer | undefined {
  const checker = (workspaceManager as { canAccessExternalGitCommonDir?: typeof workspaceManager.canAccessExternalGitCommonDir }).canAccessExternalGitCommonDir
  if (typeof checker !== 'function') return undefined
  return (commonDir: string) => checker.call(workspaceManager, context, commonDir, workspaceRoot)
}

export function expectedBinding(value: { expectedRoot?: string; bindingEpoch?: string }, required: boolean): WorkspaceBindingSnapshot | undefined {
  if (!required && value.expectedRoot === undefined && value.bindingEpoch === undefined) return undefined
  if (typeof value.expectedRoot !== 'string' || !path.isAbsolute(value.expectedRoot) || value.expectedRoot.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(value.expectedRoot) || typeof value.bindingEpoch !== 'string' || !value.bindingEpoch || value.bindingEpoch.length > 128) {
    throw new Error('Git mutation requires expectedRoot and bindingEpoch from the task binding snapshot')
  }
  return { root: value.expectedRoot, epoch: value.bindingEpoch }
}

// Only fixed metadata commands. Worktree status, diff, blame and stash may
// run configured filters or helpers. New operations default to exclusive.
const snapshotQueries = new Set([
  'branch-info', 'divergence', 'incoming', 'log', 'list-authors', 'user-name',
  'list-branches', 'list-remote-branches', 'list-tags', 'list-remotes'
])

/** Session selection and physical repository are separate resources: two
 * sessions may share one index and must not execute simultaneous Git actions.
 *
 * The workspace lease is a short-lived coordination lock shared with the
 * Explorer and Work workspace panels.  Those readers can legitimately hold
 * it while Git is starting, so Git waits for that lease.  The repository lease
 * waits for a known background reader, but remains fail-fast for another
 * mutation: queuing a second write could replay a side effect after the
 * first operation has already changed the index. */
export async function withGitBinding<T>(context: { tenantId: string; sessionId: string }, cwdRelative: string,
  expected: WorkspaceBindingSnapshot | undefined, action: (workspace: GitWorkspace) => Promise<T>, waitMs = 0, prepareInit = false, cloneOnly = false, access: 'read' | 'write' = 'write', query?: { op: string; signal: AbortSignal }): Promise<T> {
  const signal = query?.signal
  signal?.throwIfAborted()
  const exclusive = (snapshot = expected) => workspaceManager.withBindingLease(context, snapshot, binding => execute(binding, false), {
    waitMs: 30_000, leaseKind: 'repository-child', signal, operation: access === 'read' ? 'git-query' : 'git-action'
  })
  if (access === 'read' && !prepareInit && !cloneOnly && typeof workspaceManager.bindingReadGuard === 'function') {
    const guard = workspaceManager.bindingReadGuard(context, expected)
    // Scratch epochs are deterministic: bind -> unbind can return the same
    // root and epoch. Only a persisted project selection has an ABA fence.
    if (!/^(scratch|unbound):/.test(guard.snapshot.epoch) && workspaceManager.getBoundDirectory(context) === guard.snapshot.root) {
      return execute(guard, true)
    }
    return exclusive(guard.snapshot)
  }
  return exclusive()

  async function execute(binding: WorkspaceBindingGuard | WorkspaceBindingLease, snapshotRead: boolean): Promise<T> {
    const resource = 'resource' in binding ? binding.resource : undefined
    const check = () => { signal?.throwIfAborted(); binding.assertCurrent() }
    const cwd = snapshotRead ? workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, cwdRelative || '.')
      : workspaceManager.resolveSafePath(context, cwdRelative || '.')
    const allowExternalCommonDir = externalCommonDirAuthorizer(context, binding.snapshot.root)
    let workspace = await resolveGitWorkspace(binding.snapshot.root, cwd, { allowExternalCommonDir })
    check()
    // A new task's private root is lazy. Scanning reports no repository without
    // creating that directory (even a repository lease would create it).
    if (workspace.unavailable === 'missing' && !cwdRelative && (access === 'read' || prepareInit) &&
        path.relative(binding.snapshot.root, workspaceManager.getScratchDirectory(context)) === '' &&
        workspaceManager.getBoundDirectory(context) === null) {
      if (access === 'read') {
        const result = await action({ base: workspace.base, cwd: workspace.cwd, assertBinding: check })
        check()
        return result
      }
      // Only explicit init materializes this exact root under its binding lease.
      // Re-check path components before mkdir and discover the repository afresh.
      fs.mkdirSync(workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, '.'), { recursive: true })
      workspace = await resolveGitWorkspace(binding.snapshot.root, cwd)
      binding.assertCurrent()
    }
    workspace.assertBinding = check
    // A bound task directory can disappear after the session is created. Keep
    // this a typed, read-only outcome instead of calling realpathSync/cwd Git
    // discovery and leaking an ENOENT into the Git panel.
    if (workspace.unavailable && !cloneOnly) {
      const result = await action(workspace)
      check()
      return result
    }
    if (!workspace.unavailable) {
      const cloning=scopedCloneLease(binding.snapshot.root,cwd)
      if(cloning)rejectBusyRepositoryLease(cloning)
    }
    if (snapshotRead && !workspace.repository) {
      // No command is possible; do not materialize a fallback .ae lock.
      const result = await action(workspace)
      check()
      return result
    }
    if (resource) workspace.bindingResource={...resource,root:binding.snapshot.root,epoch:binding.snapshot.epoch}
    if(cloneOnly)return action(workspace)
    // Read-only queries run directly without taking any write lock so status,
    // diff, and history views stay instant and never deadlock on write locks.
    if (access === 'read') {
      const scope = createRepositoryProcessScope()
      try {
        workspace.assertBinding = check
        workspace.processScope = {
          ...scope,
          run(file, args, options) {
            const beforeDispatch = options.beforeDispatch
            const env = { ...options.env, GIT_OPTIONAL_LOCKS: '0', ...(snapshotRead ? { GIT_NO_LAZY_FETCH: '1' } : {}) }
            const command = snapshotRead && snapshotQueries.has(query?.op ?? '')
              ? ['-c', 'log.showSignature=false', '-c', 'core.fsmonitor=false', ...args]
              : args
            return scope.run(file, command, {
              ...options,
              env,
              signal: signal ?? options.signal,
              beforeDispatch: () => { check(); beforeDispatch?.() }
            })
          }
        }
        check()
        const result = await action(workspace)
        check()
        return result
      } finally {
        await scope.close()
      }
    }
    if(prepareInit && !workspace.repository) fs.mkdirSync(path.join(workspace.cwd,'.git'),{recursive:true})
    const lock = repositoryLock(workspace,prepareInit)
    const result = await withRepositoryLease(lock,async(scope,assertOwned)=>{
      const assertBinding=()=>{check();assertOwned()}
      workspace.assertBinding=assertBinding
      workspace.processScope={...scope,run(file,args,options){
        const beforeDispatch=options.beforeDispatch
        return scope.run(file,args,{...options,signal:signal ?? options.signal,beforeDispatch:()=>{assertBinding();beforeDispatch?.()}})
      }}
      workspace.assertBinding();return action(workspace)
    },waitMs,workspace.bindingResource,'write',signal?.throwIfAborted.bind(signal))
    return result
  }
}

function scopedCloneLease(root:string,cwd:string):string|undefined {
  const canonicalRoot=fs.realpathSync(root),canonical=fs.realpathSync(cwd)
  const relative=path.relative(canonicalRoot,canonical)
  if(relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative))throw new Error('Clone lease inspection leaves the task workspace')
  return activeCloneRepositoryLease(canonical)
}
function inspectCloneBinding(context:{tenantId:string;sessionId:string},cwdRelative:string,expected:WorkspaceBindingSnapshot|undefined):string|undefined {
  const snapshot=workspaceManager.getBindingSnapshot(context)
  if(expected && (expected.root!==snapshot.root || expected.epoch!==snapshot.epoch))throw new Error('Workspace binding changed before clone inspection')
  const file=scopedCloneLease(snapshot.root,workspaceManager.resolveSafePath(context,cwdRelative||'.'))
  const current=workspaceManager.getBindingSnapshot(context)
  if(current.root!==snapshot.root || current.epoch!==snapshot.epoch)throw new Error('Workspace binding changed during clone inspection')
  return file
}

function repositoryLock(workspace: GitWorkspace, prepareInit=false): string {
  if (workspace.repository) return repositoryLockPath(workspace.repository.commonDir ?? workspace.repository.gitDir)
  if (prepareInit) return repositoryLockPath(path.join(workspace.cwd, '.git'))
  return repositoryLockPath(workspace.base, 'workspace')
}
/** Inspection does not run Git or mutate a repository. It remains usable when
 * an interrupted session lease is blocking normal operations. */
async function inspectGitBinding(context: {tenantId:string;sessionId:string},cwdRelative:string,expected:WorkspaceBindingSnapshot|undefined):Promise<GitWorkspace> {
  const snapshot=workspaceManager.getBindingSnapshot(context)
  if(expected && (expected.root!==snapshot.root || expected.epoch!==snapshot.epoch))throw new Error('Workspace binding changed before lease inspection')
  const allowExternalCommonDir = externalCommonDirAuthorizer(context, snapshot.root)
  const workspace=await resolveGitWorkspace(snapshot.root,workspaceManager.resolveSafePath(context,cwdRelative||'.'),{allowExternalCommonDir})
  const current=workspaceManager.getBindingSnapshot(context)
  if(current.root!==snapshot.root || current.epoch!==snapshot.epoch)throw new Error('Workspace binding changed during lease inspection')
  return workspace
}
export async function gitLeaseStatus(context:{tenantId:string;sessionId:string},cwdRelative:string,expected:WorkspaceBindingSnapshot|undefined) {
  return repositoryLeaseStatusAsync(inspectCloneBinding(context,cwdRelative,expected)??repositoryLock(await inspectGitBinding(context,cwdRelative,expected)))
}
export async function recoverGitLease(context:{tenantId:string;sessionId:string},cwdRelative:string,expected:WorkspaceBindingSnapshot|undefined,generation:string) {
  if(!expected)throw new Error('Recovery requires the current binding snapshot')
  const file=inspectCloneBinding(context,cwdRelative,expected)??repositoryLock(await inspectGitBinding(context,cwdRelative,expected))
  return recoverRepositoryLeaseAsync(file,generation)
}
