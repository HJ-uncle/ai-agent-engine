// From the engine root: node scripts/diagnostics/governance-process-recovery.mjs
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const root = join(dirname(script), '../../.e2e-tmp/governance-process-recovery')
const rounds = 40
const data = 'committed exactly once\n'
const target = 'effect.txt'

async function worker(stage, role, cut) {
  assert(process.send && ['writer', 'recover'].includes(stage))
  assert.equal(dirname(process.cwd()), await realpath(root))
  const { createClient } = await import('@libsql/client')
  const { GovernanceJournal } = await import('../../src/core/agent-loop/governance-journal.ts')
  const { ExecutionCoordinator } = await import('../../src/core/agent-loop/execution-coordinator.ts')
  const { hashFileContent } = await import('../../src/shared/file-version.ts')
  const db = createClient({ url: 'file:checkpoint.db' })
  const resume = stage === 'recover'
  const child = role === 'child'
  const intent = async (source = false) => {
    // A resumed child retains its predecessor's protected row. Inspect only the exact attempt.
    const id = child ? (resume && !source ? 'child-next' : 'child-first') : 'root'
    const key = createHash('sha256').update(JSON.stringify(['fixture', role, role, id])).digest('hex')
    const { rows } = await db.execute({ sql: 'SELECT payload, intent, protected_state FROM execution_governance WHERE identity=? AND intent IS NOT NULL', args: [key] })
    assert.equal(rows.length, 1)
    assert.match(rows[0].payload, /^z1:/)
    assert.equal(rows[0].protected_state, 1)
    assert(!rows[0].intent.includes(data.trim()))
    return rows[0].payload.length
  }
  let dispatched = 0
  const ctx = { tenantId: 'fixture', sessionId: role, rootRunId: 'root',
    ...(child ? { parentSessionId: 'root', runId: resume ? 'child-next' : 'child-first' } : {}),
    ...(resume ? { executionContinuation: { kind: role, previousAttemptId: 'first', attemptId: 'next',
      ...(child ? { previousRunId: 'child-first' } : {}) } } : {}),
    tools: {
      executionMode: name => name === 'read_file' ? 'readonly' : 'serial',
      async execute(name, args) {
        assert.equal(args.path, target)
        if (name === 'read_file') {
          try {
            const text = await readFile(target, 'utf8')
            return { success: true, output: text, metadata: { expectedHash: hashFileContent(text) } }
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
            return { success: false, error: 'FILE_NOT_FOUND', output: '', metadata: { code: 'FILE_NOT_FOUND', requestedPath: target, verifiedMissing: true } }
          }
        }
        assert.equal(name, 'write_file')
        dispatched++
        const packed = await intent()
        if (resume || cut === 'after') await writeFile(target, args.data, { flag: 'wx' })
        if (!resume) {
          process.send({ stage, packed, pid: process.pid })
          // Stay inside the tool. No result, settlement or graceful close can happen before SIGKILL.
          await new Promise(() => setInterval(() => {}, 1000))
        }
        return { success: true, output: 'created', metadata: { expectedHash: hashFileContent(data) } }
      },
    } }
  try {
    await db.execute('PRAGMA journal_mode=WAL')
    if (resume) await intent(true)
    // Explicit file client instead of the application singleton. The TS private constructor
    // accepts the real opened journal; dispatch, mutation barriers and settlement are unmodified.
    const open = async context => new ExecutionCoordinator(await GovernanceJournal.open(context,
      resume ? 'observe' : 'enforce', resume, db))
    let coordinator = await open(ctx)
    const { journal } = coordinator
    const write = id => ({ messageId: id, call: { id, name: 'write_file', args: { path: target, data, expectedHash: 'missing' } } })
    const read = (id, path = target) => ({ messageId: id, call: { id, name: 'read_file', args: { path } } })
    const dispatch = item => coordinator.dispatch(ctx, { kind: 'ordinary', items: [item], block: () => null })
    if (!resume) {
      for (let i = 0; i < rounds; i++) {
        const text = `synthetic-read-${i}`
        await coordinator.settle([read(text, `fixture-${i}.txt`)], { results: [{ success: true, output: text,
          status: 'succeeded', metadata: { expectedHash: hashFileContent(text) } }] })
      }
      journal.queue('warn')
      await journal.save()
      const { rows } = await db.execute('SELECT payload, intent FROM execution_governance')
      assert.match(rows[0].payload, /^z1:/)
      assert.equal(rows[0].intent, null)
      await dispatch(write('first'))
      assert.fail('writer unexpectedly returned')
    }
    assert.equal(journal.round, rounds)
    assert.equal(journal.governor.checkpoint().mode, 'enforce')
    assert.equal(journal.governor.unknownCount, 1)
    assert.match(journal.warnings().join(), /近期操作重复/)
    assert.match(journal.warnings().join(), /未确认/)
    const retry = write('retry')
    const rejected = await dispatch(retry)
    assert.equal(rejected.results[0].metadata?.governanceBlocked, true)
    assert.equal(dispatched, 0)
    await coordinator.settle([retry], rejected)
    const verify = read('verify')
    const evidence = await dispatch(verify)
    if (cut === 'after') assert.equal(evidence.results[0].output, data)
    else assert.equal(evidence.results[0].metadata?.verifiedMissing, true)
    await coordinator.settle([verify], evidence)
    assert.equal(journal.governor.unknownCount, 0)
    // Reopen the new child identity, not the previous interrupted child, to test durable reconciliation.
    coordinator = await open({ ...ctx, executionContinuation: undefined })
    assert.equal(coordinator.journal.governor.unknownCount, 0)
    const next = write('fresh')
    const fresh = await dispatch(next)
    if (cut === 'after') {
      assert.equal(fresh.results[0].metadata?.governanceBlocked, true)
      assert.match(fresh.results[0].output, /已核实/)
      assert.equal(dispatched, 0)
    } else {
      assert.equal(fresh.results[0].success, true, fresh.results[0].output)
      assert.equal(dispatched, 1)
      await coordinator.settle([next], fresh)
    }
    assert.equal(await readFile(target, 'utf8'), data)
    process.send({ stage, pid: process.pid, round: rounds, mode: 'enforce', warnings: 2, unknown: '1->0', dispatched })
  } finally { db.close() }
}

