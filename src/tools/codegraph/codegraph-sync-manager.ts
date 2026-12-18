import { graphEnabled, knownGraphDisabled, saveGraphEnabled } from './codegraph-preference.js'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { projectDataPath } from '../../core/project-storage.js'
import { loadWatcher, syncGraph } from './codegraph-sync.js'

type Watcher = InstanceType<Awaited<ReturnType<typeof loadWatcher>>> & {
  getPendingFiles?(): unknown[]
}
const graphs = new Map<string, Graph>()
const leases = new Map<string, { graph: Graph; timer: NodeJS.Timeout }>()

function key(root: string) {
  const path = resolve(root)
  return process.platform === 'win32' ? path.toLowerCase() : path
}

class Graph {
  idleOwner?: string
  accepting = false
  ready = false
  owners = 0
  pauses = 0
  watcher?: Watcher
  timer?: NodeJS.Timeout
  tail = Promise.resolve()
  fileBatches = 0
  queued = 0
  syncing = false
  lastSyncAt?: number
  error?: string
  failures = 0
  generation = 0

  constructor(readonly root: string) {}

  get active() { return this.owners > 0 && !this.pauses }

  get pending() {
    if (this.queued) return true
    if (!this.active) return false
    if (!this.accepting) return !!this.timer || !this.error || !!this.watcher
    return !!this.watcher?.getPendingFiles?.().length
  }

  get watching() {
    return !!(this.ready && this.watcher?.isActive() && !this.watcher.isDegraded())
  }

  indexed() {
    try {
      return statSync(projectDataPath(this.root, 'codegraph.db'), { throwIfNoEntry: false })?.isFile() === true
    } catch {
      return false
    }
  }

  activate() {
    this.idleOwner = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    this.failures = 0
    this.schedule(350)
  }

  retry(reason: string) {
    this.error = reason
    this.stop()
    if (!this.active) this.release()
    else if (this.failures < 3) this.schedule(2000 * 2 ** this.failures++)
  }

  // Keep the SDK's pending-file retry semantics while serializing event and scan writes.
  enqueue(paths?: string[], manual = false) {
    this.queued++
    const generation = this.generation
    const work = this.tail.then(async () => {
      this.queued--
      if (!manual && (generation !== this.generation || !this.active || !this.accepting || !graphEnabled(this.root))) return { filesChanged: 0, durationMs: 0 }
      this.syncing = true
      try {
        if (!this.indexed()) throw new Error('Codegraph index missing')
        const result = await syncGraph(this.root, paths)
        this.lastSyncAt = Date.now()
        if (!manual && generation === this.generation) {
          this.error = undefined
          this.failures = 0
        }
        return result
      } catch (error) {
        if (!manual && generation === this.generation) this.error = String(error)
        throw error
      } finally {
        this.syncing = false
      }
    })
    this.tail = work.then(() => {}, () => {})
    return work
  }

  schedule(delay = 0) {
    if (!this.active || this.timer) return
    const generation = this.generation
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.reconcile(generation)
    }, delay).unref()
  }

  async reconcile(generation: number) {
    try {
      if (!this.indexed()) {
        this.error = '代码图尚未初始化'
        this.stop()
        return
      }
      if (!this.watcher) {
        const FileWatcher = await loadWatcher()
        if (generation !== this.generation) return
        const watcher = new FileWatcher(this.root, paths => {
          if (!this.accepting || !this.active || !this.watching || generation !== this.generation) {
            return Promise.resolve({ filesChanged: 0, durationMs: 0 })
          }
          if (!paths?.length) return this.enqueue(paths)
          this.fileBatches++
          return this.enqueue(paths).finally(() => { this.fileBatches-- })
        }, {
          debounceMs: 500,
          onDegraded: (reason: string) => {
            if (generation !== this.generation) return
            this.retry(reason)
          },
        })
        this.watcher = watcher
        if (!watcher.start()) throw new Error('Codegraph watcher unavailable')
        if (generation !== this.generation) return
        await watcher.waitUntilReady(5000)
        if (generation !== this.generation) return
        this.ready = true
      }
      // Install first so saves during the initial catch-up cannot fall into a gap.
      if (generation !== this.generation) return
      if (!this.watching) throw new Error('Codegraph watcher inactive')
      this.accepting = true
      await this.enqueue()
    } catch (error) {
      if (generation !== this.generation) return
      this.retry(String(error))
    }
  }

  stop() {
    this.idleOwner = undefined
    this.accepting = false
    this.ready = false
    this.generation++
    clearTimeout(this.timer)
    this.timer = undefined
    this.watcher?.stop()
    this.watcher = undefined
  }

  release(switchingOwner?: string) {
    if (this.active) return
    if (switchingOwner && this.watching && !this.pauses) {
      this.accepting = false
      this.idleOwner = switchingOwner
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.release(), 5000).unref()
      return
    }
    this.stop()
    // A rapid switch back must reuse the queue until the old write drains.
    const generation = this.generation
    const tail = this.tail
    void tail.then(() => {
      if (tail === this.tail && !this.owners && !this.pauses && generation === this.generation && graphs.get(key(this.root)) === this) {
        graphs.delete(key(this.root))
      }
    })
  }
}

