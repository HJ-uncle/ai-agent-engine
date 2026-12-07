import type { AudioMediaConfig, MediaOperation, MediaProtocol, VideoMediaConfig } from '../media-models.js'

export type MediaJobKind = 'video' | 'audio'

export type MediaJobStatus =
  | 'queued'
  | 'submitting'
  | 'polling'
  | 'downloading'
  | 'succeeded'
  | 'failed'
  | 'cancel_requested'
  | 'cancelled'
  | 'needs_reconcile'

export const TERMINAL_MEDIA_JOB_STATUSES = new Set<MediaJobStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'needs_reconcile',
])

export function isTerminalMediaJobStatus(status: MediaJobStatus): boolean {
  return TERMINAL_MEDIA_JOB_STATUSES.has(status)
}

export interface MediaJobInputBinding {
  port: 'first_frame' | 'last_frame' | 'audio_source'
  assetId: string
  sha256: string
  mimeType: string
  name: string
}

export interface FrozenMediaJobSnapshot {
  modelRecordId: string
  modelId: string
  provider: string
  modelUpdatedAt: number
  baseUrl: string
  protocol: MediaProtocol
  operation: MediaOperation
  prompt?: string
  params: Record<string, unknown>
  inputs: MediaJobInputBinding[]
  graphRevision?: number
  nodeId?: string
}

export interface MediaJobUpstreamState {
  requestId?: string
  statusUrl?: string
  responseUrl?: string
  cancelUrl?: string
  lastUpstreamStatus?: string
  outputUrl?: string
  billingNote?: string
}

export interface MediaJobAttempt {
  attemptNo: number
  startedAt: number
  finishedAt?: number
  phase: 'submit' | 'poll' | 'download' | 'cancel'
  status: 'running' | 'ok' | 'failed'
  upstreamStatus?: string
  errorCode?: string
  errorMessage?: string
}

export interface TranscriptSegment {
  id: number
  startSec: number
  endSec: number
  text: string
}

export interface MediaJobRecord {
  jobId: string
  tenantId: string
  sessionId: string
  kind: MediaJobKind
  operation: MediaOperation
  status: MediaJobStatus
  idempotencyKey: string
  requestDigest: string
  snapshot: FrozenMediaJobSnapshot
  upstream: MediaJobUpstreamState
  outputAssetId?: string
  outputText?: string
  outputSegments?: TranscriptSegment[]
  outputSubtitles?: string
  errorCode?: string
  errorMessage?: string
  attempts: MediaJobAttempt[]
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

export interface ReconcileMediaJobInput {
  action: 'resume_with_request_id' | 'mark_failed' | 'mark_cancelled'
  requestId?: string
  note?: string
}

export interface SubmitMediaJobInput {
  tenantId: string
  sessionId: string
  modelRecordId: string
  operation?: MediaOperation
  idempotencyKey: string
  prompt?: string
  /** Named asset inputs bound to this session. */
  inputs?: Array<{
    port: 'first_frame' | 'last_frame' | 'audio_source'
    assetId: string
  }>
  params?: (Partial<VideoMediaConfig> | Partial<AudioMediaConfig>) & {
    seed?: number
    lyrics?: string
  }
  graphRevision?: number
  nodeId?: string
}

export class MediaJobError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message)
    this.name = 'MediaJobError'
  }
}
