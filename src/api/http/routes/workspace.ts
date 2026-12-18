import { AttachmentError, checkedScratch, enterScratch, MAX_ATTACHMENT_BYTES, storeAttachment } from '../../../workspace/attachment-store.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { success, fail } from '../response.js'
import { workspaceManager } from '../../../workspace/index.js'
import { getDb } from '../../../storage/sqlite/db.js'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { withFileLocks } from '../../../shared/file-version.js'
import { StringDecoder } from 'node:string_decoder'
import { registerWorkspaceSearchRoutes } from '../../../workspace/search/routes.js'
import { terminalManager } from '../../../terminal/index.js'
import { commandJobs } from '../../../core/command-jobs/index.js'
import { MAX_RESULT_ASSET_BYTES } from '../../../core/final-result.js'
import { ImageThumbnailError, thumbnailMimeForPath, workspaceThumbnailCache } from '../../../storage/results/image-thumbnail.js'
import type { WorkspaceBindingSnapshot } from '../../../workspace/manager.js'
import { assertWorkspaceRebindAllowed, withWorkspaceRebindGate } from './workspace-rebind-coordinator.js'

const workspaceThumbnailKey = (targetPath: string, stat: fs.BigIntStats): string =>
  createHash('sha256').update(JSON.stringify({
    path: process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath),
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    ino: stat.ino.toString(),
  })).digest('hex')

const execFileAsync = promisify(execFile)

// Keep remote binary previews within the same memory budget as the embedded
// file service.  The client only needs a small sample to classify a file; a
// large binary is reported as tooLarge instead of being base64-expanded.
const BINARY_SAMPLE_BYTES = 8 * 1024
const MAX_BINARY_BYTES = 32 * 1024 * 1024
const KNOWN_BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'apng',
  'mp4', 'm4v', 'webm', 'ogv', 'mov', 'pdf', 'zip', 'tar', 'gz'
])

interface FileInfo {
  name: string
  path: string
  size: number
  type: string
  mtime: number
  isImage: boolean
  workspacePath: string
}