function getGraph(root: string) {
  const id = key(root)
  let graph = graphs.get(id)
  if (!graph) graphs.set(id, graph = new Graph(resolve(root)))
  return graph
}

export function activateGraph(root: string, owner: string): boolean {
  const old = leases.get(owner)
  const target = root ? getGraph(root) : undefined
  const eligible = target && graphEnabled(root) && (target.pauses || target.indexed())
  if (old && old.graph === target && eligible) {
    old.timer.refresh()
    return true
  }
  // Keep at most one warm watcher per switching owner, never after explicit detach.
  for (const graph of graphs.values()) {
    if (graph.idleOwner === owner && (graph !== target || !eligible)) graph.release()
  }
  if (old) {
    leases.delete(owner)
    clearTimeout(old.timer)
    old.graph.owners--
    old.graph.release(root && target !== old.graph ? owner : undefined)
  }
  if (!target || !eligible) {
    target?.release()
    return false
  }
  const graph = target
  leases.set(owner, { graph, timer: setTimeout(() => activateGraph('', owner), 90_000).unref() })
  if (++graph.owners === 1) graph.activate()
  return true
}

export async function setGraphEnabled(root: string, enabled: boolean): Promise<void> {
  saveGraphEnabled(root, enabled)
  const graph = graphs.get(key(root))
  if (!graph || (enabled && !graph.error)) return
  // A retry also releases stale leases so the next activation starts a fresh watcher.
  for (const [owner, lease] of leases) {
    if (lease.graph !== graph) continue
    clearTimeout(lease.timer)
    leases.delete(owner)
  }
  graph.owners = 0
  graph.release()
  await graph.tail
}

export async function syncGraphNow(root: string): Promise<{ filesChanged: number; durationMs: number }> {
  if (!root) throw new Error('缺少项目目录')
  const graph = getGraph(root)
  if (graph.pauses) throw new Error('代码图正在重建，请稍后再试')
  try {
    return await graph.enqueue(undefined, true)
  } finally {
    if (!graph.owners && !graph.idleOwner && !graph.pauses) graph.release()
  }
}

export async function suspendGraph(root: string): Promise<() => void> {
  const graph = getGraph(root)
  graph.pauses++
  graph.stop()
  await graph.tail
  let resumed = false
  return () => {
    if (resumed) return
    resumed = true
    graph.pauses--
    if (graph.active) graph.activate()
    else graph.release()
  }
}

export async function shutdownGraphs(): Promise<void> {
  for (const lease of leases.values()) clearTimeout(lease.timer)
  leases.clear()
  const pending = Array.from(graphs.values(), graph => {
    graph.owners = 0
    graph.release()
    return graph.tail
  })
  await Promise.all(pending)
}

// Query hot path: never probe the filesystem or trigger a sync.
export function graphFreshnessReason(root: string): 'pending' | 'error' | 'disabled' | undefined {
  if (!root) return
  if (knownGraphDisabled(root)) return 'disabled'
  const graph = graphs.get(key(root))
  if (!graph?.active) return
  if (graph.error || graph.watcher?.isDegraded()) return 'error'
  if (graph.fileBatches || graph.watcher?.getPendingFiles?.().length) return 'pending'
}

export function graphSyncStatus(root: string) {
  const graph = root ? graphs.get(key(root)) : undefined
  return {
    enabled: graphEnabled(root),
    pending: graph?.pending ?? false,
    watching: !!graph?.watching,
    syncing: !!graph?.syncing,
    suspended: !!graph?.pauses,
    owners: graph?.owners ?? 0,
    lastSyncAt: graph?.lastSyncAt,
    error: graph?.error,
  }
}
