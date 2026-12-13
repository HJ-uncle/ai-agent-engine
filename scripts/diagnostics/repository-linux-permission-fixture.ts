import { withRepositoryLease } from '../../src/workspace/repository-lease.js'

const [lock, cwd] = process.argv.slice(2)
process.setgid(65534)
process.setuid(65534)
try {
  await withRepositoryLease(lock, scope => scope.run('git', ['status', '--porcelain'], {
    cwd, env: process.env
  }))
  console.error('Git unexpectedly executed without a writable cgroup subtree')
  process.exitCode = 2
} catch (error) {
  console.log(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }))
}
