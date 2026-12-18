// From engine root: node --import tsx benchmarks/visual/waits.ts --save B1.1
import '../../vitest.setup.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { projectionSample, summarize } from '../../src/core/agent-loop/__tests__/visual-baseline.js'
import { historyReopens, journalSample } from '../../src/storage/conversation/__tests__/visual-history-benchmark.js'

const args = process.argv.slice(2)
const label = args[1]
assert(!args.length || (args.length === 2 && args[0] === '--save' && /^B1\.[1-9]\d*$/.test(label)), 'Expected --save B1.<positive integer>')
const root = '.e2e-tmp/visual-baselines'
const output = `${root}/${label}.json`
if (label) assert(!existsSync(output), 'Baseline exists; refusing overwrite')
delete process.env.AETHER_IMAGE_CONTEXT_POLICY
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const digest = (files: string[]) => {
  const h = createHash('sha256')
  for (const file of files) h.update(file).update('\0').update(createHash('sha256').update(readFileSync(file)).digest())
  return h.digest('hex')
}
const harness = digest(['benchmarks/visual/waits.ts', 'src/core/agent-loop/__tests__/visual-baseline.ts',
  'src/storage/conversation/__tests__/visual-history-benchmark.ts', 'src/storage/conversation/__tests__/visual-journal-benchmark.ts'])
const sources = () => digest(git('ls-files', '-co', '--exclude-standard', '-z', '--', 'src').split('\0')
  .filter(p => p.endsWith('.ts') && !p.includes('/__tests__/') && existsSync(p)).sort())
const production = sources()
const metrics = (rows: Record<string, number>[]) => Object.fromEntries(Object.keys(rows[0]).map(key => [key, summarize(rows.map(r => r[key]))]))
async function collect(backend: 'sqlite' | 'jsonl') {
  const { imageBytes, ...cases } = await journalSample(backend)
  const journal = Object.fromEntries(Object.entries(cases).map(([name, batches]) => {
    assert.equal(batches.length, 20)
    const requests = batches.flatMap(b => b.requests)
    assert.equal(requests.length, name === 'concurrent' ? 80 : 20)
    return [name, { batchMs: summarize(batches.map(b => b.batchMs)), ...metrics(requests), raw: batches }]
  }))
  console.error(`${backend}: journal verified; starting isolated history reopens`)
  const raw = await historyReopens(backend)
  assert.equal(raw.length, 20)
  console.error(`${backend}: history verified`)
  assert(raw.every(r => r.messages === 100 && r.childMaxRssKiB > 0 && r.materializedBytes > 0))
  return { imageBytes, journal, history100: { ...metrics(raw), raw } }
}
const result = {
  schema: 2, label: label ?? 'preview', revision: git('rev-parse', 'HEAD'), production, harness,
  timestamp: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
  method: {
    journal: 'Real adaptive VisualJournal attempt/sent/confirm waits, consecutive local awaits; no provider, gateway or network. First visible proxy = attempt + sent, not TTFT. Open and restore verification excluded.',
    batches: 'One discarded warmup per case, then 20 fresh sessions per backend/case. Concurrent = four turns sharing one history/session. Per-request waits include contention, not isolated queue time.',
    history: '20 fresh children sequentially reopen the same synthetic database after one reader warmup; maxRSS KiB per child includes startup, init, read and serialization, not writes. Heap/external bytes sampled at four checkpoints only. readMs excludes fixture and serialization.',
    projection: '50 in-process projections after reference pass, 1x1 repeated synthetic PNG. Not model or gateway latency.',
    percentiles: 'nearest rank',
  },
  projection: { text: projectionSample(0), single: projectionSample(1), repeated100: projectionSample(100) },
  sqlite: await collect('sqlite'), jsonl: await collect('jsonl'),
}
assert.equal(sources(), production, 'Production changed during collection')
if (label) {
  mkdirSync(root, { recursive: true })
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
}
console.log(JSON.stringify(result, (key, value) => key === 'raw' ? undefined : value))
