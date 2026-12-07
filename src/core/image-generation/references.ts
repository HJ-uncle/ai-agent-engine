import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import type { AgentContext } from '../agent-context/types.js'
import { normalizedAttachmentSource, type ChatAttachmentInput } from '../attachment-input.js'
import { INVALID_IMAGE_EDIT_BASE, type ImageEditBase } from '../model-kind.js'
import { canonicalFilePathSync } from '../../shared/file-version.js'
import { workspaceManager } from '../../workspace/index.js'
import type { WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { finalResults } from '../../storage/results/index.js'
import { throwIfAborted } from '../utils/abort.js'
import { imageExtension, ImageGenerationError, MAX_IMAGE_REFERENCES, MAX_IMAGE_REFERENCE_BYTES, type ImageReference } from './client.js'
import { ImageOutputVerificationError, MAX_IMAGE_EDGE, verifyGeneratedImage } from './verified-output.js'

export type { ImageReference } from './client.js'
type WorkspaceScope = Parameters<typeof workspaceManager.bindingReadGuard>[0]
const error = (text: string): never => { throw new ImageGenerationError(text) }
const types = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const
export const isSupportedImageAttachment = (file: ChatAttachmentInput): boolean =>
  /^(image\/(png|jpeg|webp))$/i.test(file.type ?? '') || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.displayName ?? file.name))

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const normalizePathKey = (value: string): string => {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
const isContainedPath = (base: string, target: string): boolean => {
  const relative = path.relative(normalizePathKey(base), normalizePathKey(target))
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

async function readVerifiedImageBytes(
  safe: string,
  verifyResolvedPath: () => string,
  name: string,
  expectedMimeType: string | undefined,
  check: () => void,
  unreadableMessage: string
): Promise<{ name: string; bytes: Buffer; mimeType: (typeof types)[keyof typeof types]; sha256: string }> {
  check()
  let bytes: Buffer
  try {
    const before = await fs.lstat(safe, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink()) return error('参考图必须是当前工作区内的普通文件。')
    const handle = await fs.open(safe, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      const st = await handle.stat({ bigint: true })
      if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev || st.size <= 0n) return error(`参考图「${name}」不可读取或为空文件。`)
      if (st.size > BigInt(MAX_IMAGE_REFERENCE_BYTES)) {
        const sizeMiB = (Number(st.size) / (1024 * 1024)).toFixed(1)
        return error(`参考图「${name}」大小为 ${sizeMiB} MiB，超过单张参考图 32 MiB 上限。`)
      }
      // Bound allocations even if a file is replaced or grows while being read.
      bytes = Buffer.alloc(Number(st.size)); let at = 0
      while (at < bytes.length) { const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at); if (!bytesRead) return error('参考图读取不完整，请重新添加。'); at += bytesRead }
      const now = await fs.lstat(safe, { bigint: true })
      if (now.isSymbolicLink() || now.dev !== st.dev || now.ino !== st.ino || now.size !== st.size || now.ctimeNs !== st.ctimeNs || safe !== verifyResolvedPath()) return error('参考图已变化，请重新添加。')
    } finally { await handle.close() }
  } catch (cause) { if (cause instanceof ImageGenerationError) throw cause; return error(unreadableMessage) }
  check()
  const ext = imageExtension(bytes)
  if (!ext || (expectedMimeType && expectedMimeType.toLowerCase() !== types[ext])) return error('参考图格式与文件内容不符，请上传有效的 PNG、JPEG 或 WebP。')
  try {
    await verifyGeneratedImage(bytes, ext)
  } catch (cause) {
    if (cause instanceof ImageOutputVerificationError) {
      if (cause.reason === 'dimensions') {
        const dim = cause.width && cause.height ? `（${cause.width}×${cause.height}）` : ''
        return error(`参考图「${name}」尺寸过大${dim}，最多支持 1677 万像素且单边不超过 ${MAX_IMAGE_EDGE} 像素。`)
      }
      if (cause.reason === 'decoder_unavailable') {
        return error(`图片解码组件不可用，无法校验参考图「${name}」，请检查引擎安装。`)
      }
    }
    return error(`参考图「${name}」文件内容损坏或无法解码，请更换有效的 PNG、JPEG 或 WebP 图片。`)
  }
  return { name, bytes, mimeType: types[ext], sha256: sha256Hex(bytes) }
}