async function run(dir, stage, role, cut) {
  const proc = fork(script, [stage, role, cut], { cwd: dir, execArgv: ['--import', 'tsx'],
    env: { ...process.env, DATA_DIR: join(dir, 'checkpoint.db'), HISTORY_BACKEND: 'jsonl' } })
  const exit = once(proc, 'exit')
  const timeout = setTimeout(() => proc.kill('SIGKILL'), 30000)
  try {
    const [message] = await Promise.race([once(proc, 'message'), exit.then(([code, signal]) => {
      throw new Error(`${stage} exited before barrier: ${code}/${signal}`)
    })])
    assert.equal(message.stage, stage)
    if (stage === 'writer') assert(proc.kill('SIGKILL'))
    const [code, signal] = await exit
    if (stage === 'writer') assert.equal(signal, 'SIGKILL')
    else assert.equal(code, 0)
    return message
  } finally {
    clearTimeout(timeout)
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
  }
}

if (process.send) await worker(...process.argv.slice(2))
else {
  await mkdir(root, { recursive: true })
  for (const role of ['root', 'child']) for (const cut of ['before', 'after']) {
    const dir = await mkdtemp(join(root, `${role}-${cut}-`))
    try {
      const writer = await run(dir, 'writer', role, cut)
      if (cut === 'before') await assert.rejects(readFile(join(dir, target)), { code: 'ENOENT' })
      else assert.equal(await readFile(join(dir, target), 'utf8'), data)
      const recovery = await run(dir, 'recover', role, cut)
      assert.notEqual(writer.pid, recovery.pid)
      console.log(JSON.stringify({ role, cut, writer, recovery }))
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) }
  }
}
