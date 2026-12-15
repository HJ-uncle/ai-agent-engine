import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { workspaceManager } from '../../../workspace/index.js'

type Session = { tenantId: string; sessionId: string }

function attachmentPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const name = value.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (!name.startsWith('.ae/attachments/')) return
  if (name.split('/').some(part => !part || /[\u0000-\u001f\u007f:*?"<>|]/.test(part) || /[. ]$/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(part))) return
  return name
}

/** Only persisted attachment entries in the retained history can authorize a
 * copy. Text in a model reply is not authority to copy files out of scratch. */
export async function copyForkAttachments(
  messages: readonly { metadata?: unknown }[], source: Session, target: Session, written: string[],
): Promise<Set<string>> {
  const names = new Set<string>()
  for (const { metadata } of messages) {
    if (!metadata || typeof metadata !== 'object' || !('attachments' in metadata) || !Array.isArray(metadata.attachments)) continue
    for (const entry of metadata.attachments) {
      const name = attachmentPath(entry?.name)
      if (name) names.add(name)
    }
  }
  const copied = new Set<string>()
  if (!names.size) return copied
  const sourceRoot = workspaceManager.getScratchDirectory(source)
  const targetRoot = workspaceManager.getScratchDirectory(target)
  const sourceBinding = workspaceManager.bindingReadGuard(source)
  const targetBinding = workspaceManager.bindingReadGuard(target)
  const check = (session: Session, snapshot: typeof sourceBinding.snapshot, file: string): void => {
    workspaceManager.resolveBoundWorkspacePathForSnapshot(session, snapshot, file, { forbidSymlinkComponents: true })
  }
  for (const name of names) {
    const from = path.join(sourceRoot, name)
    const to = path.join(targetRoot, name)
    check(source, sourceBinding.snapshot, from)
    const stat = await lstat(from).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    // Missing historical/legacy attachments do not prevent branching. Never
    // search another session or copy a file from the shared project as a fallback.
    if (!stat?.isFile()) continue
    check(target, targetBinding.snapshot, to)
    await mkdir(path.dirname(to), { recursive: true })
    sourceBinding.assertCurrent()
    targetBinding.assertCurrent()
    check(source, sourceBinding.snapshot, from)
    check(target, targetBinding.snapshot, to)
    await copyFile(from, to, constants.COPYFILE_EXCL)
    written.push(to)
    copied.add(name)
    sourceBinding.assertCurrent()
    targetBinding.assertCurrent()
  }
  return copied
}

export async function rollbackForkAttachments(target: Session, written: readonly string[]): Promise<void> {
  for (const file of written) {
    try {
      workspaceManager.resolveBoundWorkspacePathForSnapshot(target, workspaceManager.getBindingSnapshot(target), file, { forbidSymlinkComponents: true })
      await unlink(file)
    } catch { /* best effort; never delete pre-existing files or follow links */ }
  }
}

/** Rewrite only the documented relative endpoint, not URLs at arbitrary origins.
 * Decode for matching, then emit a canonical path in the branch's own scope. */
export function rebindForkAttachmentLinks(text: string, sourceId: string, targetId: string, copied: ReadonlySet<string>): string {
  if (!copied.size) return text
  return text.replace(/(^|[\s(<"'`])(\/api\/v1\/workspace\/file\/download\?[^\s<>"'`()]+)/g, (original, prefix: string, href: string) => {
    const query = href.slice(href.indexOf('?') + 1)
    if (/[#]/.test(query) || /%(?![a-f\d]{2})/i.test(query)) return original
    const params = new URLSearchParams(query)
    if (params.getAll('sessionId').length !== 1 || params.get('sessionId') !== sourceId || params.getAll('path').length !== 1) return original
    const name = attachmentPath(params.get('path'))
    if (!name || !copied.has(name)) return original
    return `${prefix}/api/v1/workspace/file/download?${new URLSearchParams({ sessionId: targetId, path: name })}`
  })
}
