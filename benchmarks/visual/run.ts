// From engine root: node --import tsx benchmarks/visual/run.ts [--save B1]
import '../../vitest.setup.js'
import { execFileSync } from 'node:child_process'
import { cpus } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { projectionSample, summarize } from '../../src/core/agent-loop/__tests__/visual-baseline.js'
import { preparationSample } from '../../src/core/utils/__tests__/visual-preparation-benchmark.js'
import { historySample } from '../../src/storage/conversation/__tests__/visual-history-benchmark.js'

const args = process.argv.slice(2)
const label = args[1]
if (args.length && (args.length !== 2 || args[0] !== '--save' || !/^B[123]$/.test(label))) throw Error('Expected --save B1, B2 or B3')
delete process.env.AETHER_IMAGE_CONTEXT_POLICY
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const revision = git('rev-parse', 'HEAD')
const dirty = Boolean(git('status', '--porcelain', '--', 'src', 'package-lock.json', 'benchmarks/visual'))
const peaks = { rss: 0, heapUsed: 0, external: 0 }
async function sample(n: number, run: () => Promise<Record<string, number>> | Record<string, number>) {
  await run() // Discard one warmup per scenario, including fixture initialization.
  const samples: Record<string, number[]> = {}
  for (let i = 0; i < n; i++) {
    const row = await run()
    for (const [key, value] of Object.entries(row)) (samples[key] ??= []).push(value)
    const memory = process.memoryUsage()
    for (const key of Object.keys(peaks) as (keyof typeof peaks)[]) peaks[key] = Math.max(peaks[key], memory[key])
  }
  return Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, summarize(values)]))
}
const result = {
  schema: 1, label: label ?? 'preview', revision, dirty, timestamp: new Date().toISOString(),
  node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
  text: projectionSample(0), single: projectionSample(1), repeated100: projectionSample(100),
  preparation: await sample(20, preparationSample),
  sqlite100: await sample(5, () => historySample('sqlite', 100)),
  jsonl100: await sample(5, () => historySample('jsonl', 100)),
  sampledMaxBytes: peaks, processMaxRssKiB: process.resourceUsage().maxRSS,
}
const json = JSON.stringify(result, null, 2) + '\n'
if (label) {
  mkdirSync('.e2e-tmp/visual-baselines', { recursive: true })
  writeFileSync(`.e2e-tmp/visual-baselines/${label}.json`, json, { flag: 'wx' })
}
process.stdout.write(json)