async function readVerifiedAttachmentImage(
  scope: WorkspaceScope,
  guard: ReturnType<typeof workspaceManager.bindingReadGuard>,
  file: ChatAttachmentInput,
  check: () => void
): Promise<{ name: string; bytes: Buffer; mimeType: (typeof types)[keyof typeof types]; sha256: string }> {
  check()
  if (typeof file.name !== 'string' || !file.name.trim()) return error(INVALID_IMAGE_EDIT_BASE)
  if (!isSupportedImageAttachment(file)) return error('参考图仅支持 PNG、JPEG 或 WebP，请移除其他文件。')
  if (file.content !== undefined || file.encoding !== undefined) return error('参考图需要作为当前会话的图片附件上传。')
  let safe: string
  try { safe = workspaceManager.resolveSafePathForSnapshot(scope, guard.snapshot, file.name) }
  catch { return error('参考图必须是当前工作区内的普通文件。') }
  const name = path.basename((file.displayName || file.name).replace(/\\/g, '/'))
  return readVerifiedImageBytes(
    safe,
    () => workspaceManager.resolveSafePathForSnapshot(scope, guard.snapshot, file.name),
    name,
    file.type,
    check,
    '无法读取本轮参考图，请重新添加图片。'
  )
}

async function resolveContainedReferencePath(
  ctx: AgentContext,
  guard: ReturnType<typeof workspaceManager.bindingReadGuard>,
  rawPath: string
): Promise<{ safe: string; canonical: string }> {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed) || /^(?:[a-z][a-z0-9+.-]*:\/\/|data:)/i.test(trimmed)) {
    return error('referencePaths 只允许当前工作区内的本地文件路径。')
  }
  let safe: string
  try { safe = workspaceManager.resolveSafePathForSnapshot(ctx, guard.snapshot, trimmed) }
  catch { return error(`参考图路径不在当前工作区内：${trimmed}`) }
  let canonical: string
  try { canonical = await fs.realpath(safe) }
  catch { return error(`无法读取指定的参考图路径：${trimmed}`) }
  const rawRoots = [...new Set([guard.snapshot.root, workspaceManager.getScratchDirectory(ctx), ...workspaceManager.getPaths(ctx)])]
  const allowedRoots = await Promise.all(rawRoots.map(root => fs.realpath(root).catch(() => canonicalFilePathSync(root))))
  if (!allowedRoots.some(root => isContainedPath(root, canonical))) {
    return error(`参考图路径不在当前工作区内：${trimmed}`)
  }
  return { safe, canonical }
}

/** Pre-admission verification of an explicit base attachment against the bound workspace snapshot. */
export async function verifyImageEditBaseAttachment(
  scope: WorkspaceScope,
  binding: Readonly<WorkspaceBindingSnapshot>,
  file: ChatAttachmentInput,
  base: ImageEditBase,
  signal?: AbortSignal
): Promise<void> {
  const guard = workspaceManager.bindingReadGuard(scope, binding)
  const check = () => { throwIfAborted(signal); guard.assertCurrent() }
  const verified = await readVerifiedAttachmentImage(scope, guard, file, check)
  if (verified.sha256 !== base.sha256) return error(INVALID_IMAGE_EDIT_BASE)
}

