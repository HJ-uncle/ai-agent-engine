import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  BUNDLE_EXTENSION,
  PortabilityError,
  estimateSessionExport,
  exportSessionBundle,
  importSessionBundle,
  inspectSessionBundle,
  rollbackImportedSession,
  type BundleInput,
  type ExportSessionOptions,
  type ImportInspectOptions,
  type ImportSessionOptions,
} from '../../../portability/index.js'
import { fail, success } from '../response.js'

const getTenantId = (req: FastifyRequest): string => (req as any).authContext?.tenantId ?? 'default'

function canUseLocalFilePaths(req: FastifyRequest): boolean {
  const authCtx = (req as any).authContext
  const authenticated = Boolean(authCtx?.authenticated || authCtx?.userId || process.env.AUTH_ENABLED !== 'false')
  if (process.env.AETHER_DESKTOP_OWNED === '1' && !authenticated) return true
  if (!authenticated) {
    const ip = req.ip || ''
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
  }
  return false
}

function mapPortabilityError(reply: FastifyReply, error: unknown) {
  if (error instanceof PortabilityError) {
    const codeMap: Record<string, number> = {
      INVALID_SESSION_ID: 40001,
      INVALID_BUNDLE: 40002,
      UNSUPPORTED_SCHEMA: 40003,
      UNSAFE_PATH: 40004,
      INTEGRITY_FAILED: 40005,
      CASE_COLLISION: 40006,
      PASSPHRASE_REQUIRED: 40101,
      DECRYPTION_FAILED: 40102,
      SESSION_NOT_FOUND: 40401,
      ROLLBACK_NOT_FOUND: 40402,
      SESSION_EXISTS: 40901,
      SESSION_RUNNING: 40902,
      QUOTA_EXCEEDED: 41301,
      ABORTED: 49901,
    }
    return reply.code(error.statusCode).send(
      fail(codeMap[error.code] ?? 40000, error.message, { errorCode: error.code, ...(error.details ?? {}) }),
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  return reply.code(500).send(fail(50000, message))
}

function sanitizeDownloadFilename(title: string | undefined, sessionId: string): string {
  const base = (title?.trim() || sessionId)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '-')
    .slice(0, 64)
  return `${base || 'session'}${BUNDLE_EXTENSION}`
}

async function parseImportRequestPayload<T extends ImportInspectOptions>(
  request: FastifyRequest,
): Promise<{ source: BundleInput; options: T }> {
  const contentType = request.headers['content-type'] || ''
  if (contentType.includes('multipart/form-data')) {
    let fileBuffer: Buffer | null = null
    let rawOptions: Record<string, unknown> = {}

    const parts = (request as any).parts?.()
    if (!parts) {
      throw new PortabilityError('INVALID_BUNDLE', 'Multipart parser is unavailable on this server', 400)
    }
    for await (const part of parts) {
      if (part.type === 'file') {
        if (!fileBuffer) {
          fileBuffer = await part.toBuffer()
        } else {
          // Drain unused file part to avoid hanging the multipart stream
          await part.toBuffer()
        }
      } else if (part.type === 'field') {
        if (part.fieldname === 'options' && typeof part.value === 'string' && part.value.trim()) {
          try {
            rawOptions = { ...rawOptions, ...(JSON.parse(part.value) as Record<string, unknown>) }
          } catch {
            throw new PortabilityError('INVALID_BUNDLE', 'Multipart options field must be valid JSON', 400)
          }
        } else if (typeof part.value === 'string') {
          rawOptions[part.fieldname] = coerceFieldValue(part.value)
        }
      }
    }
    if (!fileBuffer || fileBuffer.byteLength === 0) {
      throw new PortabilityError('INVALID_BUNDLE', '请上传有效的 .aether-session 会话包文件。', 400)
    }
    return { source: fileBuffer, options: rawOptions as T }
  }

  const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
  if (typeof body.bundleBase64 === 'string' && body.bundleBase64.trim()) {
    const { bundleBase64: _drop, ...rest } = body
    return {
      source: Buffer.from(body.bundleBase64, 'base64'),
      options: rest as unknown as T,
    }
  }

  if (typeof body.filePath === 'string' && body.filePath.trim()) {
    if (!canUseLocalFilePaths(request)) {
      throw new PortabilityError('UNSAFE_PATH', '远程/受认证模式不支持服务端本地路径直读，请通过 multipart 上传会话包。', 403)
    }
    const resolved = path.resolve(body.filePath.trim())
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new PortabilityError('INVALID_BUNDLE', `会话包文件不存在：${resolved}`, 404)
    }
    const { filePath: _drop, ...rest } = body
    return { source: resolved, options: rest as unknown as T }
  }

  throw new PortabilityError('INVALID_BUNDLE', '缺少会话包数据：请通过 multipart 上传文件，或本地模式下提供 filePath。', 400)
}

function coerceFieldValue(value: string): unknown {
  if (value === 'true') return true
  if (value === 'false') return false
  return value
}

