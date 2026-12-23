import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acquireResourceLease, readResourceLease } from '../binding-lease.js'
import { recoverGitBindingLease } from '../binding-git-recovery.js'

let fixture: string, repo: string, sessionFile: string
const context = { tenantId: 'default', sessionId: 'session-1' }

beforeEach(() => {
  fixture = path.resolve('.e2e-tmp', `binding-git-recovery-${randomUUID()}`)
  repo = path.join(fixture, 'repo')
  sessionFile = path.join(fixture, 'state', 'bindings.json.session-1.lock')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true })
})

afterEach(() => {
  const scratch = path.resolve('.e2e-tmp')
  const resolved = path.resolve(fixture)
  if (!resolved.startsWith(scratch + path.sep) || !path.basename(resolved).startsWith('binding-git-recovery-')) {
    throw new Error('Unsafe fixture cleanup')
  }
  fs.rmSync(fixture, { recursive: true, force: true })
})

it('recovers a stranded session binding lock when its owning process has exited', async () => {
  const lease = acquireResourceLease(sessionFile, 'workspace session', context)
  fs.writeFileSync(sessionFile, JSON.stringify({ ...lease.owner, pid: 999991 }) + '\n')

  await expect(recoverGitBindingLease(sessionFile, repo, context)).resolves.toBe(true)
  expect(fs.existsSync(sessionFile)).toBe(false)
})

it('retains a session binding lock while its owning process is still alive', async () => {
  const lease = acquireResourceLease(sessionFile, 'workspace session', context)
  try {
    await expect(recoverGitBindingLease(sessionFile, repo, context)).resolves.toBe(false)
    expect(readResourceLease(sessionFile)?.generation).toBe(lease.owner.generation)
  } finally {
    lease.release()
  }
})

it('does not remove a session binding lock belonging to a different session', async () => {
  const other = { tenantId: 'default', sessionId: 'session-2' }
  const lease = acquireResourceLease(sessionFile, 'workspace session', other)
  fs.writeFileSync(sessionFile, JSON.stringify({ ...lease.owner, pid: 999992 }) + '\n')

  await expect(recoverGitBindingLease(sessionFile, repo, context)).resolves.toBe(false)
  expect(fs.existsSync(sessionFile)).toBe(true)
})
