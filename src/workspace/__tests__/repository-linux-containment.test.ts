/** Real Linux cgroup containment: Git effects, cancellation and orphan cleanup. */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acquireRepositoryLease, withRepositoryLease, recoverRepositoryLease, repositoryLeaseStatus } from '../repository-lease.js'
import { openRepositoryProcessScope } from '../repository-process.js'

const linux = process.platform === 'linux' && process.arch === 'x64'
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
let fixture = ''
let lock = ''
beforeEach(() => {
  fixture = path.resolve('.e2e-tmp', `repository-linux-${randomUUID()}`)
  fs.mkdirSync(fixture, { recursive: true })
  lock = path.join(fixture, '.git', '.aether-operation.lock')
  if (linux) execFileSync('git', ['init', '--quiet', fixture], { env: environment })
})
afterEach(() => {
  if (!path.basename(fixture).startsWith('repository-linux-') || path.dirname(fixture) !== path.resolve('.e2e-tmp')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true })
})
async function eventually(check: () => void, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { check(); return } catch (error) { if (Date.now() >= deadline) throw error; await new Promise(resolve => setTimeout(resolve, 50)) }
  }
}
async function expectGone(pid: number): Promise<void> {
  await eventually(() => expect(fs.existsSync(`/proc/${pid}/stat`), `Git descendant ${pid} remains alive`).toBe(false))
}
it.skipIf(!linux)('performs real Git writes and releases the repository after native closure', async () => {
  fs.writeFileSync(path.join(fixture, 'report.txt'), 'contained Git\n')
  await withRepositoryLease(lock, async scope => {
    expect(await scope.run('git', ['status', '--porcelain'], { cwd: fixture, env: environment })).toBe('?? report.txt\n')
    await scope.run('git', ['add', '--', 'report.txt'], { cwd: fixture, env: environment })
    await scope.run('git', ['-c', 'user.name=Aether Test', '-c', 'user.email=aether@example.invalid', 'commit', '-m', 'contained Git'], { cwd: fixture, env: environment })
  })
  expect(execFileSync('git', ['-C', fixture, 'show', 'HEAD:report.txt'], { encoding: 'utf8' })).toBe('contained Git\n')
  expect(fs.existsSync(lock)).toBe(false)
}, 30_000)
it.skipIf(!linux)('cancels and times out commands without retaining descendants or the lease', async () => {
  for (const mode of ['cancel', 'timeout'] as const) {
    const abort = new AbortController()
    const error = await withRepositoryLease(lock, async scope => {
      const command = scope.run('/bin/sh', ['-c', 'sleep 300'], { cwd: fixture, env: environment, signal: abort.signal, timeoutMs: mode === 'timeout' ? 200 : 30_000 })
      setTimeout(() => abort.abort(), 200)
      return command.catch((reason: unknown) => reason)
    })
    expect(error).toMatchObject({ code: mode === 'cancel' ? 'ABORT_ERR' : 'ETIMEDOUT' })
    expect(fs.existsSync(lock)).toBe(false)
  }
}, 30_000)
it.skipIf(!linux)('cleans setsid and double-fork descendants before closing', async () => {
  const pids = path.join(fixture, 'descendants.txt')
  await withRepositoryLease(lock, scope => scope.run('/bin/sh', ['-c', `setsid /bin/sh -c '/bin/sleep 300 & echo $! >> ${pids}; wait' & /bin/sleep 300 & echo $! >> ${pids}; wait`], { cwd: fixture, env: environment, timeoutMs: 300 })).catch((error: unknown) => {
    expect(error).toMatchObject({ code: 'ETIMEDOUT' })
  })
  expect(fs.existsSync(lock)).toBe(false)
  const descendants = fs.readFileSync(pids, 'utf8').trim().split(/\s+/).map(Number)
  expect(descendants).toHaveLength(2)
  for (const pid of descendants) await expectGone(pid)
}, 30_000)
it.skipIf(!linux)('a watcher cleans a killed supervisor while the live owner retains its lease', async () => {
  const lease = await acquireRepositoryLease(lock)
  const { generation } = lease.owner
  const receipt = `${lock}.native-close-${generation}.json`
  const scope = await openRepositoryProcessScope(lease.owner.jobName, receipt, supervisor => {
    lease.update({ phase: 'supervising', supervisor })
  })
  const pidFile = path.join(fixture, 'orphan.pid')
  const running = scope.run('/bin/sh', ['-c', `/bin/sleep 300 & echo $! > ${pidFile}; wait`], { cwd: fixture, env: environment, timeoutMs: 30_000 }).catch(() => {})
  await eventually(() => expect(fs.existsSync(pidFile)).toBe(true))
  const orphan = Number(fs.readFileSync(pidFile, 'utf8'))
  process.kill(scope.supervisor.pid, 'SIGKILL')
  await running
  await expect(scope.close()).rejects.toThrow(/repository lease is retained/)
  await expectGone(orphan)
  await eventually(() => expect(fs.existsSync(receipt)).toBe(true))
  expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toMatchObject({ ownerPid: lease.owner.owner.pid, activeProcesses: 0 })
  expect(repositoryLeaseStatus(lock)).toMatchObject({ busy: true, recoverable: false, generation })
  expect(() => recoverRepositoryLease(lock, generation)).toThrow(/original operation is still running|live Git process scope/)
  expect(JSON.parse(fs.readFileSync(lock, 'utf8')).generation).toBe(generation)
  lease.release()
  expect(fs.existsSync(lock)).toBe(false)
}, 30_000)

