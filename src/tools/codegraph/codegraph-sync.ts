import { loadCodeGraph, loadCodeGraphSdk } from './codegraph-module.js'
import {
  CodeGraphWorkerLockUnavailableError,
  CodeGraphWorkerUnavailableError,
  runCodeGraphSyncWorker,
} from './codegraph-worker.js'

type SyncResult = { filesChanged: number; durationMs: number }
type Watcher = new (
  root: string,
  sync: (paths?: string[]) => Promise<SyncResult>,
  options?: {
    debounceMs?: number
    onSyncComplete?: (result: SyncResult) => void
    onSyncError?: (error: Error) => void
    onDegraded?: (reason: string) => void
  },
) => {
  start(): boolean
  stop(): void
  isActive(): boolean
  isDegraded(): boolean
  waitUntilReady(timeoutMs?: number): Promise<void>
}

async function sdkConstructor<T>(key: 'FileWatcher' | 'LockUnavailableError'): Promise<T> {
  const sdk = await loadCodeGraphSdk()
  const ctor = Reflect.get(sdk, key) ?? Reflect.get(Reflect.get(sdk, 'default') ?? {}, key)
  if (typeof ctor !== 'function') throw new Error(`代码图组件缺少 ${key}`)
  return ctor as T
}

export async function loadWatcher(): Promise<Watcher> {
  return sdkConstructor<Watcher>('FileWatcher')
}

export async function syncGraph(root: string, paths?: string[]): Promise<SyncResult> {
  try {
    return await runCodeGraphSyncWorker(root, paths)
  } catch (error) {
    if (error instanceof CodeGraphWorkerLockUnavailableError) {
      const LockUnavailableError = await sdkConstructor<new () => Error>('LockUnavailableError')
      throw new LockUnavailableError()
    }
    if (!(error instanceof CodeGraphWorkerUnavailableError)) {
      throw error
    }
  }
  const sdk = await loadCodeGraph()
  if (!sdk.isInitialized(root)) throw new Error('代码图尚未初始化')
  const graph = sdk.openSync(root)
  try {
    const result = await graph.sync({ paths })
    // Match SDK watch(): sync returns a sentinel instead of throwing on lock contention.
    if (result.filesChecked === 0 && result.durationMs === 0) {
      const LockUnavailableError = await sdkConstructor<new () => Error>('LockUnavailableError')
      throw new LockUnavailableError()
    }
    return {
      filesChanged: result.filesAdded + result.filesModified + result.filesRemoved,
      durationMs: result.durationMs,
    }
  } finally {
    graph.close()
  }
}