interface WorkspaceItem {
  name: string
  type: 'file' | 'dir'
  path: string
  size?: number
  children?: WorkspaceItem[]
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'
const sameCanonicalPath = (left: string, right: string) => {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * cli-lite stores conversation history in per-session JSONL files. Keep the
 * workspace picker useful when the coordination-only SQLite database has no
 * legacy `conversations` table to query.
 */
function listJsonlSessionIds(tenantId: string): Set<string> {
  const dataPath = path.resolve(process.env.AETHER_HISTORY_DATA_DIR
    ?? process.env.AETHER_ASSOCIATED_DB
    ?? process.env.DATA_DIR
    ?? './data/agent.db')
  const directory = path.join(path.dirname(dataPath), 'sessions', tenantId)
  const active = new Set<string>()
  try {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      active.add(entry.name.slice(0, -'.jsonl'.length))
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return active
}
function expectedBinding(request: FastifyRequest, fields?: { root?: unknown; epoch?: unknown }): WorkspaceBindingSnapshot | undefined {
  const query = (request.query && typeof request.query === 'object' ? request.query : {}) as Record<string, unknown>
  const body = (request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body) ? request.body : {}) as Record<string, unknown>
  const root = fields?.root ?? query.expectedRoot ?? query.workspaceRoot ?? body.expectedRoot ?? body.workspaceRoot
  const epoch = fields?.epoch ?? query.bindingEpoch ?? body.bindingEpoch
  if (root === undefined && epoch === undefined) return undefined
  if (typeof root !== 'string' || typeof epoch !== 'string' || !root.trim() || !epoch.trim() || !path.isAbsolute(root)) {
    throw new Error('Invalid workspace binding snapshot')
  }
  return { root, epoch }
}

function captureWorkspace(tenantId: string, sessionId: string, request?: FastifyRequest, bindingSnapshot?: WorkspaceBindingSnapshot) {
  const context = { tenantId, sessionId }
  const binding = workspaceManager.bindingReadGuard(context, bindingSnapshot ?? (request ? expectedBinding(request) : undefined))
  return { context, binding }
}

// IncomingMessage 'close' also fires on successful request body consumption.
// A client that disconnects while waiting for a lease closes the response.
function disconnectSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController()
  if (reply.raw.destroyed) controller.abort()
  else reply.raw.once('close', () => { if (!reply.raw.writableFinished) controller.abort() })
  return controller.signal
}

export async function workspaceRoutes(fastify: FastifyInstance) {
  registerWorkspaceSearchRoutes(fastify)
  // The client may select a server directory only when it is inside the
  // engine's operator-declared AETHER_ALLOWED_WORKSPACE_ROOTS.
  fastify.post<{ Body: { sessionId: string; workspaceRoot: string } }>('/workspace/bind', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, workspaceRoot } = request.body ?? ({} as any)
    if (!sessionId || !workspaceRoot) return reply.code(200).send(fail(40001, 'sessionId and workspaceRoot are required'))
    try {
      const context = { tenantId, sessionId }
      // A long-running Git operation may legitimately hold the session lease.
      // Workspace and Git panels can still initialize concurrently when they
      // refer to the already-selected directory; avoid rewriting the binding
      // (and waiting behind Git) for this idempotent request.
      const existing = workspaceManager.getBoundDirectory(context)
      if (existing && path.isAbsolute(workspaceRoot) && fs.existsSync(workspaceRoot) && fs.statSync(workspaceRoot).isDirectory()) {
        let requested: string | undefined
        try { requested = fs.realpathSync(workspaceRoot) } catch { requested = undefined }
        if (requested && sameCanonicalPath(requested, existing)) {
          const current = workspaceManager.getBindingSnapshot(context)
          if (sameCanonicalPath(current.root, existing)) {
            return reply.code(200).send(success({ workspaceRoot: current.root, bindingEpoch: current.epoch, contractVersion: 2 }))
          }
        }
      }
      // Work mode mounts the workspace and Git panels together. Their first
      // render can send duplicate bind requests, so queue behind the active
      // session lease instead of surfacing a transient 403 to the user.
      const previous = workspaceManager.getBindingSnapshot(context)
      const selected = await workspaceManager.bindSnapshotAsync(context, workspaceRoot, { signal: disconnectSignal(reply), operation: 'workspace.bind' })
      // A PTY is a long-lived workspace capability, not merely a view. Once
      // the session binding changes, terminate terminals created under the old
      // epoch so input/output cannot continue against the previous directory.
      if (previous.root !== selected.root || previous.epoch !== selected.epoch) {
        await terminalManager.killForSession(tenantId, sessionId)
        await commandJobs.cancelForWorkspaceChange(tenantId, sessionId, previous, selected)
      }
      return reply.code(200).send(success({ workspaceRoot: selected.root, bindingEpoch: selected.epoch, contractVersion: 2 }))
    } catch (e: any) {
      const code = e?.statusCode === 409 ? 40900 : 40300
      return reply.code(200).send(fail(code, e?.message ?? '无法绑定远端工作区'))
    }
  })

  // Explicit recovery from a missing/renamed project. Ordinary bind retains its
  // strict current-binding validation; only this route may replace an unavailable root.
  fastify.post<{ Body: { sessionId: string; workspaceRoot: string | null } }>('/workspace/rebind', {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['sessionId', 'workspaceRoot'],
      properties: {
        sessionId: { type: 'string', minLength: 1 },
        workspaceRoot: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
      },
    } },
  }, async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, workspaceRoot } = request.body
    try {
      const signal = disconnectSignal(reply)
      const selected = await withWorkspaceRebindGate(tenantId, sessionId, async () => {
        await assertWorkspaceRebindAllowed(tenantId, sessionId)
        const previous = workspaceManager.getStoredBindingSnapshot({ tenantId, sessionId })
        const next = workspaceRoot === null
          ? await workspaceManager.unbindSnapshotAsync({ tenantId, sessionId }, { signal, operation: 'workspace.unbind' })
          : await workspaceManager.bindSnapshotAsync({ tenantId, sessionId }, workspaceRoot, { signal, forceRebind: true, operation: 'workspace.rebind' })
        await terminalManager.killForSession(tenantId, sessionId)
        await commandJobs.cancelForWorkspaceChange(tenantId, sessionId, previous, next)
        return next
      })
      return reply.code(200).send(success({
        workspaceRoot: selected.root,
        bindingEpoch: selected.epoch,
        bound: workspaceRoot !== null,
        contractVersion: 2,
      }))
    } catch (e: any) {
      const code = e?.statusCode === 409 ? 40900 : 40300
      return reply.code(200).send(fail(code, e?.message ?? '无法改绑远端工作区'))
    }
  })

  // Read-only handshake used by terminal clients and desktop surfaces. It
  // exposes only the selected canonical root and CAS epoch; it never reveals
  // the engine's complete operator allow-list.
  fastify.get<{ Querystring: { sessionId?: string } }>('/workspace/current', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    try {
      const context = { tenantId, sessionId }
      const binding = workspaceManager.bindingReadGuard(context)
      const selected = workspaceManager.getBoundDirectory(context)
      binding.assertCurrent()
      return reply.code(200).send(success({
        workspaceRoot: binding.snapshot.root,
        bindingEpoch: binding.snapshot.epoch,
        bound: selected !== null,
        contractVersion: 2,
      }))
    } catch (e: any) {
      return reply.code(200).send(fail(40400, e?.message ?? '无法读取当前工作区'))
    }
  })

  // Directory-scoped listing used by the IDE. Unlike /workspace/files this
  // endpoint is lazy and preserves hidden files; the manager still enforces
  // the bound session workspace for every path.
  fastify.get<{ Querystring: { sessionId?: string; path?: string } }>('/workspace/directory', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    const relative = request.query.path || '.'
    try {
      const context = { tenantId, sessionId }
      const binding = workspaceManager.bindingReadGuard(context, expectedBinding(request))
      const dir = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, relative)
      let stat: fs.Stats
      try { stat = await fsp.stat(dir) }
      catch (error) {
        // Home can list its private scratch before any task or manual create
        // initializes it. Reading must not create directories or disguise a
        // missing selected project/subdirectory as an empty workspace.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          !sameCanonicalPath(dir, binding.snapshot.root) ||
          !sameCanonicalPath(dir, workspaceManager.getScratchDirectory(context)) ||
          workspaceManager.getBoundDirectory(context) !== null) throw error
        binding.assertCurrent()
        return reply.code(200).send(success({ root: binding.snapshot.root, bindingEpoch: binding.snapshot.epoch, contractVersion: 2, entries: [] }))
      }
      if (!stat.isDirectory()) return reply.code(200).send(fail(40000, 'path is not a directory'))
      const entries = await Promise.all((await fsp.readdir(dir, { withFileTypes: true })).filter(entry => !entry.isSymbolicLink()).map(async entry => {
        const metadata = await fsp.lstat(path.join(dir, entry.name))
        return {
          name: entry.name,
          path: path.relative(binding.snapshot.root, path.join(dir, entry.name)).replace(/\\/g, '/'),
          isDirectory: entry.isDirectory(),
          size: metadata.size,
          mtimeMs: metadata.mtimeMs
        }
      }))
      binding.assertCurrent()
      return reply.code(200).send(success({ root: binding.snapshot.root, bindingEpoch: binding.snapshot.epoch, contractVersion: 2, entries }))
    } catch (e: any) {
      return reply.code(200).send(fail(40400, e?.message ?? '无法读取远端目录'))
    }
  })

  // GET /workspace/files
  // Returns a tree of files and directories in the current workspace
  fastify.get<{ Querystring: { sessionId?: string } }>('/workspace/files', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    
    try {
      const { binding } = captureWorkspace(tenantId, sessionId, request)
      // The selected project is the primary workspace.  An unbound session
      // still resolves to its private scratch directory through the manager,
      // preserving the first-run empty listing without creating storage.
      const baseDir = binding.snapshot.root
      if (!fs.existsSync(baseDir)) {
        binding.assertCurrent()
        return reply.code(200).send(success({ name: sessionId, type: 'dir', children: [] }))
      }

      function buildTree(dir: string, name: string): WorkspaceItem {
        const stats = fs.lstatSync(dir)
        if (stats.isSymbolicLink()) return { name, type: 'file', size: 0, path: path.relative(baseDir, dir) }
        if (stats.isDirectory()) {
          const children = fs.readdirSync(dir)
            .filter(f => !f.startsWith('.') && !fs.lstatSync(path.join(dir, f)).isSymbolicLink())
            .map(f => buildTree(path.join(dir, f), f))
          return { name, type: 'dir', children, path: path.relative(baseDir, dir) }
        }
        return { name, type: 'file', size: stats.size, path: path.relative(baseDir, dir) }
      }

      const tree = buildTree(baseDir, sessionId)
      binding.assertCurrent()
      return reply.code(200).send(success(tree))
    } catch (e: any) {
      return reply.code(200).send(fail(50000, `Failed to read workspace: ${e.message}`))
    }
  })

  // GET /workspace/recent
  fastify.get('/workspace/recent', async (request, reply) => {
    const tenantId = getTenantId(request)
    try {
      const tenantDir = workspaceManager.getTenantDirectory(tenantId)
      const selected = new Map(workspaceManager.listBoundDirectories(tenantId).map(item => [item.sessionId, item.workspaceRoot]))
      const jsonlSessions = listJsonlSessionIds(tenantId)
      if (!fs.existsSync(tenantDir) && selected.size === 0 && jsonlSessions.size === 0) return reply.code(200).send(success([]))
      const db = getDb()
      let activeSessions: Set<string>
      try {
        const activeSessionsRes = await db.execute({
          sql: 'SELECT DISTINCT session_id FROM conversations WHERE tenant_id = ?',
          args: [tenantId]
        })
        activeSessions = new Set(activeSessionsRes.rows.map(r => r.session_id as string))
      } catch {
        // coordination-only databases intentionally omit the legacy content
        // tables; the JSONL archive is the authoritative session index there.
        activeSessions = jsonlSessions
      }
      const sessionRoots = new Map<string, string>(selected)
      if (fs.existsSync(tenantDir)) {
        for (const dirent of fs.readdirSync(tenantDir, { withFileTypes: true })) {
          if (dirent.isDirectory() && !dirent.name.startsWith('.') && !sessionRoots.has(dirent.name)) {
            sessionRoots.set(dirent.name, path.join(tenantDir, dirent.name))
          }
        }
      }
      const list = [...sessionRoots.entries()]
        .filter(([, fullPath]) => fs.existsSync(fullPath) && fs.statSync(fullPath).isDirectory())
        .map(([name, fullPath]) => {
          const stats = fs.statSync(fullPath)
          return { name, path: fullPath, mtimeMs: stats.mtimeMs, hasSession: activeSessions.has(name) }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 10)
      return reply.code(200).send(success(list.map(d => ({ name: d.name, path: d.path, hasSession: d.hasSession }))))
    } catch (e: any) {
      return reply.code(200).send(fail(50000, `Failed: ${e.message}`))
    }
  })

  // GET /workspace/file/info
  // 获取文件元数据（不返回内容）
  fastify.get<{ Querystring: { sessionId?: string; path: string } }>('/workspace/file/info', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    const reqPath = request.query.path
    if (!reqPath) return reply.code(200).send(fail(40001, 'path is required'))

    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const safePath = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, reqPath)
      if (!fs.existsSync(safePath)) return reply.code(200).send(fail(40400, 'File not found'))
      
      const stat = fs.statSync(safePath)
      const ext = path.extname(safePath).toLowerCase()
      const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff', '.svg'].includes(ext)
      const extWithoutDot = ext.slice(1) || 'file'
      
      const fileInfo: FileInfo = {
        name: path.basename(safePath),
        path: reqPath,
        size: stat.size,
        type: extWithoutDot.toUpperCase(),
        mtime: stat.mtimeMs,
        isImage,
        workspacePath: safePath
      }
      binding.assertCurrent()
      return reply.code(200).send(success({ ...fileInfo, isDirectory: stat.isDirectory(), mtimeMs: stat.mtimeMs }))
    } catch (e: any) {
      const message = e?.message ?? 'Failed to get file info'
      const code = /Workspace binding|Bound workspace/.test(message) ? 40400 : 50000
      return reply.code(200).send(fail(code, `Failed to get file info: ${message}`))
    }
  })

  // GET /workspace/file/content
  fastify.get<{ Querystring: { sessionId?: string; path: string; expectedRoot?: string; bindingEpoch?: string } }>('/workspace/file/content', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    const reqPath = request.query.path
    if (!reqPath) return reply.code(200).send(fail(40001, 'path is required'))

    try {
      const binding = workspaceManager.bindingReadGuard({ tenantId, sessionId }, expectedBinding(request))
      const safePath = workspaceManager.resolveSafePathForSnapshot({ tenantId, sessionId }, binding.snapshot, reqPath)
      if (!fs.existsSync(safePath)) return reply.code(200).send(fail(40400, 'File not found'))
      
      const stat = await fsp.stat(safePath)
      const ext = path.extname(safePath).toLowerCase().slice(1)
      // Match the embedded service's NUL-byte probe while recognizing common
      // media formats whose first sample may contain no NUL byte at all.
      const sample = Buffer.alloc(Math.min(BINARY_SAMPLE_BYTES, stat.size))
      const sampleHandle = await fsp.open(safePath, 'r')
      try {
        if (sample.length > 0) await sampleHandle.read(sample, 0, sample.length, 0)
      } finally { await sampleHandle.close() }
      const isBinary = sample.includes(0) || KNOWN_BINARY_EXTENSIONS.has(ext)
      const identity = { root: binding.snapshot.root, bindingEpoch: binding.snapshot.epoch }

      if (isBinary) {
        if (stat.size > MAX_BINARY_BYTES) {
          binding.assertCurrent()
          return reply.code(200).send(success({ content: '', isBinary, totalSize: stat.size, tooLarge: true, truncated: false, ...identity }))
        }
        const content = await fsp.readFile(safePath, 'base64')
        binding.assertCurrent()
        return reply.code(200).send(success({ content, isBinary, totalSize: stat.size, tooLarge: false, truncated: false, ...identity }))
      } else {
        // 文本文件：只限制大小（500KB），不限制行数
        const MAX_TEXT_SIZE = 500 * 1024 // 500KB
        const originalSize = stat.size
        let content: string
        let originalLength: number
        if (originalSize <= MAX_TEXT_SIZE) {
          content = await fsp.readFile(safePath, 'utf-8')
          originalLength = content.length
        } else {
          // Keep the historical 500,000 decoded-character contract without
          // decoding the complete file merely to discard its suffix.
          const readBytes = Math.min(originalSize, MAX_TEXT_SIZE * 4)
          const buffer = Buffer.alloc(readBytes)
          const contentHandle = await fsp.open(safePath, 'r')
          try { await contentHandle.read(buffer, 0, readBytes, 0) } finally { await contentHandle.close() }
          const decoded = new StringDecoder('utf8').end(buffer)
          originalLength = originalSize === readBytes ? decoded.length : decoded.length + originalSize - readBytes
          content = decoded
        }

        const truncated = content.length > MAX_TEXT_SIZE
        if (truncated) {
          content = content.slice(0, MAX_TEXT_SIZE) + '\n\n... (截断，完整大小: ' + originalSize + ' 字节)'
        }

        binding.assertCurrent()
        return reply.code(200).send(success({ content, isBinary, totalSize: stat.size, tooLarge: false, originalLength, truncated, ...identity }))
      }
    } catch (e: any) {
      return reply.code(200).send(fail(50000, `Failed to read file: ${e.message}`))
    }
  })

  // GET /workspace/file/thumbnail - 返回有界 WebP 缩略图，避免普通浏览拉取整张原图
  fastify.get<{ Querystring: { sessionId?: string; path?: string; expectedRoot?: string; bindingEpoch?: string } }>('/workspace/file/thumbnail', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    const reqPath = request.query.path
    if (!reqPath) return reply.code(400).send(fail(40001, 'path is required'))

    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request, expectedBinding(request, {
        root: request.query.expectedRoot,
        epoch: request.query.bindingEpoch,
      }))
      const safePath = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, reqPath)
      const mimeType = thumbnailMimeForPath(safePath)
      if (!mimeType) return reply.code(422).send(fail(42200, '此图片格式暂不支持生成缩略图，可选择查看原图'))

      const stat = await fsp.lstat(safePath, { bigint: true }).catch(() => undefined)
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) return reply.code(404).send(fail(40400, 'File not found'))
      if (stat.size <= 0n || stat.size > BigInt(MAX_RESULT_ASSET_BYTES)) {
        return reply.code(422).send(fail(42200, '图片大小超过缩略图处理限制，可选择查看原图'))
      }
      binding.assertCurrent()
      const cacheHash = workspaceThumbnailKey(safePath, stat)
      const thumb = await workspaceThumbnailCache.getOrCreate(tenantId, cacheHash, mimeType, async () => {
        binding.assertCurrent()
        const currentStat = await fsp.lstat(safePath, { bigint: true })
        if (!currentStat.isFile() || currentStat.isSymbolicLink() || currentStat.size > BigInt(MAX_RESULT_ASSET_BYTES)) {
          throw new Error('File changed or unavailable')
        }
        return await fsp.readFile(safePath)
      })
      binding.assertCurrent()
      return reply
        .code(200)
        .header('Content-Type', thumb.mimeType)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Image-Width', String(thumb.width))
        .header('X-Image-Height', String(thumb.height))
        .header('X-Thumb-Width', String(thumb.thumbWidth))
        .header('X-Thumb-Height', String(thumb.thumbHeight))
        .send(thumb.bytes)
    } catch (error: any) {
      if (error instanceof ImageThumbnailError) {
        const status = error.reason === 'decoder_unavailable' ? 503 : 422
        return reply.code(status).send(fail(status * 100, error.message))
      }
      const message = error instanceof Error ? error.message : String(error)
      const status = /binding|mismatch|stale|outside|traversal/i.test(message) ? 409 : 404
      return reply.code(status).send(fail(status * 100, `Failed to read thumbnail: ${message}`))
    }
  })

  // GET /workspace/image - 直接返回图片二进制流，用于 <img src="..."> 展示
  fastify.get<{ Querystring: { sessionId?: string; path: string } }>('/workspace/image', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.query.sessionId || 'default'
    const reqPath = request.query.path
    if (!reqPath) return reply.code(400).send('path is required')

    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const safePath = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, reqPath)
      if (!fs.existsSync(safePath)) return reply.code(404).send('File not found')

      const ext = path.extname(safePath).toLowerCase()
      const mimeMap: Record<string, string> = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
      }
      const mime = mimeMap[ext] ?? 'application/octet-stream'
      const buffer = fs.readFileSync(safePath)
      binding.assertCurrent()
      return reply.code(200).header('Content-Type', mime).header('Cache-Control', 'no-store').send(buffer)
    } catch (e: any) {
      return reply.code(500).send(`Failed to read image: ${e.message}`)
    }
  })

  // DELETE /workspace/recent/:sessionId
  fastify.delete<{ Params: { sessionId: string } }>('/workspace/recent/:sessionId', async (request, reply) => {
    const tenantId = getTenantId(request)
    const sessionId = request.params.sessionId
    let release: (() => void) | undefined
    try {
      const context = { tenantId, sessionId }
      release = enterScratch([context], true)
      const dir = await checkedScratch(context)
      const selectedRoot = workspaceManager.getBoundDirectory(context)
      // A selected project is user-owned and must never be deleted by the
      // legacy "remove recent session" endpoint. Forget only the binding.
      if (selectedRoot && !sameCanonicalPath(selectedRoot, dir)) workspaceManager.clearBinding(context)
      await fsp.rm(dir, { recursive: true, force: true })
      return reply.code(200).send(success({ deleted: !fs.existsSync(dir), workspacePreserved: Boolean(selectedRoot) }))
    } catch (e: any) {
      if (e instanceof AttachmentError) return reply.send(fail(e.code, e.message))
      return reply.code(200).send(fail(50000, `Failed to delete workspace: ${e.message}`))
    } finally { release?.() }
  })

  // POST /workspace/rename
  fastify.post<{ Body: { oldName: string, newName: string } }>('/workspace/rename', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { oldName, newName } = request.body
    if (!oldName || !newName) return reply.code(200).send(fail(40001, 'oldName and newName are required'))
    
    const oldContext = { tenantId, sessionId: oldName }
    const newContext = { tenantId, sessionId: newName }
    let release: (() => void) | undefined
    try {
      release = enterScratch([oldContext, newContext], true)
      const [oldPath, newPath] = await Promise.all([checkedScratch(oldContext), checkedScratch(newContext)])
      const selectedRoot = workspaceManager.getBoundDirectory(oldContext)
      const hasScratch = fs.existsSync(oldPath)
      if (!selectedRoot && !hasScratch) return reply.send(fail(40400, 'Workspace not found'))
      if (fs.existsSync(newPath) || workspaceManager.getBoundDirectory(newContext)) return reply.send(fail(40000, 'Target name already exists'))

      // Move private files even for bound sessions; never rename the project.
      if (hasScratch) fs.renameSync(oldPath, newPath)
      try {
        if (selectedRoot) workspaceManager.renameBoundDirectory(oldContext, newContext)
      } catch (error) {
        if (hasScratch) fs.renameSync(newPath, oldPath)
        throw error
      }
      
      const db = getDb()
      // Update all relevant tables where session_id is used
      await db.execute({ sql: 'UPDATE conversations SET session_id = ? WHERE tenant_id = ? AND session_id = ?', args: [newName, tenantId, oldName] })
      await db.execute({ sql: 'UPDATE memories SET session_id = ? WHERE tenant_id = ? AND session_id = ?', args: [newName, tenantId, oldName] })
      // await db.execute({ sql: 'UPDATE jobs SET tenant_id = ? WHERE tenant_id = ?', args: [newName, oldName] }) // Actually jobs table doesn't have session_id, only tenant_id, so let's skip jobs or handle it differently if needed. We'll just skip tasks/jobs update since it's not strictly tied to session_id in schema.

      return reply.code(200).send(success(true))
    } catch (e: any) {
      if (e instanceof AttachmentError) return reply.send(fail(e.code, e.message))
      return reply.code(200).send(fail(50000, `Failed to rename workspace: ${e.message}`))
    } finally { release?.() }
  })

  // POST /workspace/file
  const uploadLease = { waitMs: 3000, leaseKind: 'in-process' } as const
  function uploadConflict(error: { code?: string; message?: string; ownerMetadataError?: string }) {
    if (error.code === 'WORKSPACE_LEASE_BUSY') return error.ownerMetadataError
      ? fail(40903, 'WORKSPACE_RECOVERY_REQUIRED') : fail(40901, 'WORKSPACE_LEASE_BUSY')
    if (/workspace binding changed/i.test(error.message ?? '')) return fail(40902, 'WORKSPACE_BINDING_CHANGED')
    return undefined
  }
  fastify.post<{ Body: { sessionId: string; path: string; content: string; encoding?: 'utf-8' | 'base64' } }>('/workspace/file', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, path: filePath, content, encoding = 'utf-8' } = request.body
    if (!sessionId || !filePath || content === undefined) {
      return reply.code(200).send(fail(40001, 'sessionId, path, and content are required'))
    }

    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const buffer = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf-8')
      let writtenTarget: string | undefined
      await workspaceManager.withBindingLease(context, binding.snapshot, async lease => {
        const safePath = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, filePath)
        await withFileLocks([safePath], async ([target]) => {
          workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, target)
          lease.assertCurrent()
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, buffer)
          writtenTarget = target
        })
        lease.assertCurrent()
      }, encoding === 'base64' && filePath.startsWith('.ae/attachments/') ? uploadLease : 0)
      const mimeType = writtenTarget ? thumbnailMimeForPath(writtenTarget) : undefined
      if (writtenTarget && mimeType && buffer.length > 0 && buffer.length <= MAX_RESULT_ASSET_BYTES) {
        const stat = await fsp.lstat(writtenTarget, { bigint: true }).catch(() => undefined)
        if (stat?.isFile() && !stat.isSymbolicLink()) {
          await workspaceThumbnailCache.warm(tenantId, workspaceThumbnailKey(writtenTarget, stat), mimeType, buffer)
        }
      }
      return reply.code(200).send(success({ path: filePath, size: buffer.length }))
    } catch (e: any) {
      const conflict = encoding === 'base64' && filePath.startsWith('.ae/attachments/') && uploadConflict(e)
      return reply.code(200).send(conflict || fail(50000, `Failed to write file: ${e.message}`))
    }
  })

  fastify.post<{ Body: { sessionId: string; srcPath: string; destPath: string } }>('/workspace/file/copy', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, srcPath, destPath } = request.body
    if (!sessionId || !srcPath || !destPath) return reply.code(200).send(fail(40001, 'sessionId, srcPath and destPath are required'))
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      await workspaceManager.withBindingLease(context, binding.snapshot, async lease => {
        const source = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, srcPath)
        const destination = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, destPath)
        if (!fs.existsSync(source)) throw Object.assign(new Error('Source not found'), { statusCode: 40400 })
        if (fs.existsSync(destination)) throw Object.assign(new Error('Destination already exists'), { statusCode: 40000 })
        lease.assertCurrent()
        await fsp.mkdir(path.dirname(destination), { recursive: true })
        await fsp.cp(source, destination, { recursive: true, errorOnExist: true })
        lease.assertCurrent()
      })
      return reply.code(200).send(success({ path: destPath }))
    } catch (e: any) {
      if (e?.statusCode === 40400 || e?.statusCode === 40000) return reply.code(200).send(fail(e.statusCode, e.message))
      return reply.code(200).send(fail(50000, `Failed to copy: ${e?.message ?? e}`))
    }
  })

  fastify.get('/attachments/capabilities', async () => success({ independent: true }))

  // A streaming, scratch-only endpoint. No binding, epoch or client-supplied tenant.
  fastify.post('/attachments', async (request, reply) => {
    const invalid = new AttachmentError(40001, 'Expected sessionId and path followed by one file')
    let release: (() => void) | undefined
    try {
      if (!request.isMultipart() || Object.keys(request.query ?? {}).length) throw invalid
      if (Number(request.headers['content-length']) > MAX_ATTACHMENT_BYTES + 16384) throw new AttachmentError(41300, 'Attachment too large')
      const signal = disconnectSignal(reply)
      const parts = request.parts({ limits: { files: 1, fields: 2, parts: 3, fieldSize: 512, fieldNameSize: 32, fileSize: MAX_ATTACHMENT_BYTES + 1 } })
      const tenantId = getTenantId(request)
      let sessionId: string | undefined, relative: string | undefined
      for await (const part of parts) {
        if (part.type === 'field') {
          if (part.valueTruncated || part.fieldnameTruncated || typeof part.value !== 'string' || !part.value) throw invalid
          if (part.fieldname === 'sessionId' && !sessionId) {
            sessionId = part.value
            release = enterScratch([{ tenantId, sessionId }])
          } else if (part.fieldname === 'path' && !relative) relative = part.value
          else throw invalid
          continue
        }
        try {
          if (part.fieldname !== 'file' || !sessionId || !relative) throw invalid
          const result = await storeAttachment({ tenantId, sessionId }, relative, part.file, async () => {
            if (!(await parts.next()).done) throw invalid
          }, signal)
          return reply.send(success(result))
        } finally { if (!part.file.destroyed) part.file.resume() }
      }
      throw invalid
    } catch (e: any) {
      if (e instanceof AttachmentError) return reply.send(fail(e.code, e.message))
      if (e.code === 'FST_REQ_FILE_TOO_LARGE') return reply.send(fail(41300, 'Attachment too large'))
      if (!e.code || e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.code.startsWith('FST_')) return reply.send(fail(invalid.code, invalid.message))
      return reply.send(fail(50000, 'Failed to store attachment'))
    } finally { release?.() }
  })

  // POST /workspace/upload — multipart 文件上传，保留二进制完整性
  fastify.post('/workspace/upload', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    
    try {
      const data = await request.file()
      if (!data) {
        return reply.code(200).send(fail(40001, 'No file uploaded'))
      }

      const sessionId = (data.fields as any)?.sessionId?.value ?? 'default'
      const uploadPath = (data.fields as any)?.path?.value
      if (!uploadPath) {
        return reply.code(200).send(fail(40001, 'path field is required'))
      }

      const expectedRoot = (data.fields as Record<string, { value?: unknown }> | undefined)?.expectedRoot?.value
      const bindingEpoch = (data.fields as Record<string, { value?: unknown }> | undefined)?.bindingEpoch?.value
      const { context, binding } = captureWorkspace(tenantId, sessionId, request, expectedBinding(request, { root: expectedRoot, epoch: bindingEpoch }))
      const chunks: Buffer[] = []
      for await (const chunk of data.file) {
        chunks.push(chunk)
      }
      const buffer = Buffer.concat(chunks)
      let writtenTarget: string | undefined
      await workspaceManager.withBindingLease(context, binding.snapshot, async lease => {
        const safePath = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, uploadPath)
        await withFileLocks([safePath], async ([target]) => {
          workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, target)
          lease.assertCurrent()
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, buffer)
          writtenTarget = target
        })
        lease.assertCurrent()
      }, uploadLease)
      const mimeType = writtenTarget ? thumbnailMimeForPath(writtenTarget) : undefined
      if (writtenTarget && mimeType && buffer.length > 0 && buffer.length <= MAX_RESULT_ASSET_BYTES) {
        const stat = await fsp.lstat(writtenTarget, { bigint: true }).catch(() => undefined)
        if (stat?.isFile() && !stat.isSymbolicLink()) {
          await workspaceThumbnailCache.warm(tenantId, workspaceThumbnailKey(writtenTarget, stat), mimeType, buffer)
        }
      }
      return reply.code(200).send(success({ path: uploadPath, size: buffer.length, filename: data.filename }))
    } catch (e: any) {
      return reply.code(200).send(uploadConflict(e) ?? fail(50000, `Failed to upload file: ${e.message}`))
    }
  })

  // ── NEW: POST /workspace/file/create — 创建空文件 ──────────────────────────
  fastify.post<{ Body: { sessionId: string; path: string } }>('/workspace/file/create', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const { sessionId, path: filePath } = request.body
    if (!sessionId || !filePath) return reply.code(200).send(fail(40001, 'sessionId and path are required'))
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const created = await workspaceManager.withBindingCommit(context, binding.snapshot, async lease => {
        const safePath = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, filePath)
        return withFileLocks([safePath], async ([target]) => {
          workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, target)
          lease.assertCurrent()
          fs.mkdirSync(path.dirname(target), { recursive: true })
          try { fs.writeFileSync(target, '', { flag: 'wx' }); return true }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
            throw error
          }
        })
      }, { signal: disconnectSignal(reply), operation: 'workspace.file.create' })
      if (!created) return reply.code(200).send(fail(40000, 'File already exists'))
      return reply.code(200).send(success({ path: filePath }))
    } catch (e: any) {
      return reply.code(200).send(fail(50000, `Failed to create file: ${e.message}`))
    }
  })

  // ── NEW: POST /workspace/folder/create — 创建目录 ──────────────────────────
  fastify.post<{ Body: { sessionId: string; path: string } }>('/workspace/folder/create', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const { sessionId, path: folderPath } = request.body
    if (!sessionId || !folderPath) return reply.code(200).send(fail(40001, 'sessionId and path are required'))
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      await workspaceManager.withBindingCommit(context, binding.snapshot, async lease => {
        const safePath = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, folderPath)
        if (fs.existsSync(safePath)) throw Object.assign(new Error('Folder already exists'), { statusCode: 40000 })
        lease.assertCurrent()
        fs.mkdirSync(safePath, { recursive: true })
        lease.assertCurrent()
      }, { signal: disconnectSignal(reply), operation: 'workspace.folder.create' })
      return reply.code(200).send(success({ path: folderPath }))
    } catch (e: any) {
      if (e?.statusCode === 40000) return reply.code(200).send(fail(40000, e.message))
      return reply.code(200).send(fail(50000, `Failed to create folder: ${e.message}`))
    }
  })

  // ── NEW: POST /workspace/file/trash — 移至系统回收站 ──────────────────────
  fastify.post<{ Body: { sessionId: string; path: string } }>('/workspace/file/trash', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, path: filePath } = request.body
    if (!sessionId || !filePath) return reply.code(200).send(fail(40001, 'sessionId and path are required'))
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      return await workspaceManager.withBindingLease(context, binding.snapshot, async lease => {
        const safePath = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, filePath)
        return withFileLocks([safePath], async () => {
          lease.assertCurrent()
          if (!fs.existsSync(safePath)) return reply.code(200).send(fail(40400, 'File not found'))
          let movedToTrash = false
          try {
            // @ts-expect-error trash may not be installed
            const { default: trash } = await import('trash')
            await trash(safePath)
            movedToTrash = true
          } catch {
            movedToTrash = false
          }
          if (movedToTrash) return reply.code(200).send(success({ success: true }))
          lease.assertCurrent()
          fs.rmSync(safePath, { recursive: true, force: true })
          lease.assertCurrent()
          return reply.code(200).send(success({ success: true, fallback: 'permanent_delete' }))
        })
      })
    } catch (e: any) {
      return reply.code(200).send(fail(50000, `Failed to delete: ${e.message}`))
    }
  })

  // ── NEW: POST /workspace/file/move — 移动/重命名文件 ─────────────────────
  fastify.post<{ Body: { sessionId: string; srcPath: string; destPath: string } }>('/workspace/file/move', async (request, reply) => {
    const tenantId = getTenantId(request)
    const { sessionId, srcPath, destPath } = request.body
    if (!sessionId || !srcPath || !destPath) return reply.code(200).send(fail(40001, 'sessionId, srcPath and destPath are required'))
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      return await workspaceManager.withBindingLease(context, binding.snapshot, async lease => {
        const safeSrc = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, srcPath)
        const safeDest = workspaceManager.resolveSafePathForSnapshot(context, lease.snapshot, destPath)
        return withFileLocks([safeSrc, safeDest], async () => {
          lease.assertCurrent()
          if (!fs.existsSync(safeSrc)) return reply.code(200).send(fail(40400, 'Source not found'))
          if (fs.existsSync(safeDest)) return reply.code(200).send(fail(40000, 'Destination already exists'))
          const destDir = path.dirname(safeDest)
          if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true })
          await fsp.rename(safeSrc, safeDest)
          lease.assertCurrent()
          return reply.code(200).send(success({ path: destPath }))
        })
      })
    } catch (e: any) {
      return reply.code(200).send(fail(50000, `Failed to move: ${e.message}`))
    }
  })

  // ── NEW: POST /workspace/file/format — prettier/eslint 格式化 ───────────
  fastify.post<{ Body: { sessionId: string; path: string; content: string } }>('/workspace/file/format', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const { sessionId, path: filePath, content } = request.body
    if (!sessionId || !filePath || content === undefined) return reply.code(200).send(fail(40001, 'Required fields missing'))
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const safePath = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, filePath)
      const workspaceRoot = binding.snapshot.root

      // Try prettier first
      try {
        // Check if prettier config exists in workspace root
        const prettierConfigs = ['.prettierrc', '.prettierrc.json', '.prettierrc.js', 'prettier.config.js', '.prettierrc.yaml']
        const hasPrettier = prettierConfigs.some(c => fs.existsSync(path.join(workspaceRoot, c)))
        if (hasPrettier) {
          const { stdout } = await execFileAsync(
            'npx', ['prettier', '--stdin-filepath', safePath],
            { input: content, cwd: workspaceRoot, timeout: 10000 } as any
          )
          binding.assertCurrent()
          return reply.code(200).send(success({ content: stdout }))
        }
        } catch { /* prettier not available or failed */ }

      // Return as-is if no formatter is available.  The binding is checked
      // before the response so a workspace switch cannot return a stale edit.
      binding.assertCurrent()
      return reply.code(200).send(success({ content }))
    } catch (e: any) {
      return reply.code(200).send(fail(40900, e?.message ?? 'Workspace binding changed; retry the operation'))
    }
  })

  // ── GET /workspace/file/download — 文件下载（返回附件流，触发浏览器下载）────
  fastify.get<{ Querystring: { sessionId?: string; path: string } }>('/workspace/file/download', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const sessionId = request.query.sessionId || 'default'
    const reqPath = request.query.path
    if (!reqPath) return reply.code(400).send('path is required')
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const safePath = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, reqPath)
      if (!fs.existsSync(safePath)) return reply.code(404).send('File not found')
      const stat = fs.statSync(safePath)
      if (!stat.isFile()) return reply.code(400).send('Not a file')
      const filename = path.basename(safePath)
      const stream = fs.createReadStream(safePath)
      binding.assertCurrent()
      return reply.code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', stat.size)
        .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
        .send(stream)
    } catch (e: any) {
      return reply.code(500).send(`Download error: ${e.message}`)
    }
  })

  // ── NEW: GET /workspace/file/stream — 视频流媒体 ─────────────────────────
  fastify.get<{ Querystring: { sessionId?: string; path: string } }>('/workspace/file/stream', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const sessionId = request.query.sessionId || 'default'
    const reqPath = request.query.path
    if (!reqPath) return reply.code(400).send('path is required')
    try {
      const { context, binding } = captureWorkspace(tenantId, sessionId, request)
      const safePath = workspaceManager.resolveSafePathForSnapshot(context, binding.snapshot, reqPath)
      if (!fs.existsSync(safePath)) return reply.code(404).send('File not found')
      const ext = path.extname(safePath).toLowerCase()
      const mimeMap: Record<string, string> = {
        '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'video/ogg',
        '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
      }
      const mime = mimeMap[ext] ?? 'application/octet-stream'
      const stat = fs.statSync(safePath)
      binding.assertCurrent()
      const rangeHeader = request.headers.range
      if (rangeHeader) {
        const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-')
        const start = parseInt(startStr, 10)
        const end = endStr ? parseInt(endStr, 10) : stat.size - 1
        const chunkSize = end - start + 1
        const stream = fs.createReadStream(safePath, { start, end })
        return reply.code(206)
          .header('Content-Range', `bytes ${start}-${end}/${stat.size}`)
          .header('Accept-Ranges', 'bytes')
          .header('Content-Length', chunkSize)
          .header('Content-Type', mime)
          .send(stream)
      }
      const stream = fs.createReadStream(safePath)
      return reply.code(200)
        .header('Content-Type', mime)
        .header('Content-Length', stat.size)
        .header('Accept-Ranges', 'bytes')
        .send(stream)
    } catch (e: any) {
      return reply.code(500).send(`Stream error: ${e.message}`)
    }
  })

}
