import type { CronNotification, CronRunStatus, CronTriggerKind } from '../storage/cron/runs.js'

export interface CronRunUpdatedEvent {
  tenantId: string
  runId: string
  jobId: string
  jobName: string
  status: CronRunStatus
  triggerKind: CronTriggerKind
  sessionId: string
  rootRunId?: string
  archivedAt?: number | null
  updatedAt: number
}

export interface CronNotificationCreatedEvent {
  tenantId: string
  notification: CronNotification
  unreadCount: number
}

type RunListener = (event: CronRunUpdatedEvent) => void
type NotificationListener = (event: CronNotificationCreatedEvent) => void

const runListeners = new Set<RunListener>()
const notificationListeners = new Set<NotificationListener>()

export function emitCronRunUpdated(event: CronRunUpdatedEvent): void {
  for (const listener of runListeners) {
    try { listener(event) } catch { /* listener failure must not affect scheduler state */ }
  }
}

export function emitCronNotificationCreated(event: CronNotificationCreatedEvent): void {
  for (const listener of notificationListeners) {
    try { listener(event) } catch { /* listener failure must not affect scheduler state */ }
  }
}

export function onCronRunUpdated(listener: RunListener): () => void {
  runListeners.add(listener)
  return () => { runListeners.delete(listener) }
}

export function onCronNotificationCreated(listener: NotificationListener): () => void {
  notificationListeners.add(listener)
  return () => { notificationListeners.delete(listener) }
}