export async function sessionPortabilityRoutes(fastify: FastifyInstance): Promise<void> {
  /**
   * GET /api/v1/sessions/:sessionId/export/estimate
   * Pre-export size estimator for desktop/CLI export dialogs.
   */
  fastify.get<{
    Params: { sessionId: string }
    Querystring: { includeSensitiveWorkspaceFiles?: string; excludePatterns?: string }
  }>('/sessions/:sessionId/export/estimate', async (request, reply) => {
    try {
      const tenantId = getTenantId(request)
      const { sessionId } = request.params
      const excludePatterns = request.query.excludePatterns
        ? request.query.excludePatterns.split(',').map(s => s.trim()).filter(Boolean)
        : undefined
      const estimate = await estimateSessionExport(tenantId, sessionId, {
        includeSensitiveWorkspaceFiles: request.query.includeSensitiveWorkspaceFiles === 'true',
        excludePatterns,
      })
      return reply.code(200).send(success(estimate))
    } catch (error) {
      return mapPortabilityError(reply, error)
    }
  })

  /**
   * POST /api/v1/sessions/:sessionId/export
   * Exports a `.aether-session` bundle.
   * - Local desktop mode with `outputPath`: writes directly to disk (zero-copy) and returns JSON receipt.
   * - Default / remote mode: returns binary `.aether-session` attachment stream.
   */
  fastify.post<{
    Params: { sessionId: string }
    Body: ExportSessionOptions & { outputPath?: string }
  }>('/sessions/:sessionId/export', async (request, reply) => {
    try {
      const tenantId = getTenantId(request)
      const { sessionId } = request.params
      const body = (request.body && typeof request.body === 'object' ? request.body : {}) as ExportSessionOptions

      if (body.outputPath && !canUseLocalFilePaths(request)) {
        throw new PortabilityError('UNSAFE_PATH', '远程/受认证模式不允许指定服务端本地 outputPath。', 403)
      }

      const result = await exportSessionBundle(tenantId, sessionId, {
        includeWorkspace: Boolean(body.includeWorkspace),
        includeScratch: body.includeScratch !== false,
        includeChanges: body.includeChanges !== false,
        includeSessionMemory: body.includeSessionMemory !== false,
        title: typeof body.title === 'string' ? body.title : undefined,
        clientMeta: body.clientMeta && typeof body.clientMeta === 'object' ? body.clientMeta : undefined,
        clientVersion: typeof body.clientVersion === 'string' ? body.clientVersion : undefined,
        outputPath: typeof body.outputPath === 'string' && body.outputPath.trim() ? body.outputPath.trim() : undefined,
        passphrase: typeof body.passphrase === 'string' && body.passphrase ? body.passphrase : undefined,
        excludePatterns: Array.isArray(body.excludePatterns) ? body.excludePatterns.map(String) : undefined,
        includeSensitiveWorkspaceFiles: Boolean(body.includeSensitiveWorkspaceFiles),
        maxWorkspaceBytes: typeof body.maxWorkspaceBytes === 'number' ? body.maxWorkspaceBytes : undefined,
      })

      if (result.outputPath) {
        return reply.code(200).send(success({
          manifest: result.manifest,
          outputPath: result.outputPath,
          bundleBytes: result.bundleBytes,
          durationMs: result.durationMs,
        }))
      }

      const filename = sanitizeDownloadFilename(result.manifest.session.title, sessionId)
      return reply
        .code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
        .header('X-Aether-Bundle-Id', result.manifest.bundleId)
        .header('X-Aether-Session-Id', result.manifest.session.sessionId)
        .header('X-Aether-Bundle-Bytes', String(result.bundleBytes))
        .send(result.buffer)
    } catch (error) {
      return mapPortabilityError(reply, error)
    }
  })

  /**
   * POST /api/v1/sessions/import/inspect
   * Fast (<20ms) pre-flight bundle inspection without extracting payload files.
   */
  fastify.post('/sessions/import/inspect', async (request, reply) => {
    try {
      const tenantId = getTenantId(request)
      const { source, options } = await parseImportRequestPayload<ImportInspectOptions>(request)
      const result = await inspectSessionBundle(tenantId, source, options)
      return reply.code(200).send(success(result))
    } catch (error) {
      return mapPortabilityError(reply, error)
    }
  })

  /**
   * POST /api/v1/sessions/import
   * Two-phase atomic session import with same-session overwrite + L1 zero-copy local workspace ref.
   */
  fastify.post('/sessions/import', async (request, reply) => {
    try {
      const tenantId = getTenantId(request)
      const { source, options } = await parseImportRequestPayload<ImportSessionOptions>(request)
      const result = await importSessionBundle(tenantId, source, options)
      return reply.code(200).send(success(result))
    } catch (error) {
      return mapPortabilityError(reply, error)
    }
  })

  /**
   * POST /api/v1/sessions/import/:txId/rollback
   * One-click rollback of a previously committed session import.
   */
  fastify.post<{ Params: { txId: string } }>('/sessions/import/:txId/rollback', async (request, reply) => {
    try {
      const tenantId = getTenantId(request)
      const result = await rollbackImportedSession(tenantId, request.params.txId)
      return reply.code(200).send(success(result))
    } catch (error) {
      return mapPortabilityError(reply, error)
    }
  })
}