/** Read admitted turn attachments and/or explicitly bound workspace referencePaths. URLs and out-of-workspace files are rejected. */
export async function resolveImageInputs(
  ctx: AgentContext,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] | undefined,
  useLastImage = false,
  imageEditBase?: ImageEditBase,
  referencePaths?: readonly string[]
): Promise<ImageReference[]> {
  const files = attachments ?? [], explicitPaths = referencePaths?.filter(Boolean) ?? [], result: ImageReference[] = []
  if (!explicitPaths.length && files.length > MAX_IMAGE_REFERENCES) return error('最多添加 4 张参考图。')
  if (explicitPaths.length > MAX_IMAGE_REFERENCES) return error('最多添加 4 张参考图。')
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  const check = () => { throwIfAborted(ctx.signal); guard.assertCurrent() }; check()
  let total = 0

  const appendVerifiedAttachment = async (file: ChatAttachmentInput, isExplicitBase: boolean): Promise<void> => {
    const { name, bytes, mimeType, sha256 } = await readVerifiedAttachmentImage(ctx, guard, file, check)
    if (isExplicitBase && sha256 !== imageEditBase!.sha256) return error(INVALID_IMAGE_EDIT_BASE)
    // A canvas selection identifies a particular immutable original. Identical bytes from a disk upload
    // or a different generation are independent references, even if their pixels happen to match.
    const verifiedCanvas = file.sourceImage && await finalResults.verifiedImageReference(ctx, file.sourceImage, bytes)
    check()
    if (file.sourceImage && !verifiedCanvas) return error('所选画布原图已变化或不可读取，请从画布重新加入原图。')
    const reusableCanvasAttachment = verifiedCanvas?.isInput && verifiedCanvas.sourceAttachment &&
      verifiedCanvas.sourceImage.runId === file.sourceImage?.runId && verifiedCanvas.sourceImage.assetId === file.sourceImage?.assetId
      ? verifiedCanvas.sourceAttachment
      : undefined
    const sourceImage = reusableCanvasAttachment ? undefined : verifiedCanvas?.sourceImage
    if (sourceImage && result.some(entry => entry.sourceImage?.runId === sourceImage.runId && entry.sourceImage.assetId === sourceImage.assetId && entry.bytes.equals(bytes))) return
    // The original bytes just validated belong to this message and this one admitted attachment. An
    // ambiguous/reused client ID is not proof, even if display names and hashes happen to match.
    const id = file.attachmentId
    const hasUniqueId = typeof id === 'string' && id.length > 0 && id.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(id) && files.filter(f => f.attachmentId === id).length === 1
    let sourceAttachment: ImageReference['sourceAttachment']
    if (reusableCanvasAttachment) {
      sourceAttachment = reusableCanvasAttachment
    } else if (hasUniqueId && !sourceImage) {
      const claimed = normalizedAttachmentSource(file.sourceAttachment)
      const reusable = claimed && await finalResults.sourceForAttachmentReference(ctx, claimed, bytes, mimeType)
      check()
      sourceAttachment = reusable ?? (ctx.userMessageId ? { messageId: ctx.userMessageId, attachmentId: id } : undefined)
    } else if (hasUniqueId && ctx.userMessageId) {
      sourceAttachment = { messageId: ctx.userMessageId, attachmentId: id }
    }
    if (!sourceImage && sourceAttachment && result.some(entry => !entry.sourceImage && entry.sourceAttachment?.messageId === sourceAttachment.messageId && entry.sourceAttachment.attachmentId === sourceAttachment.attachmentId && entry.bytes.equals(bytes))) return
    if (result.length >= MAX_IMAGE_REFERENCES || total + bytes.length > MAX_IMAGE_REFERENCE_BYTES) return error('包括上一张图在内，最多使用 4 张参考图，合计不能超过 32 MiB。')
    total += bytes.length; result.push({ name, bytes, mimeType, ...(sourceImage ? { sourceImage } : {}), ...(sourceAttachment ? { sourceAttachment } : {}) })
  }

  if (explicitPaths.length > 0) {
    const seenCanonicalPaths = new Set<string>()
    const attachmentByPath = new Map<string, ChatAttachmentInput>()
    for (const file of files) {
      if (!file.name?.trim()) continue
      try {
        const resolved = workspaceManager.resolveSafePathForSnapshot(ctx, guard.snapshot, file.name)
        const canonical = await fs.realpath(resolved).catch(() => canonicalFilePathSync(resolved))
        const key = normalizePathKey(canonical)
        if (!attachmentByPath.has(key)) attachmentByPath.set(key, file)
      } catch { /* ignore unresolvable attachment while indexing */ }
    }

    if (imageEditBase) {
      const baseMatches = files.filter(file => file.attachmentId === imageEditBase.attachmentId)
      if (baseMatches.length !== 1) return error(INVALID_IMAGE_EDIT_BASE)
      const baseFile = baseMatches[0]
      await appendVerifiedAttachment(baseFile, true)
      try {
        const baseSafe = workspaceManager.resolveSafePathForSnapshot(ctx, guard.snapshot, baseFile.name)
        const baseCanonical = await fs.realpath(baseSafe).catch(() => canonicalFilePathSync(baseSafe))
        seenCanonicalPaths.add(normalizePathKey(baseCanonical))
      } catch { /* base already verified above */ }
    } else if (useLastImage) {
      try { const image = await finalResults.latestGeneratedImage(ctx); result.push(image); total += image.bytes.length }
      catch { check(); return error('当前会话没有可读取的上一张生成图，请添加要修改的原图。') }
    }

    for (const rawPath of explicitPaths) {
      const { safe, canonical } = await resolveContainedReferencePath(ctx, guard, rawPath)
      const pathKey = normalizePathKey(canonical)
      if (seenCanonicalPaths.has(pathKey)) continue
      seenCanonicalPaths.add(pathKey)

      const matchedAttachment = attachmentByPath.get(pathKey)
      if (matchedAttachment) {
        await appendVerifiedAttachment(matchedAttachment, false)
        continue
      }

      const name = path.basename(canonical)
      const { bytes, mimeType } = await readVerifiedImageBytes(
        safe,
        () => workspaceManager.resolveSafePathForSnapshot(ctx, guard.snapshot, rawPath.trim()),
        name,
        undefined,
        check,
        `无法读取指定的参考图路径：${rawPath}`
      )
      const sourceImage = await finalResults.sourceForWorkspacePath(ctx, canonical, bytes)
      check()
      const sourceAttachment = sourceImage
        ? undefined
        : await finalResults.sourceAttachmentForWorkspacePath(ctx, canonical, bytes, mimeType, async rawHistoryPath => {
            try {
              const resolved = workspaceManager.resolveSafePathForSnapshot(ctx, guard.snapshot, rawHistoryPath)
              return await fs.realpath(resolved).catch(() => canonicalFilePathSync(resolved))
            } catch {
              return undefined
            }
          })
      check()
      if (sourceImage && result.some(entry => entry.sourceImage?.runId === sourceImage.runId && entry.sourceImage.assetId === sourceImage.assetId && entry.bytes.equals(bytes))) continue
      if (sourceAttachment && result.some(entry => entry.sourceAttachment?.messageId === sourceAttachment.messageId && entry.sourceAttachment.attachmentId === sourceAttachment.attachmentId && entry.bytes.equals(bytes))) continue
      if (result.length >= MAX_IMAGE_REFERENCES || total + bytes.length > MAX_IMAGE_REFERENCE_BYTES) return error('包括上一张图在内，最多使用 4 张参考图，合计不能超过 32 MiB。')
      total += bytes.length
      result.push({ name, bytes, mimeType, ...(sourceImage ? { sourceImage } : {}), ...(sourceAttachment ? { sourceAttachment } : {}) })
    }
    check(); return result
  }

  let orderedFiles: readonly ChatAttachmentInput[] = files
  if (imageEditBase) {
    const baseMatches = files.filter(file => file.attachmentId === imageEditBase.attachmentId)
    if (baseMatches.length !== 1) return error(INVALID_IMAGE_EDIT_BASE)
    const baseFile = baseMatches[0]
    orderedFiles = [baseFile, ...files.filter(file => file !== baseFile)]
  } else if (useLastImage) {
    try { const image = await finalResults.latestGeneratedImage(ctx); result.push(image); total += image.bytes.length }
    catch { check(); return error('当前会话没有可读取的上一张生成图，请添加要修改的原图。') }
  }
  for (const [position, file] of orderedFiles.entries()) {
    await appendVerifiedAttachment(file, Boolean(imageEditBase && position === 0))
  }
  check(); return result
}