it.skipIf(!linux)('cleans a killed engine process tree and recovers its exact repository lease', async () => {
  const pidFile = path.join(fixture, 'orphan.pid')
  // The tsx CLI spawns another Node process. Register its loader in-process so
  // SIGKILL targets the actual lease owner and source asset paths stay intact.
  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('scripts/diagnostics/repository-linux-owner-fixture.ts'), lock, pidFile], { cwd: process.cwd(), env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  let diagnostic = ''
  child.stdout.on('data', (chunk: Buffer) => { output += String(chunk) })
  child.stderr.on('data', (chunk: Buffer) => { diagnostic += String(chunk) })
  const closed = once(child, 'close')
  let generation = ''
  let stage = 'starting'
  let killed: boolean | undefined
  let orphan = 0
  try {
    await eventually(() => {
      expect(fs.existsSync(pidFile)).toBe(true)
      expect(output).toContain('"generation"')
    })
    generation = JSON.parse(output).generation
    orphan = Number(fs.readFileSync(pidFile, 'utf8'))
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'))
    expect(owner.owner.pid).toBe(child.pid)
    stage = 'killing owner'
    killed = child.kill('SIGKILL')
    stage = 'owner close'
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([closed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The engine close event was not observed')), 10_000)
      })])
    } finally { clearTimeout(timer) }
    stage = 'descendant cleanup'
    await expectGone(orphan)
    stage = 'lease recovery'
    await eventually(() => expect(repositoryLeaseStatus(lock).recoverable).toBe(true))
    expect(() => recoverRepositoryLease(lock, randomUUID())).toThrow()
    expect(JSON.parse(fs.readFileSync(lock, 'utf8')).generation).toBe(generation)
    expect(recoverRepositoryLease(lock, generation).busy).toBe(false)
    expect(fs.existsSync(lock)).toBe(false)
    expect(fs.existsSync(`${lock}.recovered-${generation}.json`)).toBe(true)
    expect(owner.supervisor.pid).toBeGreaterThan(0)
  } catch (error) {
    const audit = fs.existsSync(lock) ? (() => {
      try { return repositoryLeaseStatus(lock) } catch (cause) { return String(cause) }
    })() : 'lease absent'
    throw new Error(`Engine recovery stalled at ${stage}; kill=${String(killed)}, pid=${child.pid}, orphan=${orphan}, output=${output}, stderr=${diagnostic}, lease=${JSON.stringify(audit)}`, { cause: error })
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }
}, 30_000)

it.skipIf(!linux || process.getuid?.() !== 0)('refuses Git without a writable cgroup subtree and preserves its lease for authorized recovery', () => {
  // Dropping privileges inside the fixture reproduces a non-delegated engine;
  // the test itself stays privileged so it can reap and recover the lease.
  fs.chmodSync(fixture, 0o777)
  fs.chmodSync(path.join(fixture, '.git'), 0o777)
  const output = execFileSync(process.execPath, ['--import', 'tsx', path.resolve('scripts/diagnostics/repository-linux-permission-fixture.ts'), lock, fixture], { cwd: process.cwd(), env: environment, encoding: 'utf8' })
  expect(JSON.parse(output).message).toMatch(/writable cgroup v2 subtree|repository remains quarantined/)
  const owner = JSON.parse(fs.readFileSync(lock, 'utf8'))
  expect(owner.phase).toBe('quarantined')
  expect(repositoryLeaseStatus(lock)).toMatchObject({ busy: true, recoverable: true, generation: owner.generation })
  expect(execFileSync('git', ['-C', fixture, 'status', '--porcelain'], { encoding: 'utf8', env: environment })).toBe('')
  expect(recoverRepositoryLease(lock, owner.generation).busy).toBe(false)
  expect(fs.existsSync(lock)).toBe(false)
}, 30_000)
