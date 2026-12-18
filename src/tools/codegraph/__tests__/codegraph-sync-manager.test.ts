import fs from 'node:fs'
import { createRequire } from 'node:module'
import { loadCodeGraph } from '../codegraph-module.js'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as sdk from '../codegraph-sync.js'
import { activateGraph, graphFreshnessReason, graphSyncStatus, setGraphEnabled, shutdownGraphs, suspendGraph, syncGraphNow } from '../codegraph-sync-manager.js'

let root: string
const result = { filesChanged: 1, durationMs: 1 }
function index() {
  fs.mkdirSync(path.join(root, '.ae'))
  fs.writeFileSync(path.join(root, '.ae/codegraph.db'), '')
}
beforeEach(() => {
  const base = path.resolve('.e2e-tmp/graph-manager')
  fs.mkdirSync(base, { recursive: true })
  root = fs.mkdtempSync(path.join(base, 'workspace-'))
})
afterEach(async () => {
  await shutdownGraphs()
  vi.useRealTimers()
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

it('persists watched edits to SQLite and stops syncing after release', async () => {
  const file = path.join(root, 'live.ts')
  const save = (name: string) => fs.writeFileSync(file, `export function ${name}() { return 42 }\n`)
  save('initialSymbol')
  const cg = await loadCodeGraph()
  const graph = await cg.init(root, { index: true })
  graph.close()
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (file: string, options: { readOnly: true }) => {
      prepare(sql: string): { all(): Array<{ name: string }> }
      close(): void
    }
  }
  const names = () => {
    const db = new DatabaseSync(path.join(root, '.ae/codegraph.db'), { readOnly: true })
    try { return db.prepare('SELECT name FROM nodes').all().map(row => row.name) }
    finally { db.close() }
  }
  expect(names()).toContain('initialSymbol')
  activateGraph(root, 'live')
  await vi.waitFor(() => expect(graphSyncStatus(root).lastSyncAt).toBeDefined(), { timeout: 8000 })
  const baseline = graphSyncStatus(root).lastSyncAt!
  save('updatedSymbolFromWatcher')
  await vi.waitFor(() => expect(graphFreshnessReason(root)).toBe('pending'), { timeout: 3000 })
  await vi.waitFor(() => expect(names()).toContain('updatedSymbolFromWatcher'), { timeout: 8000 })
  expect(names()).not.toContain('initialSymbol')
  await vi.waitFor(() => {
    const status = graphSyncStatus(root)
    expect(status.lastSyncAt).toBeGreaterThan(baseline)
    expect(status).toMatchObject({ watching: true, syncing: false, error: undefined })
  }, { timeout: 8000 })
  expect(graphFreshnessReason(root)).toBeUndefined()
  await setGraphEnabled(root, false)
  expect(graphFreshnessReason(root)).toBe('disabled')
  expect(activateGraph(root, 'live')).toBe(false)
  expect(graphSyncStatus(root)).toMatchObject({ watching: false, owners: 0 })
  save('afterRelease')
  await new Promise(resolve => setTimeout(resolve, 1000))
  expect(names()).toContain('updatedSymbolFromWatcher')
  expect(names()).not.toContain('afterRelease')
  expect((await syncGraphNow(root)).filesChanged).toBeGreaterThan(0)
  expect(names()).toContain('afterRelease')
  const resume = await suspendGraph(root)
  await expect(syncGraphNow(root)).rejects.toThrow('重建')
  const rebuilt = await cg.recreate(root)
  rebuilt.close()
  resume()
  await shutdownGraphs()
  expect(graphSyncStatus(root)).toMatchObject({ enabled: false, pending: false })
  await setGraphEnabled(root, true)
  expect(graphFreshnessReason(root)).toBeUndefined()
  expect(graphSyncStatus(root)).toMatchObject({ enabled: true, owners: 0 })
}, 30000)

it('only uses confirmed preference observations, without querying disk on the hot path', () => {
  const marker = path.join(root, '.ae/codegraph-auto-sync.disabled')
  fs.mkdirSync(path.dirname(marker))
  fs.writeFileSync(marker, '')
  expect(graphFreshnessReason(root)).toBeUndefined()
  expect(graphSyncStatus(root).enabled).toBe(false)
  fs.unlinkSync(marker)
  expect(graphFreshnessReason(root)).toBe('disabled')
  expect(graphSyncStatus(root).enabled).toBe(true)
  expect(graphFreshnessReason(root)).toBeUndefined()
  const invalid = root + '\\0'
  graphSyncStatus(invalid)
  expect(graphFreshnessReason(invalid)).toBeUndefined()
})

it('shares a real SDK watcher, catches up after indexing and debounces saves', async () => {
  const sync = vi.spyOn(sdk, 'syncGraph').mockResolvedValue(result)
  expect(activateGraph(root, 'one')).toBe(false)
  expect(graphSyncStatus(root)).toMatchObject({ watching: false, owners: 0 })
  const resume = await suspendGraph(root)
  expect(activateGraph(root, 'one')).toBe(true)
  expect(activateGraph(root, 'two')).toBe(true)
  expect(graphSyncStatus(root)).toMatchObject({ watching: false, owners: 2 })
  index()
  resume()
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1), { timeout: 5000 })
  activateGraph(path.dirname(root), 'one')
  expect(graphSyncStatus(root).owners).toBe(1)
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, 'save.ts'), `export const n = ${i}`)
  await vi.waitFor(() => expect(sync).toHaveBeenCalledWith(root, ['save.ts']), { timeout: 4000 })
  expect(sync).toHaveBeenCalledTimes(2)
  activateGraph('', 'two')
  expect(graphSyncStatus(root).watching).toBe(false)
}, 12000)

