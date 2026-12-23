/** Lightweight Git lock semantics: lock-free reads, serialized writes, dead-PID takeover, and OS temp lock placement. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acquireRepositoryLease, physicalRepositoryLock, repositoryLeaseStatus, withRepositoryLease } from '../repository-lease.js'

const env = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
let fixture: string

beforeEach(() => {
  fixture = path.resolve('.e2e-tmp', 'repo-read-contention-' + randomUUID())
  fs.mkdirSync(fixture, { recursive: true })
  execFileSync('git', ['-C', fixture, 'init', '-b', 'main'], { env: env(), windowsHide: true })
  fs.writeFileSync(path.join(fixture, 'report.txt'), 'draft\n')
})

afterEach(() => {
  if (!fixture.startsWith(path.resolve('.e2e-tmp') + path.sep) || !path.basename(fixture).startsWith('repo-read-contention-')) {
    throw new Error('Unsafe fixture cleanup')
  }
  fs.rmSync(fixture, { recursive: true, force: true })
})

it('places repository write locks outside .git and leaves .git completely clean', async () => {
  const lockFile = physicalRepositoryLock(fixture)
  expect(lockFile.startsWith(path.join(os.tmpdir(), 'aether-git-locks') + path.sep)).toBe(true)
  await withRepositoryLease(lockFile, scope => scope.run('git', ['add', '--', 'report.txt'], { cwd: fixture, env: env() }))
  expect(fs.existsSync(lockFile)).toBe(false)
  const dotGitEntries = fs.readdirSync(path.join(fixture, '.git')).filter(name => name.startsWith('.aether-operation.lock'))
  expect(dotGitEntries).toEqual([])
})

it('runs read-only commands directly without blocking on or interfering with an active write lock', async () => {
  const lockFile = physicalRepositoryLock(fixture)
  const held = await acquireRepositoryLease(lockFile, 0, undefined, 'write', undefined, 'commit')
  try {
    const out = await withRepositoryLease(
      lockFile,
      scope => scope.run('git', ['status', '--short'], { cwd: fixture, env: { ...env(), GIT_OPTIONAL_LOCKS: '0' } }),
      0,
      undefined,
      'read'
    )
    expect(out).toContain('report.txt')
    held.assertOwned()
  } finally {
    held.release()
  }
})

it('serializes writes and fails fast with git-busy when another live operation holds the lock', async () => {
  const lockFile = physicalRepositoryLock(fixture)
  const held = await acquireRepositoryLease(lockFile, 0, undefined, 'write', undefined, 'commit')
  let dispatched = false
  try {
    await expect(
      withRepositoryLease(lockFile, async () => { dispatched = true })
    ).rejects.toMatchObject({
      code: 'GIT_REPOSITORY_BUSY',
      errorCode: 'git-busy',
      executionDisposition: 'not_started'
    })
    expect(dispatched).toBe(false)
  } finally {
    held.release()
  }
})

it('automatically cleans up and takes over a stale lock left by an exited process', async () => {
  const lockFile = path.join(fixture, 'stale.lock')
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: 999991,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: path.resolve(lockFile),
    op: 'commit'
  }) + '\n')

  expect(repositoryLeaseStatus(lockFile)).toMatchObject({ busy: false, recoverable: false })
  expect(fs.existsSync(lockFile)).toBe(false)

  fs.writeFileSync(lockFile, JSON.stringify({
    pid: 999992,
    generation: randomUUID(),
    acquiredAt: new Date().toISOString(),
    resource: path.resolve(lockFile)
  }) + '\n')
  const lease = await acquireRepositoryLease(lockFile)
  try {
    expect(lease.owner.pid).toBe(process.pid)
  } finally {
    lease.release()
  }
})

it('terminates timed-out commands cleanly and rejects with ETIMEDOUT', async () => {
  const lockFile = path.join(fixture, 'timeout.lock')
  await expect(
    withRepositoryLease(lockFile, scope =>
      scope.run(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: fixture, env: process.env, timeoutMs: 150 })
    )
  ).rejects.toMatchObject({ code: 'ETIMEDOUT' })
  expect(fs.existsSync(lockFile)).toBe(false)
})
