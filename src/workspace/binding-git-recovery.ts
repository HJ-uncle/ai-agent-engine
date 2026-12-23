import fs from 'node:fs'
import { acquireResourceRecoveryLease, readResourceLease } from './binding-lease.js'
import { isPidAlive } from './repository-process.js'
import type { ExternalCommonDirAuthorizer } from './git-worktree.js'

/** Recover a stranded workspace session binding lock when its owning process
 * has already exited. */
export async function recoverGitBindingLease(
  sessionFile: string,
  _workspaceRoot: string,
  context: { tenantId: string; sessionId: string },
  _allowExternalCommonDir?: ExternalCommonDirAuthorizer
): Promise<boolean> {
  if (!fs.existsSync(sessionFile) && !fs.existsSync(sessionFile + '.recovery.lock')) return false
  let recovery: ReturnType<typeof acquireResourceRecoveryLease>
  try {
    recovery = acquireResourceRecoveryLease(sessionFile, context)
  } catch {
    return false
  }
  try {
    const initial = readResourceLease(sessionFile)
    if (!initial || initial.resource !== 'workspace session' || initial.tenantId !== context.tenantId || initial.sessionId !== context.sessionId) {
      return false
    }
    if (isPidAlive(initial.pid)) return false
    const latest = readResourceLease(sessionFile)
    if (!latest || latest.generation !== initial.generation || latest.pid !== initial.pid) return false
    recovery.assertOwned()
    fs.unlinkSync(sessionFile)
    return true
  } catch {
    return false
  } finally {
    recovery.release()
  }
}
