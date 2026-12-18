import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { loadCodeGraph, loadCodeGraphSdk, type CgInstance } from '../codegraph-module.js'
import { loadWatcher, syncGraph } from '../codegraph-sync.js'

function snapshot(graph: CgInstance) {
  try {
    const target = graph.searchNodes('targetFn').find(hit => hit.node.name === 'targetFn')!.node
    return {
      files: graph.getFiles().map(f => f.path).sort(),
      callers: graph.getCallers(target.id).map(hit => hit.node.name).sort(),
      edges: graph.getStats().edgeCount,
    }
  } finally {
    graph.close()
  }
}

it('syncs existing graphs, retries after lock contention and matches fresh cross-file resolution', async () => {
  const dir = path.resolve('.e2e-tmp/codegraph-sync')
  fs.mkdirSync(dir, { recursive: true })
  const root = fs.mkdtempSync(path.join(dir, 'project-'))
  try {
    const sdk = await loadCodeGraph()
    const mod = await loadCodeGraphSdk()
    const exports = Reflect.get(mod, 'FileWatcher') ? mod : Reflect.get(mod, 'default')
    expect(await loadWatcher()).toBe(exports.FileWatcher)
    await expect(syncGraph(root)).rejects.toThrow('尚未初始化')
    expect(sdk.isInitialized(root)).toBe(false)
    fs.writeFileSync(path.join(root, 'lib.ts'), 'export function targetFn() { return 1 }')
    const start = performance.now()
    ;(await sdk.init(root, { index: true })).close()
    const initialMs = performance.now() - start
    const caller = path.join(root, 'caller.ts')
    const write = (name: string) => fs.writeFileSync(caller, `import { targetFn } from './lib'\nexport function ${name}() { return targetFn() }`)
    write('firstCaller')
    const lock = new exports.FileLock(path.join(root, '.ae/codegraph.lock'))
    lock.acquire()
    try {
      await expect(syncGraph(root, ['caller.ts'])).rejects.toBeInstanceOf(exports.LockUnavailableError)
    } finally {
      lock.release()
    }
    for (const name of ['firstCaller', 'changedCaller', '']) {
      if (!name) fs.unlinkSync(caller)
      else if (name === 'changedCaller') write(name)
      const before = performance.now()
      const result = await syncGraph(root, name ? ['caller.ts'] : undefined)
      const elapsedMs = performance.now() - before
      expect(result.filesChanged).toBe(1)
      expect(result.durationMs).toBeGreaterThanOrEqual(0)
      const actual = snapshot(sdk.openSync(root))
      expect(actual.callers).toEqual(name ? ['caller.ts', name] : [])
      const fullStart = performance.now()
      const fresh = await sdk.recreate(root)
      try {
        expect((await fresh.indexAll()).success).toBe(true)
      } catch (error) {
        fresh.close()
        throw error
      }
      const fullMs = performance.now() - fullStart
      expect(actual).toEqual(snapshot(fresh))
      console.info({ name, initialMs, elapsedMs, fullMs, ...result })
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 30000)
