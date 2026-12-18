/**
 * Durable, idempotent, crash-recoverable media job manager for video (fal queue)
 * and audio (ElevenLabs speech / OpenAI transcription) jobs.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Client, Row } from '@libsql/client'
import { getDb } from '../../storage/sqlite/db.js'
import { ModelsStore, type ModelForUse } from '../../storage/sqlite/models.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../storage/models/model-gateways.js'
import { checkedMediaConfig, defaultAudioConfig, defaultVideoConfig, type AudioMediaConfig, type VideoMediaConfig } from '../media-models.js'
import { modelKindOf } from '../model-kind.js'
import { SessionMediaAssetStore, sessionMediaAssets } from '../../storage/media-assets/index.js'
import { logger } from '../../observability/index.js'
import {
  buildFalEndpointUrl,
  fetchAndArchiveFalVideoResult,
  pollFalVideoStatus,
  requestFalVideoCancel,
  runElevenLabsSpeechJob,
  runOpenAIAudioTranscriptionJob,
  submitFalVideoJob,
} from './adapters.js'
import { recordModelVerification } from '../../storage/models/verification-state.js'
import {
  isTerminalMediaJobStatus,
  MediaJobError,
  type FrozenMediaJobSnapshot,
  type MediaJobAttempt,
  type MediaJobInputBinding,
  type MediaJobKind,
  type MediaJobRecord,
  type MediaJobStatus,
  type MediaJobUpstreamState,
  type ReconcileMediaJobInput,
  type SubmitMediaJobInput,
  type TranscriptSegment,
} from './types.js'

const schemas = new WeakMap<Client, Promise<void>>()

async function ready(db: Client): Promise<void> {
  let promise = schemas.get(db)
  if (!promise) {
    promise = (async () => {
      await db.batch([
        `CREATE TABLE IF NOT EXISTS media_jobs (
          job_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('video', 'audio')),
          operation TEXT NOT NULL,
          status TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          snapshot TEXT NOT NULL,
          upstream TEXT NOT NULL,
          output_asset_id TEXT,
          output_text TEXT,
          output_segments TEXT,
          output_subtitles TEXT,
          error_code TEXT,
          error_message TEXT,
          attempts TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER,
          UNIQUE(tenant_id, session_id, idempotency_key)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_media_jobs_session ON media_jobs(tenant_id, session_id, created_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_media_jobs_status ON media_jobs(status)`,
      ], 'write')
      for (const ddl of [
        `ALTER TABLE media_jobs ADD COLUMN output_segments TEXT`,
        `ALTER TABLE media_jobs ADD COLUMN output_subtitles TEXT`,
      ]) {
        try { await db.execute(ddl) } catch { /* column already exists */ }
      }
    })()
    schemas.set(db, promise)
    promise.catch(() => { if (schemas.get(db) === promise) schemas.delete(db) })
  }
  await promise
}

function stableDigest(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical)
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map(k => [k, canonical((item as Record<string, unknown>)[k])]),
      )
    }
    return item
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

function rowToJob(row: Row): MediaJobRecord {
  return {
    jobId: String(row['job_id']),
    tenantId: String(row['tenant_id']),
    sessionId: String(row['session_id']),
    kind: String(row['kind']) as MediaJobKind,
    operation: String(row['operation']) as MediaJobRecord['operation'],
    status: String(row['status']) as MediaJobStatus,
    idempotencyKey: String(row['idempotency_key']),
    requestDigest: String(row['request_digest']),
    snapshot: JSON.parse(String(row['snapshot'])) as FrozenMediaJobSnapshot,
    upstream: JSON.parse(String(row['upstream'])) as MediaJobUpstreamState,
    ...(row['output_asset_id'] != null ? { outputAssetId: String(row['output_asset_id']) } : {}),
    ...(row['output_text'] != null ? { outputText: String(row['output_text']) } : {}),
    ...(row['output_segments'] != null ? { outputSegments: JSON.parse(String(row['output_segments'])) as TranscriptSegment[] } : {}),
    ...(row['output_subtitles'] != null ? { outputSubtitles: String(row['output_subtitles']) } : {}),
    ...(row['error_code'] != null ? { errorCode: String(row['error_code']) } : {}),
    ...(row['error_message'] != null ? { errorMessage: String(row['error_message']) } : {}),
    attempts: JSON.parse(String(row['attempts'])) as MediaJobAttempt[],
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    ...(row['finished_at'] != null ? { finishedAt: Number(row['finished_at']) } : {}),
  }
}

export interface MediaJobManagerOptions {
  db?: Client
  assets?: SessionMediaAssetStore
  modelsStore?: ModelsStore
  pollIntervalMs?: number
  maxPollIntervalMs?: number
  maxPollAttempts?: number
  maxConcurrentJobs?: number
}

interface ActiveRunner {
  controller: AbortController
  promise: Promise<void>
}

export class MediaJobManager {
  private readonly active = new Map<string, ActiveRunner>()
  private readonly pendingQueue: string[] = []
  private readonly queuedSet = new Set<string>()
  private readonly waiters = new Map<string, Set<(job: MediaJobRecord) => void>>()
  private shuttingDown = false

  constructor(private readonly options: MediaJobManagerOptions = {}) {}

  hasActivity(): boolean { return !!(this.active.size || this.queuedSet.size || this.shuttingDown) }

  private get db(): Client { return this.options.db ?? getDb() }
  private get assets(): SessionMediaAssetStore { return this.options.assets ?? sessionMediaAssets }
  private get modelsStore(): ModelsStore { return this.options.modelsStore ?? new ModelsStore() }
  private async findModelForUse(modelRecordId: string, tenantId: string): Promise<ModelForUse | null> {
    const manual = await this.modelsStore.getModelById(modelRecordId, tenantId)
    if (manual) return manual
    if (this.options.modelsStore) return null
    const gateways = new ModelGatewayStore()
    const gateway = await gateways.getModelById(modelRecordId, tenantId)
    if (!gateway) return null
    const credential = await resolveModelGatewayCredential(gateways.store, gateway)
    return {
      ...gateway,
      apiKey: credential.apiKey ?? '',
      extraHeaders: credential.extraHeaders,
    }
  }
  private get pollIntervalMs(): number { return this.options.pollIntervalMs ?? 1200 }
  private get maxPollIntervalMs(): number { return this.options.maxPollIntervalMs ?? 8000 }
  private get maxPollAttempts(): number { return this.options.maxPollAttempts ?? 600 }
  private get maxConcurrentJobs(): number { return Math.max(1, this.options.maxConcurrentJobs ?? 4) }

