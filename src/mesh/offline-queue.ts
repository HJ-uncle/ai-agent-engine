import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveGlobalDir } from '../portability/storage-paths.js'
import type { OfflineQueueTask, OfflineQueueTaskType } from './types.js'

const BASE_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 5 * 60_000

/**
 * Persistent store-and-forward queue (`~/.aether/mesh-queue.json`) for offline IoT/mobile peers.
 * Automatically retries with exponential backoff and drains immediately when a target peer comes online.
 */
export class OfflineQueueStore {
  private readonly queuePath: string

  constructor(globalDirOverride?: string) {
    const dir = globalDirOverride ? path.resolve(globalDirOverride) : resolveGlobalDir()
    this.queuePath = path.join(dir, 'mesh-queue.json')
  }

  private readAll(): OfflineQueueTask[] {
    try {
      if (!fs.existsSync(this.queuePath)) return []
      const parsed = JSON.parse(fs.readFileSync(this.queuePath, 'utf8')) as { tasks?: OfflineQueueTask[] }
      return Array.isArray(parsed.tasks) ? parsed.tasks : []
    } catch {
      return []
    }
  }

  private writeAll(tasks: OfflineQueueTask[]): void {
    const dir = path.dirname(this.queuePath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.queuePath}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.queuePath)
  }

  enqueue(input: {
    type: OfflineQueueTaskType
    peerNodeId: string
    peerDisplayName: string
    payload: Record<string, unknown>
    maxAttempts?: number
    lastError?: string
  }): OfflineQueueTask {
    const now = Date.now()
    const task: OfflineQueueTask = {
      taskId: `mq_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      type: input.type,
      peerNodeId: input.peerNodeId,
      peerDisplayName: input.peerDisplayName,
      payload: input.payload,
      status: 'pending',
      attempts: 0,
      maxAttempts: Math.max(1, Math.min(20, Math.trunc(input.maxAttempts ?? 6))),
      createdAt: now,
      updatedAt: now,
      nextRetryAt: now,
      lastError: input.lastError,
    }
    const tasks = this.readAll()
    tasks.push(task)
    this.writeAll(tasks.slice(-200))
    return task
  }

  list(filter?: { peerNodeId?: string; onlyPending?: boolean }): OfflineQueueTask[] {
    let tasks = this.readAll()
    if (filter?.peerNodeId) {
      tasks = tasks.filter(t => t.peerNodeId === filter.peerNodeId)
    }
    if (filter?.onlyPending) {
      tasks = tasks.filter(t => t.status === 'pending' || t.status === 'retrying')
    }
    return tasks.sort((a, b) => b.createdAt - a.createdAt)
  }

  countPending(): number {
    return this.readAll().filter(t => t.status === 'pending' || t.status === 'retrying').length
  }

  markDelivered(taskId: string): OfflineQueueTask | null {
    const tasks = this.readAll()
    const idx = tasks.findIndex(t => t.taskId === taskId)
    if (idx < 0) return null
    tasks[idx] = {
      ...tasks[idx],
      status: 'delivered',
      attempts: tasks[idx].attempts + 1,
      updatedAt: Date.now(),
      lastError: undefined,
    }
    this.writeAll(tasks)
    return tasks[idx]
  }

  markAttemptFailed(taskId: string, errorMessage: string): OfflineQueueTask | null {
    const tasks = this.readAll()
    const idx = tasks.findIndex(t => t.taskId === taskId)
    if (idx < 0) return null
    const now = Date.now()
    const attempts = tasks[idx].attempts + 1
    const exhausted = attempts >= tasks[idx].maxAttempts
    const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, attempts - 1))
    tasks[idx] = {
      ...tasks[idx],
      attempts,
      status: exhausted ? 'failed' : 'retrying',
      updatedAt: now,
      nextRetryAt: exhausted ? now : now + backoff,
      lastError: errorMessage,
    }
    this.writeAll(tasks)
    return tasks[idx]
  }

  cancel(taskId: string): boolean {
    const tasks = this.readAll()
    const idx = tasks.findIndex(t => t.taskId === taskId)
    if (idx < 0) return false
    tasks[idx] = { ...tasks[idx], status: 'cancelled', updatedAt: Date.now() }
    this.writeAll(tasks)
    return true
  }

  remove(taskId: string): boolean {
    const tasks = this.readAll()
    const next = tasks.filter(t => t.taskId !== taskId)
    if (next.length === tasks.length) return false
    this.writeAll(next)
    return true
  }

  /** Drain due tasks (optionally scoped to a specific peer or forcing immediate retry). */
  async drain(
    executor: (task: OfflineQueueTask) => Promise<void>,
    options: { peerNodeId?: string; forceImmediate?: boolean } = {},
  ): Promise<{ attempted: number; delivered: number; failed: number }> {
    const now = Date.now()
    const due = this.list({ peerNodeId: options.peerNodeId, onlyPending: true })
      .filter(t => options.forceImmediate || t.nextRetryAt <= now)
      .reverse() // FIFO order

    let attempted = 0
    let delivered = 0
    let failed = 0
    for (const task of due) {
      attempted += 1
      try {
        await executor(task)
        this.markDelivered(task.taskId)
        delivered += 1
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        this.markAttemptFailed(task.taskId, msg)
        failed += 1
      }
    }
    return { attempted, delivered, failed }
  }
}
