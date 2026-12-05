/**
 * HTTP routes for session-scoped immutable media assets (including HTTP Range streaming)
 * and durable media generation jobs (fal video queue, ElevenLabs speech, OpenAI transcription).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { createConversationHistory } from '../../../storage/conversation/factory.js'
import { finalResults } from '../../../storage/results/index.js'
import {
  MediaAssetError,
  sessionMediaAssets,
  type MediaAssetKind,
  type SessionMediaAssetStore,
} from '../../../storage/media-assets/index.js'
import { mediaJobs, MediaJobError, type MediaJobManager } from '../../../core/media-jobs/index.js'
import { mediaGraphService, MediaGraphError, type MediaGraphService } from '../../../core/media-graph/index.js'
import { timelineExporter, MediaExportError, type TimelineExporter, type TimelineExportSpec } from '../../../core/media-export/index.js'
import { MediaModelConfigError } from '../../../core/media-models.js'
import { fail, success } from '../response.js'

const getTenantId = (req: FastifyRequest): string => (req as any).authContext?.tenantId ?? 'default'

function mediaFailure(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (
    error instanceof MediaAssetError ||
    error instanceof MediaJobError ||
    error instanceof MediaGraphError ||
    error instanceof MediaExportError
  ) {
    const code = error.statusCode * 100
    return reply.code(error.statusCode).send(fail(code, error.message, { reason: error.code }))
  }
  if (error instanceof MediaModelConfigError) {
    return reply.code(400).send(fail(40001, error.message, { reason: 'INVALID_MEDIA_CONFIG' }))
  }
  request.log.error({ err: error }, 'Media route error')
  return reply.code(500).send(fail(50000, error instanceof Error ? error.message : '媒体服务内部错误'))
}

export interface MediaRoutesOptions {
  assets?: SessionMediaAssetStore
  jobs?: MediaJobManager
  graph?: MediaGraphService
  exporter?: TimelineExporter
}

export async function mediaRoutes(fastify: FastifyInstance, options: MediaRoutesOptions = {}) {
  const assets = options.assets ?? sessionMediaAssets
  const jobs = options.jobs ?? mediaJobs
  const graph = options.graph ?? mediaGraphService
  const exporter = options.exporter ?? timelineExporter
  const history = createConversationHistory()

  // ── Media Assets ────────────────────────────────────────────────────────────

  fastify.get<{ Querystring: { sessionId?: string } }>('/media/assets', async (request, reply) => {
    const sessionId = request.query.sessionId?.trim()
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
    try {
      const list = await assets.listBySession(getTenantId(request), sessionId)
      return reply.code(200).send(success(list))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  fastify.get<{ Params: { assetId: string }; Querystring: { sessionId?: string } }>(
    '/media/assets/:assetId',
    async (request, reply) => {
      const sessionId = request.query.sessionId?.trim()
      if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
      try {
        const record = await assets.getById(getTenantId(request), sessionId, request.params.assetId)
        if (!record) return reply.code(404).send(fail(40400, '媒体资产不存在或不属于当前会话。'))
        return reply.code(200).send(success(record))
      } catch (err) {
        return mediaFailure(err, request, reply)
      }
    },
  )

  const handleStream = async (
    request: FastifyRequest<{ Params: { assetId: string }; Querystring: { sessionId?: string } }>,
    reply: FastifyReply,
  ) => {
    const sessionId = request.query.sessionId?.trim()
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
    const headOnly = request.method === 'HEAD'
    try {
      const range = typeof request.headers.range === 'string' ? request.headers.range : undefined
      const result = await assets.openStream(getTenantId(request), sessionId, request.params.assetId, range, headOnly)
      reply.code(result.status)
      for (const [k, v] of Object.entries(result.headers)) {
        reply.header(k, v)
      }
      if (headOnly || !result.stream) return reply.send()
      return reply.send(result.stream)
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  }

  fastify.get<{ Params: { assetId: string }; Querystring: { sessionId?: string } }>(
    '/media/assets/:assetId/stream',
    { exposeHeadRoute: false },
    async (request, reply) => handleStream(request, reply),
  )

  fastify.head<{ Params: { assetId: string }; Querystring: { sessionId?: string } }>(
    '/media/assets/:assetId/stream',
    async (request, reply) => {
      const sessionId = request.query.sessionId?.trim()
      if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
      try {
        const range = typeof request.headers.range === 'string' ? request.headers.range : undefined
        const result = await assets.openStream(getTenantId(request), sessionId, request.params.assetId, range, true)
        reply.hijack()
        reply.raw.writeHead(result.status, result.headers)
        reply.raw.end()
        return
      } catch (err) {
        return mediaFailure(err, request, reply)
      }
    },
  )

  /**
   * Import an existing authorized session final-result asset (e.g. a generated storyboard image)
   * into the immutable session media asset store so video/timeline jobs can reference it by assetId.
   */
  fastify.post<{ Body: { sessionId?: string; runId?: string; assetId?: string } }>(
    '/media/assets/import-result',
    async (request, reply) => {
      const tenantId = getTenantId(request)
      const sessionId = request.body?.sessionId?.trim()
      const runId = request.body?.runId?.trim()
      const resultAssetId = request.body?.assetId?.trim()
      if (!sessionId || !runId || !resultAssetId) {
        return reply.code(400).send(fail(40001, 'sessionId、runId 和 assetId 均为必填项。'))
      }
      try {
        const existing = await assets.findByResultOrigin(tenantId, sessionId, runId, resultAssetId)
        if (existing) {
          return reply.code(200).send(success(existing))
        }
        const loaded = await finalResults.readAsset(tenantId, sessionId, runId, resultAssetId, history)
        const bytes = Buffer.from(loaded.content, 'base64')
        const mime = loaded.mimeType.toLowerCase()
        const kind: MediaAssetKind = mime.startsWith('video/')
          ? 'video'
          : mime.startsWith('audio/')
            ? 'audio'
            : 'image'
        const record = await assets.ingestBuffer(bytes, {
          tenantId,
          sessionId,
          kind,
          role: 'imported',
          name: loaded.path,
          mimeType: loaded.mimeType,
          sourceResultRunId: runId,
          sourceResultAssetId: resultAssetId,
        })
        return reply.code(200).send(success(record))
      } catch (err) {
        if (err instanceof MediaAssetError) return mediaFailure(err, request, reply)
        request.log.warn({ err, sessionId, runId, resultAssetId }, 'Failed to import final result asset into media store')
        return reply.code(404).send(fail(40400, '指定的成果资产不可用或不属于当前会话。'))
      }
    },
  )

  /**
   * Upload a media file (multipart or JSON base64) into the session media asset store.
   * Supports importing local reference images, audio BGM tracks, or video clips.
   */
  fastify.post<{
    Body: { sessionId?: string; kind?: MediaAssetKind; name?: string; mimeType?: string; contentBase64?: string; role?: 'uploaded' | 'imported' }
    Querystring: { sessionId?: string; kind?: MediaAssetKind; name?: string; role?: 'uploaded' | 'imported' }
  }>('/media/assets/upload', async (request, reply) => {
    const tenantId = getTenantId(request)
    try {
      if (request.isMultipart && request.isMultipart()) {
        const file = await request.file()
        if (!file) return reply.code(400).send(fail(40001, '缺少上传文件。'))
        const sessionId = request.query.sessionId?.trim() || String((file.fields?.sessionId as any)?.value ?? '').trim()
        const kind = (request.query.kind || String((file.fields?.kind as any)?.value ?? '').trim()) as MediaAssetKind
        const role = (request.query.role || String((file.fields?.role as any)?.value ?? 'uploaded').trim()) as 'uploaded' | 'imported'
        if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
        if (kind !== 'image' && kind !== 'video' && kind !== 'audio') {
          return reply.code(400).send(fail(40001, 'kind 必须是 image、video 或 audio。'))
        }
        const record = await assets.ingestStream(file.file, {
          tenantId,
          sessionId,
          kind,
          role: role === 'imported' ? 'imported' : 'uploaded',
          name: request.query.name?.trim() || file.filename || `upload.${kind}`,
          mimeType: file.mimetype,
        })
        return reply.code(200).send(success(record))
      }

      const body = request.body ?? {}
      const sessionId = body.sessionId?.trim()
      const kind = body.kind
      if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
      if (kind !== 'image' && kind !== 'video' && kind !== 'audio') {
        return reply.code(400).send(fail(40001, 'kind 必须是 image、video 或 audio。'))
      }
      if (typeof body.contentBase64 !== 'string' || !body.contentBase64.trim()) {
        return reply.code(400).send(fail(40001, '缺少文件内容（contentBase64）。'))
      }
      const bytes = Buffer.from(body.contentBase64, 'base64')
      const record = await assets.ingestBuffer(bytes, {
        tenantId,
        sessionId,
        kind,
        role: body.role === 'imported' ? 'imported' : 'uploaded',
        name: body.name?.trim() || `upload-${Date.now()}`,
        mimeType: body.mimeType,
      })
      return reply.code(200).send(success(record))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  // ── Media Jobs ──────────────────────────────────────────────────────────────

  fastify.post<{
    Body: {
      sessionId?: string
      modelRecordId?: string
      operation?: any
      idempotencyKey?: string
      prompt?: string
      inputs?: Array<{ port: 'first_frame' | 'last_frame' | 'audio_source'; assetId: string }>
      params?: Record<string, unknown>
      graphRevision?: number
      nodeId?: string
    }
  }>('/media/jobs', async (request, reply) => {
    const body = request.body ?? {}
    if (!body.sessionId?.trim() || !body.modelRecordId?.trim() || !body.idempotencyKey?.trim()) {
      return reply.code(400).send(fail(40001, 'sessionId、modelRecordId 和 idempotencyKey 均为必填项。'))
    }
    try {
      const job = await jobs.submit({
        tenantId: getTenantId(request),
        sessionId: body.sessionId.trim(),
        modelRecordId: body.modelRecordId.trim(),
        operation: body.operation,
        idempotencyKey: body.idempotencyKey.trim(),
        prompt: body.prompt,
        inputs: body.inputs,
        params: body.params as any,
        graphRevision: body.graphRevision,
        nodeId: body.nodeId,
      })
      return reply.code(200).send(success(job))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  fastify.get<{ Querystring: { sessionId?: string } }>('/media/jobs', async (request, reply) => {
    const sessionId = request.query.sessionId?.trim()
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
    try {
      const list = await jobs.listBySession(getTenantId(request), sessionId)
      return reply.code(200).send(success(list))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  fastify.get<{ Params: { jobId: string }; Querystring: { sessionId?: string } }>(
    '/media/jobs/:jobId',
    async (request, reply) => {
      const sessionId = request.query.sessionId?.trim()
      if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
      try {
        const tenantId = getTenantId(request)
        const job = await jobs.getById(tenantId, sessionId, request.params.jobId)
        if (!job) return reply.code(404).send(fail(40400, '媒体作业不存在或不属于当前会话。'))
        const outputAsset = job.outputAssetId
          ? await assets.getById(tenantId, sessionId, job.outputAssetId)
          : null
        return reply.code(200).send(success({ ...job, ...(outputAsset ? { outputAsset } : {}) }))
      } catch (err) {
        return mediaFailure(err, request, reply)
      }
    },
  )

  fastify.post<{ Params: { jobId: string }; Body: { sessionId?: string } }>(
    '/media/jobs/:jobId/cancel',
    async (request, reply) => {
      const sessionId = request.body?.sessionId?.trim()
      if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
      try {
        const job = await jobs.cancel(getTenantId(request), sessionId, request.params.jobId)
        return reply.code(200).send(success(job))
      } catch (err) {
        return mediaFailure(err, request, reply)
      }
    },
  )

  fastify.post<{
    Params: { jobId: string }
    Body: {
      sessionId?: string
      action?: 'resume_with_request_id' | 'mark_failed' | 'mark_cancelled'
      requestId?: string
      note?: string
    }
  }>(
    '/media/jobs/:jobId/reconcile',
    async (request, reply) => {
      const sessionId = request.body?.sessionId?.trim()
      const action = request.body?.action
      if (!sessionId || !action) {
        return reply.code(400).send(fail(40001, 'sessionId 和 action 均为必填项。'))
      }
      try {
        const job = await jobs.reconcile(getTenantId(request), sessionId, request.params.jobId, {
          action,
          requestId: request.body?.requestId,
          note: request.body?.note,
        })
        return reply.code(200).send(success(job))
      } catch (err) {
        return mediaFailure(err, request, reply)
      }
    },
  )

  // ── Execution Graph & Timeline ──────────────────────────────────────────────

  fastify.get<{ Querystring: { sessionId?: string } }>('/media/graph', async (request, reply) => {
    const sessionId = request.query.sessionId?.trim()
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
    try {
      const state = await graph.get(getTenantId(request), sessionId)
      return reply.code(200).send(success(state))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  fastify.put<{
    Body: {
      sessionId?: string
      expectedRevision?: number
      nodes?: any[]
      edges?: any[]
      timeline?: any
    }
  }>('/media/graph', async (request, reply) => {
    const body = request.body ?? {}
    const sessionId = body.sessionId?.trim()
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
    try {
      const saved = await graph.save(getTenantId(request), sessionId, {
        expectedRevision: body.expectedRevision,
        nodes: body.nodes ?? [],
        edges: body.edges ?? [],
        timeline: body.timeline,
      })
      return reply.code(200).send(success(saved))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  fastify.post<{
    Body: {
      sessionId?: string
      targetNodeId?: string
      force?: boolean
      runKey?: string
      waitForCompletion?: boolean
    }
  }>('/media/graph/execute', async (request, reply) => {
    const body = request.body ?? {}
    const sessionId = body.sessionId?.trim()
    const targetNodeId = body.targetNodeId?.trim()
    if (!sessionId || !targetNodeId) {
      return reply.code(400).send(fail(40001, 'sessionId 和 targetNodeId 均为必填项。'))
    }
    try {
      const result = await graph.executeNode(getTenantId(request), sessionId, targetNodeId, {
        force: body.force === true,
        runKey: body.runKey,
        waitForCompletion: body.waitForCompletion !== false,
      })
      return reply.code(200).send(success(result))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  // ── FFmpeg Capability & Timeline MP4 Export ─────────────────────────────────

  fastify.get('/media/export/capabilities', async (_request, reply) => {
    const caps = await exporter.checkCapabilities()
    return reply.code(200).send(success(caps))
  })

  fastify.get<{ Querystring: { sessionId?: string } }>('/media/exports', async (request, reply) => {
    const sessionId = request.query.sessionId?.trim()
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId 不能为空。'))
    try {
      const list = await exporter.listExports(getTenantId(request), sessionId)
      return reply.code(200).send(success(list))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })

  fastify.post<{
    Body: {
      sessionId?: string
      spec?: TimelineExportSpec
    }
  }>('/media/exports', async (request, reply) => {
    const body = request.body ?? {}
    const sessionId = body.sessionId?.trim()
    if (!sessionId || !body.spec) {
      return reply.code(400).send(fail(40001, 'sessionId 和 spec 均为必填项。'))
    }
    try {
      const result = await exporter.exportTimeline(getTenantId(request), sessionId, body.spec)
      return reply.code(200).send(success(result))
    } catch (err) {
      return mediaFailure(err, request, reply)
    }
  })
}
