import { fork } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

type Backend = 'sqlite' | 'jsonl'
import type { journalBenchmark } from './visual-journal-benchmark.js'
type Sample = { readMs: number; materializedBytes: number; messages: number; childMaxRssKiB: number; sampledHeapBytes: number; sampledExternalBytes: number }
const entry = fileURLToPath(import.meta.url)
const root = path.resolve(path.dirname(entry), '../../../../.e2e-tmp/visual-history')

/** A fresh process isolates the engine's singleton SQLite client, history caches and data paths. */
export async function historySample(backend: Backend, count: number): Promise<Sample> {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Expected a non-negative image count')
  return isolated<Sample>(backend, String(count))
}

export function journalSample(backend: Backend) {
  return isolated<Awaited<ReturnType<typeof journalBenchmark>>>(backend, 'journal')
}

// Reopen one synthetic fixture serially, never reusing a reader process or heap.
export async function historyReopens(backend: Backend) {
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(path.join(root, `${backend}-reopen-`))
  try {
    await isolated<Sample>(backend, '100', dir)
    await isolated<Sample>(backend, 'reopen', dir)
    const rows: Sample[] = []
    for (let i = 0; i < 20; i++) rows.push(await isolated<Sample>(backend, 'reopen', dir))
    return rows
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}

async function isolated<T>(backend: Backend, scenario: string, sharedDir?: string): Promise<T> {
  if (backend !== 'sqlite' && backend !== 'jsonl') throw new TypeError('Unknown history backend')
  await mkdir(root, { recursive: true })
  const dir = sharedDir ?? await mkdtemp(path.join(root, `${backend}-`))
  const db = path.join(dir, 'synthetic.db')
  try {
    return await new Promise<T>((resolve, reject) => {
      const child = fork(entry, [backend, scenario], {
        cwd: dir, execArgv: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, TMPDIR: dir,
          DATA_DIR: db, AETHER_HISTORY_DATA_DIR: db, AETHER_ASSOCIATED_DB: db, AETHER_SQLITE_SCHEMA: 'full' },
      })
      let sample: T | undefined
      child.on('message', (result: T) => { sample = result })
      child.once('error', reject)
      child.once('close', code => code === 0 && sample ? resolve(sample) : reject(new Error(`History sample failed (${code})`)))
    })
  } finally {
    if (!sharedDir) await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}

async function measure(backend: Backend, count: number, reopen = false): Promise<Sample> {
  const { initDb, closeDb } = await import('../../sqlite/db.js')
  const History = backend === 'sqlite' ? (await import('../history.js')).SQLiteConversationHistory
    : (await import('../jsonl-history.js')).JSONLConversationHistory
  const { createCanvas } = await import('@napi-rs/canvas')
  const canvas = createCanvas(128, 128)
  const context = canvas.getContext('2d')
  const pixels = context.createImageData(128, 128)
  let seed = 42
  const scope = { tenantId: 'synthetic', sessionId: 'visual-history' }
  try {
    let sampledHeapBytes = 0, sampledExternalBytes = 0
    const snapshot = () => {
      const usage = process.memoryUsage()
      sampledHeapBytes = Math.max(sampledHeapBytes, usage.heapUsed)
      sampledExternalBytes = Math.max(sampledExternalBytes, usage.external)
    }
    await initDb()
    snapshot()
    const writer = new History()
    for (let i = 0; !reopen && i < count; i++) {
      // Deterministic distinct PNGs, not a compressible repeated placeholder.
      for (let j = 0; j < pixels.data.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        pixels.data[j] = j % 4 === 3 ? 255 : seed >>> 24
      }
      context.putImageData(pixels, 0, 0)
      await writer.append({ id: `image-${i}`, role: 'user', content: `合成图 ${i}`,
        modelInputContent: [{ type: 'image_url', image_url: { url: canvas.toDataURL('image/png') } }] }, scope)
    }
    // Match ordinary requestHistory before image projection. A new reader avoids the writer's JSONL cache.
    const reader = new History()
    snapshot()
    const start = performance.now()
    const messages = await reader.getFullHistory(scope)
    const readMs = performance.now() - start
    snapshot()
    if (messages.length !== count) throw Error('Incomplete history fixture')
    // UTF-8 serialized return value, NOT disk I/O, heap usage or provider request size.
    const materializedBytes = Buffer.byteLength(JSON.stringify(messages))
    snapshot()
    return { readMs, materializedBytes, messages: messages.length,
      childMaxRssKiB: process.resourceUsage().maxRSS, sampledHeapBytes, sampledExternalBytes }
  } finally {
    await closeDb()
  }
}

if (process.send && process.argv[1] === entry && path.dirname(process.cwd()) === root
  && process.env.AETHER_ASSOCIATED_DB === path.join(process.cwd(), 'synthetic.db')) {
  const backend = process.argv[2] as Backend
  process.send(process.argv[3] === 'journal'
    ? await (await import('./visual-journal-benchmark.js')).journalBenchmark(backend)
    : process.argv[3] === 'reopen' ? await measure(backend, 100, true)
    : await measure(backend, Number(process.argv[3])))
}