it('delays startup, reuses a warm watcher without ownerless writes and bounds retries', async () => {
  index()
  vi.useFakeTimers()
  const sync = vi.spyOn(sdk, 'syncGraph').mockResolvedValue(result)
  let emit!: (paths?: string[]) => Promise<typeof result>
  let ready!: () => void
  const stop = vi.fn()
  const load = vi.spyOn(sdk, 'loadWatcher').mockResolvedValue(class {
    constructor(_root: string, callback: typeof emit) { emit = callback }
    start() { return true }
    stop = stop
    isActive() { return true }
    isDegraded() { return false }
    waitUntilReady() { return new Promise<void>(resolve => { ready = resolve }) }
  })
  expect(activateGraph(root, 'one')).toBe(true)
  await vi.advanceTimersByTimeAsync(300)
  expect(graphFreshnessReason(root)).toBeUndefined()
  expect(load).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(100)
  expect(graphSyncStatus(root).watching).toBe(false)
  expect(sync).not.toHaveBeenCalled()
  ready()
  await vi.advanceTimersByTimeAsync(1)
  expect(sync).toHaveBeenCalledTimes(1)
  expect(activateGraph(path.dirname(root), 'one')).toBe(false)
  await emit(['idle.ts'])
  expect(sync).toHaveBeenCalledTimes(1)
  expect(stop).not.toHaveBeenCalled()
  activateGraph(root, 'one')
  await vi.advanceTimersByTimeAsync(400)
  expect(load).toHaveBeenCalledTimes(1)
  expect(sync).toHaveBeenCalledTimes(2)
  activateGraph(path.dirname(root), 'one')
  await vi.advanceTimersByTimeAsync(5001)
  expect(stop).toHaveBeenCalledTimes(1)
  load.mockRejectedValue(new Error('permanent'))
  activateGraph(root, 'one')
  await vi.advanceTimersByTimeAsync(60000)
  expect(load).toHaveBeenCalledTimes(5)
  expect(graphSyncStatus(root)).toMatchObject({ pending: false, error: expect.stringContaining('permanent') })
  await syncGraphNow(root)
  expect(graphSyncStatus(root).error).toContain('permanent')
  await setGraphEnabled(root, true)
  expect(activateGraph(root, 'one')).toBe(true)
  expect(graphSyncStatus(root).pending).toBe(true)
})

it('drains writes, retries failures, avoids periodic scans and expires leases', async () => {
  index()
  const Watcher = await sdk.loadWatcher()
  vi.spyOn(sdk, 'loadWatcher').mockResolvedValue(Watcher)
  vi.useFakeTimers()
  let finish!: () => void
  const sync = vi.spyOn(sdk, 'syncGraph').mockResolvedValue(result)
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result) }))
    .mockRejectedValueOnce(new Error('busy'))
  activateGraph(root, 'one')
  await vi.advanceTimersByTimeAsync(351)
  expect(graphFreshnessReason(root)).toBeUndefined()
  const paused = suspendGraph(root)
  expect(graphSyncStatus(root)).toMatchObject({ syncing: true, watching: false })
  finish()
  const resume = await paused
  resume()
  await vi.advanceTimersByTimeAsync(351)
  expect(graphSyncStatus(root).error).toContain('busy')
  expect(graphFreshnessReason(root)).toBe('error')
  await vi.advanceTimersByTimeAsync(2000)
  expect(graphFreshnessReason(root)).toBeUndefined()
  expect(graphSyncStatus(root)).toMatchObject({ watching: true, error: undefined })
  for (let i = 0; i < 10; i++) {
    activateGraph(root, 'one')
    await vi.advanceTimersByTimeAsync(30000)
  }
  expect(sync).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(60000)
  expect(graphSyncStatus(root)).toMatchObject({ watching: false, owners: 0 })
})
