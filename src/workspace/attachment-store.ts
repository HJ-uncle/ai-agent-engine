import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { withFileLocks } from '../shared/file-version.js'
import { workspaceManager } from './index.js'

type Session = { tenantId: string; sessionId: string }
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
export class AttachmentError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

const invalidComponent = /[\\/:*?"<>|\u0000-\u001f\u007f\ufffd]|[. ]$|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i
const attachmentName = /^.+-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?:\.[^.]+)?$/i

function scratch(session: Session): string {
  try {
    if ([session.tenantId, session.sessionId].some(id => invalidComponent.test(id))) throw new Error()
    return workspaceManager.getScratchDirectory({ tenantId: session.tenantId, sessionId: session.sessionId })
  } catch { throw new AttachmentError(40001, 'Invalid session') }
}

// Shared admission spans receipt through publication. Session removal/rename is
// exclusive and fails fast rather than queuing behind an unbounded network read.
const active = new Map<string, number>()
export function enterScratch(sessions: Session[], exclusive = false): () => void {
  const keys = new Set(sessions.map(session => {
    const root = scratch(session)
    return process.platform === 'win32' ? root.toLowerCase() : root
  }))
  for (const key of keys) {
    if (active.has(key) && (exclusive || active.get(key) === -1)) throw new AttachmentError(40905, 'SESSION_SCRATCH_BUSY')
  }
  for (const key of keys) active.set(key, exclusive ? -1 : (active.get(key) ?? 0) + 1)
  return () => {
    for (const key of keys) {
      const count = active.get(key)!
      if (count > 1) active.set(key, count - 1)
      else active.delete(key)
    }
  }
}

// Validate every existing component, including the tenant and session. Never
// resolve through a project binding, even if a legacy project file exists.
export async function checkedScratch(session: Session, relative = '', parentsOnly = false): Promise<string> {
  const root = scratch(session)
  const base = path.dirname(path.dirname(root))
  const target = path.join(root, relative)
  if (relative && (!relative.startsWith('.ae/attachments/') || relative.split('/').some(p => !p || invalidComponent.test(p)))) {
    throw new AttachmentError(40001, 'Invalid attachment path')
  }
  let cursor = base
  for (const part of ['', ...path.relative(base, target).split(path.sep)]) {
    cursor = path.join(cursor, part)
    if (parentsOnly && cursor === target) break
    const stat = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat) break
    if (cursor === target && relative ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) {
      throw new AttachmentError(40300, 'Unsafe scratch path')
    }
  }
  return target
}

export async function storeAttachment(session: Session, relative: string, file: Readable & { truncated?: boolean }, verifyEnd: () => Promise<void>, signal: AbortSignal) {
  const name = relative.slice('.ae/attachments/'.length)
  if (invalidComponent.test(name) || name.startsWith('..') || !attachmentName.test(name) || name.trim() !== name || Buffer.byteLength(name) > 255 || /%(?:25|2e|2f|5c|00)/i.test(name)) {
    throw new AttachmentError(40001, 'Invalid attachment name')
  }
  const target = await checkedScratch(session, relative, true)
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  const tempName = `.ae/attachments/.upload-${randomUUID()}.tmp`
  const temp = await checkedScratch(session, tempName)
  const handle = await open(temp, 'wx', 0o600)
  try {
    const hash = createHash('sha256')
    let size = 0
    await pipeline(file, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length
        if (size > MAX_ATTACHMENT_BYTES) throw new AttachmentError(41300, 'Attachment too large')
        hash.update(chunk)
        yield chunk
      }
    }, handle.createWriteStream(), { signal })
    if (file.truncated) throw new AttachmentError(41300, 'Attachment too large')
    await verifyEnd()
    await withFileLocks([target], async () => {
      await checkedScratch(session, tempName)
      await checkedScratch(session, relative)
      signal.throwIfAborted()
      // link publishes complete bytes atomically and cannot clobber a racing writer.
      try { await link(temp, target) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await checkedScratch(session, relative)
        const conflict = new AttachmentError(40904, 'ATTACHMENT_CONTENT_CONFLICT')
        if ((await lstat(target)).size !== size) throw conflict
        const existing = createHash('sha256')
        for await (const chunk of createReadStream(target, { signal })) existing.update(chunk)
        if (!hash.digest().equals(existing.digest())) throw conflict
      }
      await unlink(temp)
    })
    return { path: relative, size }
  } catch (error) {
    await handle.close().catch(() => {})
    await checkedScratch(session, tempName).then(file => unlink(file)).catch(() => {})
    throw error
  }
}
