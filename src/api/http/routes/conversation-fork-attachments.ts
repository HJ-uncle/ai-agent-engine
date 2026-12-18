import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { checkedScratch, enterScratch } from '../../../workspace/attachment-store.js'
import { withFileLocks } from '../../../shared/file-version.js'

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
  const release = enterScratch([source, target])
  try {
    for (const name of names) {
      const from = await checkedScratch(source, name, true)
      const to = await checkedScratch(target, name, true)
      await withFileLocks([from, to], async () => {
        await checkedScratch(source, name)
        // Missing legacy files do not prevent branching. Never read the project.
        const stat = await lstat(from).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        })
        if (!stat?.isFile()) return
        await checkedScratch(target, name)
        await mkdir(path.dirname(to), { recursive: true, mode: 0o700 })
        await checkedScratch(source, name)
        await checkedScratch(target, name)
        await copyFile(from, to, constants.COPYFILE_EXCL)
        written.push(to)
        copied.add(name)
      })
    }
  } finally { release() }
  return copied
}

export async function rollbackForkAttachments(target: Session, written: readonly string[]): Promise<void> {
  for (const file of written) {
    try {
      const release = enterScratch([target])
      try {
        const name = path.relative(await checkedScratch(target), file).split(path.sep).join('/')
        await withFileLocks([file], async () => unlink(await checkedScratch(target, name)))
      } finally { release() }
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
