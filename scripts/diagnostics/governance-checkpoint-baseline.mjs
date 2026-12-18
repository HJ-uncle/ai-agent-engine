// From engine root: node --import tsx scripts/diagnostics/governance-checkpoint-baseline.mjs
// Only a temporary copy is instrumented; the adapter and all collaborators are the engine's.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const root = fileURLToPath(new URL('../../', import.meta.url))
const base = path.join(root, '.e2e-tmp/r06-checkpoint')
fs.mkdirSync(base, { recursive: true })
const dir = fs.mkdtempSync(path.join(base, 'run-'))
const file = path.join(dir, 'isolated.db')
process.env.DATA_DIR = file
process.env.HISTORY_BACKEND = 'jsonl'
const journalFile = path.join(root, 'src/core/agent-loop/governance-journal.ts')
const raw = fs.readFileSync(journalFile, 'utf8')
const sha = text => createHash('sha256').update(text).digest('hex')
const now = () => performance.now()
let sample
function instrument(source) {
  const prefix = path.relative(dir, path.dirname(journalFile)).replaceAll('\\', '/')
  if (process.env.R06_PLAIN === '1') source = source.replace('function pack(json: string) {', 'function pack(json: string) { return json;')
  const copy = source.replace(/from '(\.[^']+)'/g, (_, name) => `from '${prefix}/${name}'`)
    .replace("createHash('sha256').update(text).digest('hex')", "timed('checksum', () => createHash('sha256').update(text).digest('hex'))")
    .replace('this.intents.push(...calls.map(interruptedEvidence))', "timed('build', () => this.intents.push(...calls.map(interruptedEvidence)))")
    .replace('JSON.stringify(this.governor.interruptedCheckpoint(this.intents))', "serialize(timed('build', () => this.governor.interruptedCheckpoint(this.intents)))")
    .replace('JSON.stringify({ version:', "serialize(timed('build', () => ({ version:")
    .replace("deflateRawSync(json, { level: 1 }).toString('base64')", "timed('pack', () => deflateRawSync(json, { level: 1 }).toString('base64'))")
    .replace('failures: this.failures.checkpoint() })', 'failures: this.failures.checkpoint() })))')
  assert.equal((copy.match(/timed\('build'/g) ?? []).length, 3, 'Journal changed; review measurement boundaries before collecting')
  return copy + `\nlet clock\nexport function setClock(value) { clock = value }\nfunction timed(key, fn) { return clock(key, fn) }\nfunction serialize(obj) { return timed('serialize', () => JSON.stringify(obj)) }\n`
}
const copy = path.join(dir, 'instrumented.ts')
fs.writeFileSync(copy, instrument(raw))
const { GovernanceJournal, setClock } = await import(pathToFileURL(copy).href)
const { LocalSqliteProcessClient } = await import('../../src/storage/sqlite/local-process-client.ts')
const db = new LocalSqliteProcessClient({ url: 'file:' + file.replaceAll('\\', '/') })
setClock((key, fn) => {
  if (!sample) return fn()
  const t = now(), result = fn()
  sample[key] += now() - t
  return result
})
// A non-default threshold is a diagnostic control only, on this disposable DB.
const threshold = Number(process.env.R06_WAL_PAGES || 1000)
assert(Number.isSafeInteger(threshold) && threshold > 0)
const roundsCount = Number(process.env.R06_ROUNDS || 100)
assert(Number.isSafeInteger(roundsCount) && roundsCount > 0 && roundsCount <= 1000)
const slow = []
let phase, index
const execute = db.execute.bind(db)
db.execute = async (stmt, ...rest) => {
  if (!sample || !/^(UPDATE|INSERT).*execution_governance/.test(stmt.sql ?? '')) return execute(stmt, ...rest)
  const t = now(), result = await execute(stmt, ...rest)
  const elapsed = now() - t
  sample.dbWrite += elapsed
  if (elapsed > 5) slow.push({ phase, index, elapsed, intent: stmt.sql.includes('intent=?'), walBytes: fs.statSync(file + '-wal').size })
  sample.writes++
  if (typeof stmt.args[1] === 'string') sample.bytes += Buffer.byteLength(stmt.args[1])
  return result
}
function stats(values) {
  const v = values.slice().sort((a,b) => a - b)
  const p = q => v[Math.ceil(q * v.length) - 1]
  return { avg: v.reduce((a,b) => a + b, 0) / v.length, p50: p(.5), p95: p(.95), p99: p(.99) }
}
function summary(rows) {
  return { n: rows.length, writes: rows.reduce((n,r) => n + r.writes, 0), bytes: rows.reduce((n,r) => n + r.bytes, 0),
    metrics: Object.fromEntries(Object.keys(rows[0]).map(k => [k, stats(rows.map(r => r[k]))])) }
}
const row = () => ({ pack: 0, build: 0, serialize: 0, checksum: 0, dbWrite: 0, writes: 0, bytes: 0 })
async function run(mutation) {
  const ctx = { tenantId: 'synthetic', sessionId: 'session', rootRunId: mutation ? 'writes' : 'reads',
    tools: { executionMode: () => mutation ? 'serial' : 'readonly' } }
  const j = await GovernanceJournal.open(ctx, 'advisory', false, db)
  const rounds = [], recovery = []
  phase = mutation ? 'mutation' : 'readonly'
  for (let i = 1; i <= roundsCount; i++) {
    index = i
    const id = String(i), filename = `fixture/file-${id}.txt`, content = `deterministic-${id}`
    const calls = [{ id, name: mutation ? 'write_file' : 'read_file', args: { path: filename, ...(mutation ? { data: content } : {}) } }]
    const results = [{ success: true, status: 'succeeded', output: JSON.stringify({ path: filename, sha256: sha(content), ...(mutation ? {} : { content }) }) }]
    sample = row()
    const start = now()
    if (mutation) await j.begin(calls)
    sample.dispatchWait = mutation ? now() - start : 0
    const observed = j.tracker.observeBatch({ calls, results, phase: 'settled', revision: 0, runId: j.logicalId,
      decisionRoundId: id, batchId: id, persistence: 'confirmed' })
    assert.notEqual(observed.kind, 'duplicate')
    j.governor.observe(observed.observation)
    j.failures.recordBatch(calls, results); j.reads.recordIteration(calls, results)
    j.round = i
    const saveStart = now()
    await j.save()
    sample.saveWait = now() - saveStart
    sample.checkpointWait = sample.dispatchWait + sample.saveWait
    rounds.push(sample); sample = undefined
  }
  // Reopen the same final state, not each intermediate state. Revision claim writes are separate.
  phase += '-restore'
  for (let i = 0; i < 100; i++) {
    index = i + 1
    sample = row()
    const t = now(), resumed = await GovernanceJournal.open(ctx, 'advisory', true, db)
    sample.recovery = now() - t
    assert.equal(resumed.round, roundsCount)
    recovery.push(sample); sample = undefined
  }
  return { run: summary(rounds), resume: summary(recovery), rounds, recovery }
}
try {
  await db.execute('PRAGMA journal_mode=WAL')
  const pragma = async key => Object.values((await db.execute(`PRAGMA ${key}`)).rows[0])[0]
  await db.execute(`PRAGMA wal_autocheckpoint=${threshold}`)
  const result = { plainControl: process.env.R06_PLAIN === '1', threshold: await pragma('wal_autocheckpoint'), slow, sourceSha256: sha(raw), node: process.version, platform: process.platform,
    journalMode: await pragma('journal_mode'), synchronous: await pragma('synchronous'),
    units: 'ms except writes (count), bytes (UTF-8 payload + intent, not disk/WAL); nearest-rank percentiles',
    readonly: await run(false), mutation: await run(true) }
  const start = now()
  const receipt = await db.execute('PRAGMA wal_checkpoint(PASSIVE)')
  result.drain = { ms: now() - start, ...receipt.rows[0] }
  const output = path.join(dir, 'baseline.json')
  fs.writeFileSync(output, JSON.stringify(result, null, 2))
  console.log(output)
  for (const k of ['readonly', 'mutation']) {
    const { run, resume } = result[k]
    console.log(k, run.writes, run.bytes, 'resume', resume.writes, resume.bytes)
    console.table({ ...run.metrics, recovery: resume.metrics.recovery })
  }
} finally {
  assert.equal((await db.closeWithReceipt()).healthy, true)
  for (const tmp of [copy, file, file + '-wal', file + '-shm']) fs.rmSync(tmp, { force: true })
}
