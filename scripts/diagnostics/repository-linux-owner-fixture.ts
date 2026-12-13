import { acquireRepositoryLease } from '../../src/workspace/repository-lease.js'
import { openRepositoryProcessScope } from '../../src/workspace/repository-process.js'

const [lock, pidFile] = process.argv.slice(2)
const lease = await acquireRepositoryLease(lock)
const scope = await openRepositoryProcessScope(
  lease.owner.jobName,
  `${lock}.native-close-${lease.owner.generation}.json`,
  supervisor => lease.update({ phase: 'supervising', supervisor })
)
const running = scope.run('/bin/sh', ['-c', `/bin/sleep 300 & echo $! > ${pidFile}; wait`], {
  cwd: process.cwd(), env: process.env, timeoutMs: 300_000
}).catch(() => {})
console.log(JSON.stringify({ generation: lease.owner.generation, supervisor: scope.supervisor }))
await running