  async initialize(): Promise<void> {
    this.shuttingDown = false
    await ready(this.db)
    const result = await this.db.execute({
      sql: `SELECT * FROM media_jobs WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'needs_reconcile') ORDER BY created_at ASC`,
      args: [],
    })
    for (const row of result.rows) {
      const job = rowToJob(row)
      if (job.status === 'submitting' && !job.upstream.requestId) {
        // Crash during submit without a persisted upstream request_id: NEVER auto-resubmit.
        await this.transition(job, {
          status: 'needs_reconcile',
          errorCode: 'SUBMIT_RECEIPT_LOST',
          errorMessage: '引擎在等待上游提交回执时中断，无法确认供应商是否已接单，已标记为待核对且不会自动重复提交。',
          finishedAt: Date.now(),
        })
        continue
      }
      if (job.status === 'queued' && !job.upstream.requestId) {
        // Restart must NEVER submit new paid requests automatically; only resume polling/downloading for already-accepted jobs.
        await this.transition(job, {
          status: 'failed',
          errorCode: 'INTERRUPTED_BEFORE_SUBMIT',
          errorMessage: '引擎重启前该媒体作业尚未提交给供应商，已停止自动重提，请确认后手动重新发起。',
          finishedAt: Date.now(),
        })
        continue
      }
      this.spawnRunner(job.jobId)
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    this.pendingQueue.length = 0
    this.queuedSet.clear()
    const runners = [...this.active.values()]
    for (const runner of runners) runner.controller.abort()
    await Promise.allSettled(runners.map(r => r.promise))
    this.active.clear()
  }

  async submit(input: SubmitMediaJobInput): Promise<MediaJobRecord> {
    if (this.shuttingDown) {
      throw new MediaJobError('ENGINE_SHUTTING_DOWN', '引擎正在关闭，不再接收新的媒体作业。', 503)
    }
    const idempotencyKey = input.idempotencyKey?.trim()
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw new MediaJobError('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey 必须为 1–200 个字符。', 400)
    }
    if (!input.sessionId?.trim()) {
      throw new MediaJobError('INVALID_SESSION', 'sessionId 不能为空。', 400)
    }

    await ready(this.db)

    // 1. Resolve & freeze model record
    const model = await this.findModelForUse(input.modelRecordId, input.tenantId)
    if (!model) {
      throw new MediaJobError('MODEL_NOT_FOUND', '所选媒体模型不存在或无权访问。', 404)
    }
    if (!model.isEnabled) {
      throw new MediaJobError('MODEL_DISABLED', '所选媒体模型已禁用。', 400)
    }
    const kind = modelKindOf(model)
    if (kind !== 'video' && kind !== 'audio') {
      throw new MediaJobError('INVALID_MODEL_KIND', `模型 ${model.displayName || model.modelId} 不是视频或音频模型。`, 400)
    }

    // 2. Merge & validate mediaConfig strictly on the engine side
    let mergedParams: Record<string, unknown>
    let protocol: FrozenMediaJobSnapshot['protocol']
    let operation: FrozenMediaJobSnapshot['operation']

    if (kind === 'video') {
      const defaults = defaultVideoConfig(model.modelId)
      const stored = (model.mediaConfig ?? {}) as Partial<VideoMediaConfig>
      const override = (input.params ?? {}) as Partial<VideoMediaConfig> & { seed?: number }
      if (input.operation && override.operation && input.operation !== override.operation) {
        throw new MediaJobError('INVALID_OPERATION', '媒体任务类型与本轮操作不一致。', 400)
      }
      const mergedExtra = (stored.extraParams || override.extraParams)
        ? { ...(stored.extraParams ?? {}), ...(override.extraParams ?? {}) }
        : undefined
      const duration = override.duration !== undefined ? override.duration : stored.duration
      const aspectRatio = override.aspectRatio !== undefined ? override.aspectRatio : stored.aspectRatio
      const resolution = override.resolution !== undefined ? override.resolution : stored.resolution
      const generateAudio = override.generateAudio !== undefined ? override.generateAudio : stored.generateAudio
      const seed = override.seed !== undefined ? override.seed : stored.seed
      const rawCandidate: Record<string, unknown> = {
        protocol: stored.protocol ?? defaults.protocol,
        operation: input.operation ?? override.operation ?? stored.operation ?? defaults.operation,
        ...(duration !== undefined && duration !== '' ? { duration } : {}),
        ...(aspectRatio !== undefined && aspectRatio !== '' ? { aspectRatio } : {}),
        ...(resolution !== undefined && resolution !== '' ? { resolution } : {}),
        ...(generateAudio !== undefined ? { generateAudio } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(mergedExtra && Object.keys(mergedExtra).length ? { extraParams: mergedExtra } : {}),
      }
      const validated = checkedMediaConfig(model, rawCandidate) as VideoMediaConfig
      protocol = validated.protocol
      operation = validated.operation
      mergedParams = { ...validated }
    } else {
      const defaults = defaultAudioConfig(model.provider, model.modelId)
      const stored = (model.mediaConfig ?? {}) as Partial<AudioMediaConfig>
      const override = (input.params ?? {}) as Partial<AudioMediaConfig> & { lyrics?: string }
      if (input.operation && override.operation && input.operation !== override.operation) {
        throw new MediaJobError('INVALID_OPERATION', '媒体任务类型与本轮操作不一致。', 400)
      }
      const mergedExtra = (stored.extraParams || override.extraParams)
        ? { ...(stored.extraParams ?? {}), ...(override.extraParams ?? {}) }
        : undefined
      const voiceId = override.voiceId !== undefined ? override.voiceId : stored.voiceId
      const outputFormat = override.outputFormat !== undefined ? override.outputFormat : stored.outputFormat
      const languageCode = override.languageCode !== undefined ? override.languageCode : stored.languageCode
      const speed = override.speed !== undefined ? override.speed : stored.speed
      const responseFormat = override.responseFormat !== undefined ? override.responseFormat : stored.responseFormat
      const timestamps = override.timestamps !== undefined ? override.timestamps : stored.timestamps
      const duration = override.duration !== undefined ? override.duration : stored.duration
      const seed = override.seed !== undefined ? override.seed : stored.seed
      const lyrics = typeof override.lyrics === 'string' && override.lyrics.trim() ? override.lyrics.trim() : undefined
      const rawCandidate: Record<string, unknown> = {
        protocol: stored.protocol ?? defaults.protocol,
        operation: input.operation ?? override.operation ?? stored.operation ?? defaults.operation,
        ...(voiceId !== undefined && voiceId !== '' ? { voiceId } : {}),
        ...(outputFormat !== undefined && outputFormat !== '' ? { outputFormat } : {}),
        ...(languageCode !== undefined && languageCode !== '' ? { languageCode } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(responseFormat !== undefined && responseFormat !== '' ? { responseFormat } : {}),
        ...(timestamps !== undefined ? { timestamps } : {}),
        ...(duration !== undefined && duration !== '' ? { duration } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(mergedExtra && Object.keys(mergedExtra).length ? { extraParams: mergedExtra } : {}),
      }
      const validated = checkedMediaConfig(model, rawCandidate) as AudioMediaConfig
      protocol = validated.protocol
      operation = validated.operation
      mergedParams = {
        ...validated,
        ...(operation === 'text-to-music' && lyrics ? { lyrics } : {}),
      }
    }

    // 3. Validate & freeze session-authorized input assets
    const frozenInputs: MediaJobInputBinding[] = []
    for (const binding of input.inputs ?? []) {
      const { record } = await this.assets.resolveLocalFile(input.tenantId, input.sessionId, binding.assetId)
      if ((binding.port === 'first_frame' || binding.port === 'last_frame') && record.kind !== 'image') {
        throw new MediaJobError('PORT_TYPE_MISMATCH', `端口 ${binding.port} 只接受图像资产。`, 400)
      }
      if (binding.port === 'audio_source' && record.kind !== 'audio') {
        throw new MediaJobError('PORT_TYPE_MISMATCH', 'audio_source 端口只接受音频资产。', 400)
      }
      frozenInputs.push({
        port: binding.port,
        assetId: record.assetId,
        sha256: record.sha256,
        mimeType: record.mimeType,
        name: record.name,
      })
    }

    // Check required inputs before creating a job
    if (operation === 'image-to-video' && !frozenInputs.some(i => i.port === 'first_frame')) {
      throw new MediaJobError('MISSING_INPUT', '图生视频必须连接并指定首帧图像（first_frame）。', 400)
    }
    if (operation === 'first-last-frame-to-video') {
      if (!frozenInputs.some(i => i.port === 'first_frame') || !frozenInputs.some(i => i.port === 'last_frame')) {
        throw new MediaJobError('MISSING_INPUT', '首尾帧视频必须同时指定首帧和尾帧图像。', 400)
      }
    }
    if (operation === 'text-to-video' && !input.prompt?.trim()) {
      throw new MediaJobError('MISSING_PROMPT', '文生视频必须提供提示词。', 400)
    }
    if (operation === 'text-to-speech') {
      if (!input.prompt?.trim()) throw new MediaJobError('MISSING_PROMPT', '配音必须提供文本内容。', 400)
      if (!mergedParams.voiceId) throw new MediaJobError('MISSING_VOICE_ID', '配音必须配置或指定音色 ID（voiceId）。', 400)
      if (typeof mergedParams.speed === 'number' && (mergedParams.speed < 0.7 || mergedParams.speed > 1.2)) {
        throw new MediaJobError('INVALID_SPEECH_SPEED', 'ElevenLabs 配音语速须为 0.7 至 1.2 倍。', 400)
      }
    }
    if (operation === 'text-to-music') {
      const hasLyrics = typeof mergedParams.lyrics === 'string' && Boolean(mergedParams.lyrics.trim())
      if (!input.prompt?.trim() && !hasLyrics) {
        throw new MediaJobError('MISSING_PROMPT', '音乐生成必须提供音乐风格提示词或歌词。', 400)
      }
    }
    if (operation === 'audio-transcription' && !frozenInputs.some(i => i.port === 'audio_source')) {
      throw new MediaJobError('MISSING_INPUT', '音频转写必须绑定输入音轨。', 400)
    }

    const snapshot: FrozenMediaJobSnapshot = {
      modelRecordId: model.id,
      modelId: model.modelId,
      provider: model.provider,
      modelUpdatedAt: model.updatedAt,
      baseUrl: model.baseUrl,
      protocol,
      operation,
      ...(input.prompt?.trim() ? { prompt: input.prompt.trim() } : {}),
      params: mergedParams,
      inputs: frozenInputs,
      ...(input.graphRevision !== undefined ? { graphRevision: input.graphRevision } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    }

    const requestDigest = stableDigest({
      modelRecordId: snapshot.modelRecordId,
      modelId: snapshot.modelId,
      modelUpdatedAt: snapshot.modelUpdatedAt,
      protocol: snapshot.protocol,
      operation: snapshot.operation,
      prompt: snapshot.prompt ?? '',
      params: snapshot.params,
      inputs: snapshot.inputs.map(i => ({ port: i.port, assetId: i.assetId, sha256: i.sha256 })),
    })

    // 4. Idempotency check
    const existing = await this.getByIdempotencyKey(input.tenantId, input.sessionId, idempotencyKey)
    if (existing) {
      if (existing.requestDigest === requestDigest) {
        return existing
      }
      throw new MediaJobError(
        'IDEMPOTENCY_CONFLICT',
        '相同的 idempotencyKey 已被不同参数的媒体作业占用，拒绝重复提交。',
        409,
      )
    }

    const now = Date.now()
    const job: MediaJobRecord = {
      jobId: `mj_${randomUUID().replace(/-/g, '')}`,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      kind,
      operation,
      status: 'queued',
      idempotencyKey,
      requestDigest,
      snapshot,
      upstream: {},
      attempts: [],
      createdAt: now,
      updatedAt: now,
    }

    try {
      await this.db.execute({
        sql: `INSERT INTO media_jobs (
          job_id, tenant_id, session_id, kind, operation, status, idempotency_key, request_digest,
          snapshot, upstream, output_asset_id, output_text, error_code, error_message, attempts,
          created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          job.jobId,
          job.tenantId,
          job.sessionId,
          job.kind,
          job.operation,
          job.status,
          job.idempotencyKey,
          job.requestDigest,
          JSON.stringify(job.snapshot),
          JSON.stringify(job.upstream),
          null,
          null,
          null,
          null,
          JSON.stringify(job.attempts),
          job.createdAt,
          job.updatedAt,
          null,
        ],
      })
    } catch (err: any) {
      // Handle race on UNIQUE(tenant_id, session_id, idempotency_key)
      if (String(err?.message ?? '').includes('UNIQUE')) {
        const raced = await this.getByIdempotencyKey(input.tenantId, input.sessionId, idempotencyKey)
        if (raced) {
          if (raced.requestDigest === requestDigest) return raced
          throw new MediaJobError('IDEMPOTENCY_CONFLICT', '相同的 idempotencyKey 已被不同参数的媒体作业占用。', 409)
        }
      }
      throw err
    }

    logger.info({ jobId: job.jobId, kind: job.kind, operation: job.operation, sessionId: job.sessionId }, 'Media job admitted')
    this.spawnRunner(job.jobId)
    return job
  }

  async getById(tenantId: string, sessionId: string, jobId: string): Promise<MediaJobRecord | null> {
    await ready(this.db)
    const res = await this.db.execute({
      sql: `SELECT * FROM media_jobs WHERE tenant_id = ? AND session_id = ? AND job_id = ?`,
      args: [tenantId, sessionId, jobId],
    })
    return res.rows.length ? rowToJob(res.rows[0]) : null
  }

  private async getByIdRaw(jobId: string): Promise<MediaJobRecord | null> {
    await ready(this.db)
    const res = await this.db.execute({ sql: `SELECT * FROM media_jobs WHERE job_id = ?`, args: [jobId] })
    return res.rows.length ? rowToJob(res.rows[0]) : null
  }

  private async getByIdempotencyKey(tenantId: string, sessionId: string, key: string): Promise<MediaJobRecord | null> {
    await ready(this.db)
    const res = await this.db.execute({
      sql: `SELECT * FROM media_jobs WHERE tenant_id = ? AND session_id = ? AND idempotency_key = ?`,
      args: [tenantId, sessionId, key],
    })
    return res.rows.length ? rowToJob(res.rows[0]) : null
  }

  async listBySession(tenantId: string, sessionId: string): Promise<MediaJobRecord[]> {
    await ready(this.db)
    const res = await this.db.execute({
      sql: `SELECT * FROM media_jobs WHERE tenant_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 200`,
      args: [tenantId, sessionId],
    })
    return res.rows.map(rowToJob)
  }

  async waitForTerminal(tenantId: string, sessionId: string, jobId: string, timeoutMs = 120_000, signal?: AbortSignal): Promise<MediaJobRecord> {
    if (signal?.aborted) {
      throw new MediaJobError('WAIT_ABORTED', '等待媒体作业已取消。', 499)
    }
    let resolved = false
    let cleanup: (() => void) | undefined
    const waiterPromise = new Promise<MediaJobRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup?.()
        reject(new MediaJobError('WAIT_TIMEOUT', '等待媒体作业超时。', 504))
      }, timeoutMs)

      const onAbort = () => {
        cleanup?.()
        reject(new MediaJobError('WAIT_ABORTED', '等待媒体作业已取消。', 499))
      }

      const onDone = (job: MediaJobRecord) => {
        if (!isTerminalMediaJobStatus(job.status)) return
        resolved = true
        cleanup?.()
        resolve(job)
      }

      let set = this.waiters.get(jobId)
      if (!set) {
        set = new Set()
        this.waiters.set(jobId, set)
      }
      set.add(onDone)
      signal?.addEventListener('abort', onAbort, { once: true })
      cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        set?.delete(onDone)
        if (set && !set.size) this.waiters.delete(jobId)
      }
    })

    const current = await this.getById(tenantId, sessionId, jobId)
    if (!current) {
      cleanup?.()
      throw new MediaJobError('JOB_NOT_FOUND', '媒体作业不存在。', 404)
    }
    if (isTerminalMediaJobStatus(current.status) || resolved) {
      cleanup?.()
      return current
    }
    if (signal?.aborted) {
      cleanup?.()
      throw new MediaJobError('WAIT_ABORTED', '等待媒体作业已取消。', 499)
    }
    return waiterPromise
  }

  async cancel(tenantId: string, sessionId: string, jobId: string): Promise<MediaJobRecord> {
    const job = await this.getById(tenantId, sessionId, jobId)
    if (!job) throw new MediaJobError('JOB_NOT_FOUND', '媒体作业不存在。', 404)
    if (isTerminalMediaJobStatus(job.status)) return job

    if (job.status === 'queued') {
      this.removeFromPendingQueue(jobId)
      const runner = this.active.get(jobId)
      runner?.controller.abort()
      return this.transition(job, {
        status: 'cancelled',
        errorCode: 'CANCELLED_BY_USER',
        errorMessage: '作业在提交前已被取消，未向供应商发起请求。',
        finishedAt: Date.now(),
      })
    }

    if (job.status === 'downloading') {
      this.active.get(jobId)?.controller.abort()
      return this.transition(job, {
        status: 'cancelled',
        upstream: {
          ...job.upstream,
          billingNote: '下载阶段已中止本地接收；上游已生成成品，供应商不会因此自动退款。',
        },
        errorCode: 'CANCELLED_BY_USER',
        errorMessage: '已在下载归档阶段取消该作业。',
        finishedAt: Date.now(),
      })
    }

    if (job.snapshot.protocol === 'fal-queue' && job.upstream.requestId) {
      if (job.status === 'cancel_requested') {
        return job
      }
      const updated = await this.transition(job, {
        status: 'cancel_requested',
        upstream: {
          ...job.upstream,
          billingNote: '已向上游发送取消请求；若任务已开始推理，供应商可能无法立即停止或退款。',
        },
      })
      if (isTerminalMediaJobStatus(updated.status)) return updated
      try {
        const model = await this.loadModelForJob(updated)
        const cancelRes = await requestFalVideoCancel({
          snapshot: updated.snapshot,
          upstream: updated.upstream,
          apiKey: model.apiKey,
          extraHeaders: model.extraHeaders,
        })
        if (cancelRes.confirmedCancelled) {
          this.active.get(jobId)?.controller.abort()
          return this.transition(updated, {
            status: 'cancelled',
            upstream: { ...updated.upstream, lastUpstreamStatus: cancelRes.upstreamStatus ?? 'CANCELLED' },
            errorCode: 'CANCELLED_BY_USER',
            errorMessage: `供应商已确认取消该${updated.operation === 'text-to-music' ? '音乐' : '视频'}作业。`,
            finishedAt: Date.now(),
          })
        }
        return this.transition(updated, {
          upstream: { ...updated.upstream, lastUpstreamStatus: cancelRes.upstreamStatus ?? updated.upstream.lastUpstreamStatus },
        })
      } catch (err) {
        logger.warn({ jobId, err: err instanceof Error ? err.message : String(err) }, 'Upstream cancel request did not confirm cancellation')
        return updated
      }
    }

    // Synchronous HTTP job (e.g. ElevenLabs TTS / OpenAI transcription) or submitting in flight
    const runner = this.active.get(jobId)
    runner?.controller.abort()
    if (job.status === 'submitting' && job.snapshot.protocol === 'fal-queue') {
      return this.transition(job, {
        status: 'needs_reconcile',
        errorCode: 'CANCELLED_DURING_SUBMIT',
        errorMessage: '在等待上游提交回执时被中止，无法确认供应商是否已接单，已标为待核对。',
        finishedAt: Date.now(),
      })
    }
    return this.transition(job, {
      status: 'cancelled',
      upstream: {
        ...job.upstream,
        billingNote: '本地已中止连接，但同步接口断开不代表供应商自动退款。',
      },
      errorCode: 'CANCELLED_BY_USER',
      errorMessage: '已中止本地请求（注意：供应商可能已产生本次调用费用）。',
      finishedAt: Date.now(),
    })
  }

  async cancelSession(tenantId: string, sessionId: string): Promise<void> {
    const jobs = await this.listBySession(tenantId, sessionId)
    for (const job of jobs) {
      if (!isTerminalMediaJobStatus(job.status)) {
        await this.cancel(tenantId, sessionId, job.jobId).catch(() => {})
      }
    }
  }

  async reconcile(
    tenantId: string,
    sessionId: string,
    jobId: string,
    input: ReconcileMediaJobInput,
  ): Promise<MediaJobRecord> {
    const job = await this.getById(tenantId, sessionId, jobId)
    if (!job) throw new MediaJobError('JOB_NOT_FOUND', '媒体作业不存在。', 404)
    if (job.status !== 'needs_reconcile') {
      throw new MediaJobError('INVALID_RECONCILE_STATE', `只有处于待核对（needs_reconcile）状态的作业才能执行核对操作，当前状态：${job.status}。`, 400)
    }

    const now = Date.now()
    if (input.action === 'mark_failed' || input.action === 'mark_cancelled') {
      const nextStatus: MediaJobStatus = input.action === 'mark_failed' ? 'failed' : 'cancelled'
      const note = input.note?.trim()
      const nextUpstream: MediaJobUpstreamState = {
        ...job.upstream,
        ...(note ? { billingNote: note } : {}),
      }
      const nextErrorMessage = note || (nextStatus === 'failed' ? '已人工核对并标记为失败。' : '已人工核对并标记为取消。')
      const res = await this.db.execute({
        sql: `UPDATE media_jobs
              SET status = ?, upstream = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = ?
              WHERE job_id = ? AND tenant_id = ? AND session_id = ? AND status = 'needs_reconcile'`,
        args: [
          nextStatus,
          JSON.stringify(nextUpstream),
          nextStatus === 'failed' ? 'RECONCILED_FAILED' : 'RECONCILED_CANCELLED',
          nextErrorMessage,
          now,
          now,
          jobId,
          tenantId,
          sessionId,
        ],
      })
      if (res.rowsAffected === 0) {
        return (await this.getById(tenantId, sessionId, jobId)) ?? job
      }
      const updated = (await this.getById(tenantId, sessionId, jobId))!
      this.notifyWaiters(updated)
      return updated
    }

    if (input.action === 'resume_with_request_id') {
      if (job.snapshot.protocol !== 'fal-queue') {
        throw new MediaJobError('UNSUPPORTED_RECONCILE_ACTION', '只有队列型媒体作业支持补录 request_id 续查。', 400)
      }
      const requestId = input.requestId?.trim()
      if (!requestId || requestId.length > 200 || /[\s/?#]/.test(requestId)) {
        throw new MediaJobError('INVALID_REQUEST_ID', '请提供有效的上游 request_id。', 400)
      }
      const endpointUrl = buildFalEndpointUrl(job.snapshot.baseUrl, job.snapshot.modelId)
      const nextUpstream: MediaJobUpstreamState = {
        ...job.upstream,
        requestId,
        statusUrl: `${endpointUrl}/requests/${encodeURIComponent(requestId)}/status`,
        responseUrl: `${endpointUrl}/requests/${encodeURIComponent(requestId)}`,
        cancelUrl: `${endpointUrl}/requests/${encodeURIComponent(requestId)}/cancel`,
        lastUpstreamStatus: 'RECONCILED_RESUMING',
      }
      const res = await this.db.execute({
        sql: `UPDATE media_jobs
              SET status = 'polling', upstream = ?, error_code = NULL, error_message = NULL, updated_at = ?, finished_at = NULL
              WHERE job_id = ? AND tenant_id = ? AND session_id = ? AND status = 'needs_reconcile'`,
        args: [JSON.stringify(nextUpstream), now, jobId, tenantId, sessionId],
      })
      if (res.rowsAffected === 0) {
        return (await this.getById(tenantId, sessionId, jobId)) ?? job
      }
      const updated = (await this.getById(tenantId, sessionId, jobId))!
      this.spawnRunner(jobId)
      return updated
    }

    throw new MediaJobError('INVALID_RECONCILE_ACTION', '未知的核对操作。', 400)
  }

  private async loadModelForJob(job: MediaJobRecord): Promise<ModelForUse> {
    const model = await this.findModelForUse(job.snapshot.modelRecordId, job.tenantId)
    if (!model) {
      throw new MediaJobError('MODEL_NOT_FOUND', '作业绑定的模型记录已删除，无法继续执行。', 404)
    }
    const storedUrl = model.baseUrl.trim().replace(/\/+$/, '')
    const snapshotUrl = job.snapshot.baseUrl.trim().replace(/\/+$/, '')
    if (storedUrl !== snapshotUrl) {
      throw new MediaJobError(
        'MODEL_ENDPOINT_CHANGED',
        '该模型记录的服务地址已更改，为防止凭据发送到旧地址，已拒绝继续使用新密钥。',
        409,
      )
    }
    return model
  }

  private async transition(
    job: MediaJobRecord,
    patch: Partial<Pick<MediaJobRecord, 'status' | 'upstream' | 'outputAssetId' | 'outputText' | 'outputSegments' | 'outputSubtitles' | 'errorCode' | 'errorMessage' | 'attempts' | 'finishedAt'>>,
  ): Promise<MediaJobRecord> {
    const updated: MediaJobRecord = {
      ...job,
      ...patch,
      upstream: patch.upstream ?? job.upstream,
      attempts: patch.attempts ?? job.attempts,
      updatedAt: Date.now(),
    }
    const res = await this.db.execute({
      sql: `UPDATE media_jobs
            SET status = ?, upstream = ?, output_asset_id = ?, output_text = ?, output_segments = ?, output_subtitles = ?,
                error_code = ?, error_message = ?, attempts = ?, updated_at = ?, finished_at = ?
            WHERE job_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled', 'needs_reconcile')`,
      args: [
        updated.status,
        JSON.stringify(updated.upstream),
        updated.outputAssetId ?? null,
        updated.outputText ?? null,
        updated.outputSegments ? JSON.stringify(updated.outputSegments) : null,
        updated.outputSubtitles ?? null,
        updated.errorCode ?? null,
        updated.errorMessage ?? null,
        JSON.stringify(updated.attempts),
        updated.updatedAt,
        updated.finishedAt ?? null,
        updated.jobId,
      ],
    })
    if (res.rowsAffected === 0) {
      const latest = await this.getByIdRaw(updated.jobId)
      if (latest) {
        if (isTerminalMediaJobStatus(latest.status)) this.notifyWaiters(latest)
        return latest
      }
    }
    if (isTerminalMediaJobStatus(updated.status)) {
      this.notifyWaiters(updated)
    }
    return updated
  }

  private notifyWaiters(job: MediaJobRecord): void {
    const set = this.waiters.get(job.jobId)
    if (!set) return
    for (const fn of [...set]) fn(job)
    if (!set.size) this.waiters.delete(job.jobId)
  }

  private removeFromPendingQueue(jobId: string): void {
    if (!this.queuedSet.delete(jobId)) return
    const idx = this.pendingQueue.indexOf(jobId)
    if (idx >= 0) this.pendingQueue.splice(idx, 1)
  }

  private spawnRunner(jobId: string): void {
    if (this.active.has(jobId) || this.queuedSet.has(jobId) || this.shuttingDown) return
    if (this.active.size >= this.maxConcurrentJobs) {
      this.queuedSet.add(jobId)
      this.pendingQueue.push(jobId)
      return
    }
    this.startRunner(jobId)
  }

  private startRunner(jobId: string): void {
    if (this.active.has(jobId) || this.shuttingDown) return
    const controller = new AbortController()
    const promise = this.runLoop(jobId, controller.signal)
      .catch(err => {
        logger.error({ jobId, err: err instanceof Error ? err.message : String(err) }, 'Media job runner crashed unexpectedly')
      })
      .finally(() => {
        this.active.delete(jobId)
        this.drainPendingQueue()
      })
    this.active.set(jobId, { controller, promise })
  }

  private drainPendingQueue(): void {
    if (this.shuttingDown) return
    while (this.active.size < this.maxConcurrentJobs && this.pendingQueue.length > 0) {
      const nextJobId = this.pendingQueue.shift()!
      this.queuedSet.delete(nextJobId)
      if (!this.active.has(nextJobId)) {
        this.startRunner(nextJobId)
      }
    }
  }

  private async sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async runLoop(jobId: string, signal: AbortSignal): Promise<void> {
    let job = await this.getByIdRaw(jobId)
    if (!job || isTerminalMediaJobStatus(job.status)) return

    let model: ModelForUse
    try {
      model = await this.loadModelForJob(job)
    } catch (err) {
      const e = err instanceof MediaJobError ? err : new MediaJobError('MODEL_LOAD_FAILED', String(err))
      await this.transition(job, {
        status: 'failed',
        errorCode: e.code,
        errorMessage: e.message,
        finishedAt: Date.now(),
      })
      return
    }

    if (job.snapshot.protocol === 'fal-queue') {
      await this.runFalVideoLoop(job, model, signal)
      return
    }

    if (job.snapshot.protocol === 'elevenlabs-tts') {
      await this.runElevenLabsLoop(job, model, signal)
      return
    }

    if (job.snapshot.protocol === 'openai-audio-transcription') {
      await this.runTranscriptionLoop(job, model, signal)
      return
    }

    await this.transition(job, {
      status: 'failed',
      errorCode: 'UNSUPPORTED_PROTOCOL',
      errorMessage: `不支持的媒体协议：${job.snapshot.protocol}`,
      finishedAt: Date.now(),
    })
  }

  private async runFalVideoLoop(initialJob: MediaJobRecord, model: ModelForUse, signal: AbortSignal): Promise<void> {
    let job = initialJob

    // Phase 1: Submit (only if no requestId persisted yet)
    if (!job.upstream.requestId) {
      if (signal.aborted) return
      const attemptNo = job.attempts.length + 1
      const attempt: MediaJobAttempt = { attemptNo, startedAt: Date.now(), phase: 'submit', status: 'running' }
      job = await this.transition(job, {
        status: 'submitting',
        attempts: [...job.attempts, attempt],
      })

      try {
        const receipt = await submitFalVideoJob({
          snapshot: job.snapshot,
          apiKey: model.apiKey,
          extraHeaders: model.extraHeaders,
          assets: this.assets,
          tenantId: job.tenantId,
          sessionId: job.sessionId,
          signal,
        })
        const doneAttempts = job.attempts.map(a =>
          a.attemptNo === attemptNo
            ? { ...a, finishedAt: Date.now(), status: 'ok' as const, upstreamStatus: receipt.upstreamStatus }
            : a,
        )
        job = await this.transition(job, {
          status: 'polling',
          upstream: {
            ...job.upstream,
            requestId: receipt.requestId,
            statusUrl: receipt.statusUrl,
            responseUrl: receipt.responseUrl,
            cancelUrl: receipt.cancelUrl,
            lastUpstreamStatus: receipt.upstreamStatus,
          },
          attempts: doneAttempts,
        })
      } catch (err) {
        const latest = (await this.getByIdRaw(job.jobId)) ?? job
        if (isTerminalMediaJobStatus(latest.status)) return
        const isLost = err instanceof MediaJobError && err.code === 'SUBMIT_RECEIPT_LOST'
        const code = err instanceof MediaJobError ? err.code : 'SUBMIT_FAILED'
        const msg = err instanceof Error ? err.message : String(err)
        const doneAttempts = latest.attempts.map(a =>
          a.attemptNo === attemptNo
            ? { ...a, finishedAt: Date.now(), status: 'failed' as const, errorCode: code, errorMessage: msg }
            : a,
        )
        await this.transition(latest, {
          status: isLost ? 'needs_reconcile' : 'failed',
          errorCode: code,
          errorMessage: msg,
          attempts: doneAttempts,
          finishedAt: Date.now(),
        })
        return
      }
    }

    // Phase 2: Poll until completed / failed / cancelled
    if (job.status === 'polling' || job.status === 'cancel_requested') {
      let pollCount = 0
      let delayMs = this.pollIntervalMs
      while (pollCount < this.maxPollAttempts) {
        if (signal.aborted || this.shuttingDown) return
        const fresh = await this.getByIdRaw(job.jobId)
        if (!fresh || isTerminalMediaJobStatus(fresh.status)) return
        job = fresh

        pollCount++
        try {
          const poll = await pollFalVideoStatus({
            snapshot: job.snapshot,
            upstream: job.upstream,
            apiKey: model.apiKey,
            extraHeaders: model.extraHeaders,
            signal,
          })
          // Re-read latest row so concurrent cancel_requested / billingNote updates are preserved.
          const latestBeforeUpdate = await this.getByIdRaw(job.jobId)
          if (!latestBeforeUpdate || isTerminalMediaJobStatus(latestBeforeUpdate.status)) return
          job = latestBeforeUpdate
          job = await this.transition(job, {
            upstream: { ...job.upstream, lastUpstreamStatus: poll.upstreamStatus },
          })
          if (isTerminalMediaJobStatus(job.status)) return

          if (poll.state === 'completed') {
            const wasCancelRequested = job.status === 'cancel_requested'
            job = await this.transition(job, {
              status: 'downloading',
              ...(wasCancelRequested
                ? {
                    upstream: {
                      ...job.upstream,
                      billingNote: '曾请求取消，但上游在取消生效前已完成生成；已归档该成品以免已扣费产物丢失。',
                    },
                  }
                : {}),
            })
            if (isTerminalMediaJobStatus(job.status)) return
            break
          }
          if (poll.state === 'cancelled') {
            await this.transition(job, {
              status: 'cancelled',
              errorCode: 'CANCELLED_BY_UPSTREAM',
              errorMessage: `上游${job.operation === 'text-to-music' ? '音乐' : '视频'}作业已取消。`,
              finishedAt: Date.now(),
            })
            return
          }
          if (poll.state === 'failed') {
            await this.transition(job, {
              status: 'failed',
              errorCode: 'UPSTREAM_JOB_FAILED',
              errorMessage: poll.errorMessage || `上游${job.operation === 'text-to-music' ? '音乐' : '视频'}生成失败。`,
              finishedAt: Date.now(),
            })
            return
          }
          if (poll.upstreamStatus === 'RATE_LIMITED') {
            delayMs = poll.retryAfterMs !== undefined
              ? Math.min(this.maxPollIntervalMs, Math.max(this.pollIntervalMs, poll.retryAfterMs))
              : Math.min(this.maxPollIntervalMs, Math.round(delayMs * 1.8))
          }
        } catch (err) {
          if (signal.aborted || this.shuttingDown) return
          if (
            err instanceof MediaJobError &&
            (err.code === 'UPSTREAM_AUTH_FAILED' || err.code === 'MISSING_STATUS_URL' || err.code === 'UNTRUSTED_UPSTREAM_URL')
          ) {
            await this.transition(job, {
              status: 'failed',
              errorCode: err.code,
              errorMessage: err.message,
              finishedAt: Date.now(),
            })
            return
          }
          // Transient poll error: backoff and retry without resubmitting
          delayMs = Math.min(this.maxPollIntervalMs, Math.round(delayMs * 1.5))
        }
        await this.sleep(delayMs, signal)
      }

      if (job.status !== 'downloading') {
        await this.transition(job, {
          status: 'failed',
          errorCode: 'POLL_TIMEOUT',
          errorMessage: `${job.operation === 'text-to-music' ? '音乐' : '视频'}生成轮询超时，可稍后检查状态。`,
          finishedAt: Date.now(),
        })
        return
      }
    }

    // Phase 3: Download & archive immutably
    if (job.status === 'downloading') {
      if (signal.aborted || this.shuttingDown) return
      const attemptNo = job.attempts.length + 1
      const attempt: MediaJobAttempt = { attemptNo, startedAt: Date.now(), phase: 'download', status: 'running' }
      job = await this.transition(job, { attempts: [...job.attempts, attempt] })

      try {
        const { asset, outputUrl } = await fetchAndArchiveFalVideoResult({
          jobId: job.jobId,
          tenantId: job.tenantId,
          sessionId: job.sessionId,
          snapshot: job.snapshot,
          upstream: job.upstream,
          apiKey: model.apiKey,
          extraHeaders: model.extraHeaders,
          assets: this.assets,
          signal,
        })
        const doneAttempts = job.attempts.map(a =>
          a.attemptNo === attemptNo ? { ...a, finishedAt: Date.now(), status: 'ok' as const } : a,
        )
        await recordModelVerification(job.tenantId, job.snapshot.modelRecordId, 'live_tested', job.operation, this.db)
        await this.transition(job, {
          status: 'succeeded',
          upstream: { ...job.upstream, outputUrl },
          outputAssetId: asset.assetId,
          attempts: doneAttempts,
          finishedAt: Date.now(),
        })
        logger.info({ jobId: job.jobId, kind: job.kind, operation: job.operation, assetId: asset.assetId, sizeBytes: asset.sizeBytes }, 'Fal queue media job succeeded')
      } catch (err) {
        if (signal.aborted || this.shuttingDown) return
        const code = err instanceof MediaJobError ? err.code : 'DOWNLOAD_FAILED'
        const msg = err instanceof Error ? err.message : String(err)
        const doneAttempts = job.attempts.map(a =>
          a.attemptNo === attemptNo
            ? { ...a, finishedAt: Date.now(), status: 'failed' as const, errorCode: code, errorMessage: msg }
            : a,
        )
        await this.transition(job, {
          status: 'failed',
          errorCode: code,
          errorMessage: msg,
          attempts: doneAttempts,
          finishedAt: Date.now(),
        })
      }
    }
  }

  private async runElevenLabsLoop(initialJob: MediaJobRecord, model: ModelForUse, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.shuttingDown) return
    let job = initialJob
    const attemptNo = job.attempts.length + 1
    const attempt: MediaJobAttempt = { attemptNo, startedAt: Date.now(), phase: 'submit', status: 'running' }
    job = await this.transition(job, {
      status: 'submitting',
      attempts: [...job.attempts, attempt],
    })
    if (isTerminalMediaJobStatus(job.status) || signal.aborted || this.shuttingDown) return

    try {
      const asset = await runElevenLabsSpeechJob({
        jobId: job.jobId,
        tenantId: job.tenantId,
        sessionId: job.sessionId,
        snapshot: job.snapshot,
        apiKey: model.apiKey,
        extraHeaders: model.extraHeaders,
        assets: this.assets,
        signal,
      })
      const doneAttempts = job.attempts.map(a =>
        a.attemptNo === attemptNo ? { ...a, finishedAt: Date.now(), status: 'ok' as const } : a,
      )
      await recordModelVerification(job.tenantId, job.snapshot.modelRecordId, 'live_tested', job.operation, this.db)
      await this.transition(job, {
        status: 'succeeded',
        outputAssetId: asset.assetId,
        attempts: doneAttempts,
        finishedAt: Date.now(),
      })
      logger.info({ jobId: job.jobId, assetId: asset.assetId, sizeBytes: asset.sizeBytes }, 'Audio speech job succeeded')
    } catch (err) {
      const latest = (await this.getByIdRaw(job.jobId)) ?? job
      if (isTerminalMediaJobStatus(latest.status)) return
      const code = err instanceof MediaJobError ? err.code : 'SPEECH_FAILED'
      const msg = err instanceof Error ? err.message : String(err)
      const doneAttempts = latest.attempts.map(a =>
        a.attemptNo === attemptNo
          ? { ...a, finishedAt: Date.now(), status: 'failed' as const, errorCode: code, errorMessage: msg }
          : a,
      )
      await this.transition(latest, {
        status: 'failed',
        errorCode: code,
        errorMessage: msg,
        attempts: doneAttempts,
        finishedAt: Date.now(),
      })
    }
  }

  private async runTranscriptionLoop(initialJob: MediaJobRecord, model: ModelForUse, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.shuttingDown) return
    let job = initialJob
    const attemptNo = job.attempts.length + 1
    const attempt: MediaJobAttempt = { attemptNo, startedAt: Date.now(), phase: 'submit', status: 'running' }
    job = await this.transition(job, {
      status: 'submitting',
      attempts: [...job.attempts, attempt],
    })
    if (isTerminalMediaJobStatus(job.status) || signal.aborted || this.shuttingDown) return

    try {
      const { text, segments, subtitles } = await runOpenAIAudioTranscriptionJob({
        tenantId: job.tenantId,
        sessionId: job.sessionId,
        snapshot: job.snapshot,
        apiKey: model.apiKey,
        extraHeaders: model.extraHeaders,
        assets: this.assets,
        signal,
      })
      const doneAttempts = job.attempts.map(a =>
        a.attemptNo === attemptNo ? { ...a, finishedAt: Date.now(), status: 'ok' as const } : a,
      )
      await recordModelVerification(job.tenantId, job.snapshot.modelRecordId, 'live_tested', job.operation, this.db)
      await this.transition(job, {
        status: 'succeeded',
        outputText: text,
        ...(segments?.length ? { outputSegments: segments } : {}),
        ...(subtitles ? { outputSubtitles: subtitles } : {}),
        attempts: doneAttempts,
        finishedAt: Date.now(),
      })
    } catch (err) {
      const latest = (await this.getByIdRaw(job.jobId)) ?? job
      if (isTerminalMediaJobStatus(latest.status)) return
      const code = err instanceof MediaJobError ? err.code : 'TRANSCRIPTION_FAILED'
      const msg = err instanceof Error ? err.message : String(err)
      const doneAttempts = latest.attempts.map(a =>
        a.attemptNo === attemptNo
          ? { ...a, finishedAt: Date.now(), status: 'failed' as const, errorCode: code, errorMessage: msg }
          : a,
      )
      await this.transition(latest, {
        status: 'failed',
        errorCode: code,
        errorMessage: msg,
        attempts: doneAttempts,
        finishedAt: Date.now(),
      })
    }
  }
}

export const mediaJobs = new MediaJobManager()
