import type { FastifyInstance, FastifyRequest } from 'fastify'
import { commandJobIsTerminal, commandJobs, type CommandJobSnapshot, type CommandOutputDeltaEvent } from '../../../core/command-jobs/index.js'
import { CommandRestartError, restartStoredCommand } from '../../../tools/cmd/restart-command.js'
import { logger } from '../../../observability/index.js'
import { success, fail } from '../response.js'

const scopeFor = (request: FastifyRequest, sessionId: string) => ({
  tenantId: (request as FastifyRequest & { authContext?: { tenantId?: string } }).authContext?.tenantId ?? 'default',
  sessionId,
})
const validSession = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

/** Jobs can only be launched by the policy-controlled command tool. */
export async function commandJobRoutes(fastify: FastifyInstance) {
  fastify.get<{ Querystring: { sessionId: string } }>('/command-jobs', async (request, reply) => {
    if (!validSession(request.query.sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    return reply.send(success({ jobs: await commandJobs.list(scopeFor(request, request.query.sessionId)) }))
  })

  fastify.get<{ Params: { jobId: string }; Querystring: { sessionId: string } }>('/command-jobs/:jobId', async (request, reply) => {
    if (!validSession(request.query.sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    const job = await commandJobs.get(scopeFor(request, request.query.sessionId), request.params.jobId)
    return job ? reply.send(success(job)) : reply.code(404).send(fail(40400, 'Command job not found'))
  })

  fastify.get<{ Params: { jobId: string }; Querystring: { sessionId: string; cursor?: string; cursorOffset?: string; maxBytes?: string; tail?: string } }>('/command-jobs/:jobId/output', async (request, reply) => {
    const { sessionId, cursor: rawCursor, cursorOffset: rawOffset, maxBytes: rawMaxBytes, tail: rawTail } = request.query
    if (!validSession(sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    if (rawTail !== undefined && rawTail !== 'true' && rawTail !== 'false' || rawTail === 'true' && (rawCursor !== undefined || rawOffset !== undefined)) {
      return reply.code(400).send(fail(40001, 'tail must be true or false; tail=true cannot include cursor or cursorOffset'))
    }
    const cursor = rawCursor === undefined ? 0 : Number(rawCursor)
    const maxBytes = rawMaxBytes === undefined ? undefined : Number(rawMaxBytes)
    const cursorOffset = rawOffset === undefined ? undefined : Number(rawOffset)
    if (!Number.isSafeInteger(cursor) || cursor < 0 || (cursorOffset !== undefined && (!Number.isSafeInteger(cursorOffset) || cursorOffset < 0)) || (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0))) {
      return reply.code(400).send(fail(40001, 'cursor, cursorOffset and maxBytes must be valid nonnegative/positive integers'))
    }
    const scope = scopeFor(request, sessionId)
    const job = await commandJobs.get(scope, request.params.jobId)
    if (!job) return reply.code(404).send(fail(40400, 'Command job not found'))
    if (cursor > job.cursor) return reply.code(400).send(fail(40001, 'cursor exceeds latest output'))
    try {
      const output = await commandJobs.output(scope, request.params.jobId, { ...(rawTail === 'true' ? { tail: true } : { cursor, cursorOffset }), maxBytes })
      return output ? reply.send(success(output)) : reply.code(404).send(fail(40400, 'Command job not found'))
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 400) {
        return reply.code(400).send(fail(40001, error.message))
      }
      throw error
    }
  })

  fastify.post<{ Params: { jobId: string }; Body: { sessionId: string } }>('/command-jobs/:jobId/restart', async (request, reply) => {
    if (!validSession(request.body?.sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    const scope = scopeFor(request, request.body.sessionId)
    try {
      const job = await restartStoredCommand({ ...scope, logger: logger.child({ requestId: request.id }) }, request.params.jobId)
      return job ? reply.send(success(job)) : reply.code(404).send(fail(40400, 'Command job not found'))
    } catch (error) {
      if (error instanceof CommandRestartError) {
        return reply.code(error.statusCode).send({ ...fail(error.statusCode === 403 ? 40300 : 40900, error.message),
          metadata: { code: error.code } })
      }
      throw error
    }
  })

  fastify.delete<{ Params: { jobId: string }; Querystring: { sessionId: string } }>('/command-jobs/:jobId', async (request, reply) => {
    if (!validSession(request.query.sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    try {
      const deleted = await commandJobs.delete(scopeFor(request, request.query.sessionId), request.params.jobId)
      return deleted ? reply.send(success({ deleted: true })) : reply.code(404).send(fail(40400, 'Command job not found'))
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 409) {
        return reply.code(409).send(fail(40900, error.message))
      }
      throw error
    }
  })

  fastify.post<{ Params: { jobId: string }; Body: { sessionId: string } }>('/command-jobs/:jobId/cancel', async (request, reply) => {
    if (!validSession(request.body?.sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    const job = await commandJobs.cancel(scopeFor(request, request.body.sessionId), request.params.jobId, 'Cancelled by user')
    return job ? reply.send(success(job)) : reply.code(404).send(fail(40400, 'Command job not found'))
  })

  fastify.post<{ Params: { jobId: string }; Body: { sessionId: string; cols: number; rows: number } }>('/command-jobs/:jobId/resize', async (request, reply) => {
    if (!validSession(request.body?.sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    const { cols, rows } = request.body
    if (typeof cols !== 'number' || !Number.isFinite(cols) || typeof rows !== 'number' || !Number.isFinite(rows)) {
      return reply.code(400).send(fail(40001, 'cols and rows must be finite numbers'))
    }
    try {
      const resized = await commandJobs.resize(request.params.jobId, cols, rows, scopeFor(request, request.body.sessionId))
      return reply.send(success(resized))
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
      const statusCode = error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : undefined
      if (statusCode === 404 || code === 'COMMAND_JOB_NOT_FOUND') {
        return reply.code(404).send({ ...fail(40400, 'Command job not found'), metadata: { code: code ?? 'COMMAND_JOB_NOT_FOUND' } })
      }
      if (statusCode === 409) {
        return reply.code(409).send({ ...fail(40900, error instanceof Error ? error.message : String(error)), ...(code ? { metadata: { code } } : {}) })
      }
      throw error
    }
  })

  fastify.get<{ Params: { jobId: string }; Querystring: { sessionId: string; offset?: string } }>('/command-jobs/:jobId/stream', async (request, reply) => {
    const { sessionId, offset: rawOffset } = request.query
    if (!validSession(sessionId)) return reply.code(400).send(fail(40001, 'sessionId is required'))
    const parsedOffset = rawOffset === undefined ? undefined : Number(rawOffset)
    if (parsedOffset !== undefined && (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0)) {
      return reply.code(400).send(fail(40001, 'offset must be a valid nonnegative integer'))
    }
    const scope = scopeFor(request, sessionId)
    const job = await commandJobs.get(scope, request.params.jobId)
    if (!job) return reply.code(404).send(fail(40400, 'Command job not found'))

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    let closed = false
    let unsubscribe: (() => void) | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined

    const cleanup = () => {
      if (closed) return
      closed = true
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
      unsubscribe?.()
      unsubscribe = undefined
    }

    const safeWrite = (chunk: string) => {
      if (closed || reply.raw.writableEnded || reply.raw.destroyed) return
      try { reply.raw.write(chunk) } catch { cleanup() }
    }

    const finishStream = (finalJob: CommandJobSnapshot) => {
      if (closed) return
      safeWrite(`data: ${JSON.stringify({ status: finalJob.status, job: finalJob })}\n\n`)
      safeWrite(`event: done\ndata: ${JSON.stringify({ status: finalJob.status, job: finalJob })}\n\n`)
      cleanup()
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        try { reply.raw.end() } catch {}
      }
    }

    reply.raw.once('close', cleanup)
    request.raw.once('close', cleanup)

    const replayFromOffset = async (startOffset: number): Promise<number> => {
      let cursor = 0
      let totalByteOffset = 0
      let hasMore = true
      while (hasMore && !closed) {
        const page = await commandJobs.output(scope, request.params.jobId, { cursor, maxBytes: 64 * 1024 })
        if (!page) break
        for (const entry of page.entries) {
          const entryBuf = Buffer.from(entry.text, 'utf8')
          const entryEnd = totalByteOffset + entryBuf.length
          if (entryEnd > startOffset) {
            const sliceStart = Math.max(0, startOffset - totalByteOffset)
            const deltaText = sliceStart === 0 ? entry.text : entryBuf.subarray(sliceStart).toString('utf8')
            if (deltaText) {
              const event: CommandOutputDeltaEvent = {
                ...(job.toolCallId ? { toolCallId: job.toolCallId } : {}),
                jobId: job.jobId,
                stream: job.pty ? 'pty' : entry.stream,
                delta: deltaText,
                offset: totalByteOffset + sliceStart,
                seq: entry.seq,
                ...(job.pty ? { pty: true } : {}),
              }
              safeWrite(`data: ${JSON.stringify({ commandOutputDelta: event })}\n\n`)
            }
          }
          totalByteOffset = entryEnd
        }
        hasMore = page.hasMore && page.nextCursor > cursor
        cursor = page.nextCursor
      }
      return Math.max(startOffset, totalByteOffset)
    }

    if (commandJobIsTerminal(job.status)) {
      if (parsedOffset !== undefined) {
        await replayFromOffset(parsedOffset).catch(() => undefined)
      }
      finishStream(job)
      return
    }

    let replaying = parsedOffset !== undefined
    let sentOffset = parsedOffset ?? 0
    const pendingLive: CommandOutputDeltaEvent[] = []
    let completedJob: CommandJobSnapshot | null = null

    const writeDelta = (event: CommandOutputDeltaEvent) => {
      const eventBytes = Buffer.byteLength(event.delta, 'utf8')
      const eventEnd = event.offset + eventBytes
      if (parsedOffset !== undefined && eventBytes > 0 && eventEnd <= sentOffset) return
      if (parsedOffset !== undefined && event.offset < sentOffset && eventEnd > sentOffset) {
        const skip = sentOffset - event.offset
        const sliced = Buffer.from(event.delta, 'utf8').subarray(skip).toString('utf8')
        if (!sliced) return
        safeWrite(`data: ${JSON.stringify({ commandOutputDelta: { ...event, delta: sliced, offset: sentOffset } })}\n\n`)
        sentOffset = eventEnd
        return
      }
      safeWrite(`data: ${JSON.stringify({ commandOutputDelta: event })}\n\n`)
      if (eventEnd > sentOffset) sentOffset = eventEnd
    }

    try {
      unsubscribe = commandJobs.subscribeOutput(
        request.params.jobId,
        event => {
          if (closed) return
          if (replaying) pendingLive.push(event)
          else writeDelta(event)
        },
        scope,
        {
          toolCallId: job.toolCallId,
          onComplete: finalJob => {
            if (replaying) completedJob = finalJob
            else finishStream(finalJob)
          },
        },
      )
    } catch {
      finishStream(job)
      return
    }

    safeWrite(`data: ${JSON.stringify({ status: job.status, job })}\n\n`)

    if (parsedOffset !== undefined) {
      sentOffset = await replayFromOffset(parsedOffset).catch(() => parsedOffset)
      replaying = false
      for (const buffered of pendingLive) {
        if (closed) break
        writeDelta(buffered)
      }
      pendingLive.length = 0
      if (completedJob && !closed) {
        finishStream(completedJob)
        return
      }
    }

    const latest = await commandJobs.get(scope, request.params.jobId)
    if (!closed && latest && commandJobIsTerminal(latest.status)) {
      finishStream(latest)
      return
    }

    heartbeat = setInterval(() => {
      safeWrite(': ping\n\n')
    }, 15_000)
    heartbeat.unref?.()
  })
}
