import { createHash } from 'node:crypto'
import { recentImages } from './recent-images.js'
import { adaptiveImages } from '../utils/image-policy.js'
import { chooseImages, admitHistory, type Candidate } from './image-budget.js'
import type { VisualContext } from './visual-context.js'
import type { Message } from '../agent-context/types.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
import { attachmentOrdinals } from './visual-receipt.js'
import { modelMessageContent } from '../utils/model-context.js'
import {
  imageDimensions,
  imageDocumentPage,
  imageFileVersion,
  imageToolPayload,
  MAX_NATIVE_IMAGE_BASE64_CHARS,
} from '../utils/multimodal-context.js'

export const MAX_BATCH_NATIVE_IMAGE_BASE64_CHARS = MAX_NATIVE_IMAGE_BASE64_CHARS

export interface HistoricalImageProjection {
  messages: Message[]
  unloadedImages: number
  deferredImages: number
}

export interface ProjectHistoricalImagesOptions {
  forceUnloadToolCallIds?: ReadonlySet<string>
  forceUnloadMessageIds?: ReadonlySet<string>
  maxBatchBase64Chars?: number
  visual?: VisualContext
  retentionWindow?: number
  stable?: boolean
  adaptiveScope?: string
  currentUserMissing?: boolean
  currentTurnId?: string
}

export interface RequestImageStats {
  totalImages: number
  toolImages: number
  inlineUserImages: number
  toolCallIds: string[]
  messageIds: string[]
  paths: string[]
  totalBase64Chars: number
  estimatedRawBytes: number
}

function isControllerDelivery(message: Message): boolean {
  return message.role === 'user' && message.metadata?.collaborationDelivery?.source === 'user-controller'
}

/** Internal durability marker recorded after HTTP 413 so continuations do not re-send rejected image pixels. */
export function isPayloadTooLargeImageMarker(message: Message): boolean {
  const content = modelMessageContent(message)
  return message.role === 'assistant'
    && message.metadata?.imagePayloadRejectedBy413 === true
    && !message.reasoningContent && !message.toolCall && !message.toolCallId
    && typeof content === 'string' && !content
}

export function collectRejectedImageAnchors(messages: Message[]): {
  toolCallIds: Set<string>
  messageIds: Set<string>
} {
  const toolCallIds = new Set<string>()
  const messageIds = new Set<string>()
  for (const message of messages) {
    if (!isPayloadTooLargeImageMarker(message)) continue
    const rejectedCalls = message.metadata?.rejectedToolCallIds
    if (Array.isArray(rejectedCalls)) {
      for (const id of rejectedCalls) {
        if (typeof id === 'string' && id) toolCallIds.add(id)
      }
    }
    const rejectedMessages = message.metadata?.rejectedMessageIds
    if (Array.isArray(rejectedMessages)) {
      for (const id of rejectedMessages) {
        if (typeof id === 'string' && id) messageIds.add(id)
      }
    }
  }
  return { toolCallIds, messageIds }
}

function base64PayloadLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? Math.max(0, dataUrl.length - comma - 1) : dataUrl.length
}

// visual-input records the original path/hash without text-file metadata.
// Only default absent fields on attachments; tool receipts remain strict.
function initialImageVersion(file: unknown) {
  if (!file || typeof file !== 'object') return undefined
  const { path, expectedHash, encoding = 'binary-or-non-utf8', lineEnding = 'none', utf8Bom = false } = file as Record<string, unknown>
  return path ? imageFileVersion({ path, expectedHash, encoding, lineEnding, utf8Bom }) : undefined
}

function toolImagePath(parsed: Record<string, any>): string | undefined {
  return typeof parsed.fileVersion?.path === 'string'
    ? parsed.fileVersion.path
    : typeof parsed.path === 'string'
      ? parsed.path
      : typeof parsed.filename === 'string'
        ? parsed.filename
        : undefined
}

function baseToolImageMetadata(parsed: Record<string, any>): { path?: string; payload: Record<string, unknown> } {
  const path = typeof parsed.fileVersion?.path === 'string'
    ? parsed.fileVersion.path
    : typeof parsed.path === 'string'
      ? parsed.path
      : undefined
  const browserText = browserSnapshotImageText(parsed)
  return {
    path,
    payload: {
      ...(typeof parsed.filename === 'string' ? { filename: parsed.filename } : {}),
      ...(path ? { path } : {}),
      ...(typeof parsed.mimeType === 'string' ? { mimeType: parsed.mimeType } : {}),
      ...(typeof parsed.size === 'number' && Number.isFinite(parsed.size) ? { size: parsed.size } : {}),
      ...imageDimensions(parsed),
      ...(imageFileVersion(parsed.fileVersion) ? { fileVersion: imageFileVersion(parsed.fileVersion) } : {}),
      ...imageDocumentPage(parsed),
      ...(typeof parsed.description === 'string' ? { description: parsed.description.slice(0, 1024) } : {}),
      ...(browserText ? { browserSnapshot: JSON.parse(browserText) } : {}),
      hasDataUrl: false,
    },
  }
}

function unloadedToolImageContent(parsed: Record<string, any>, reason: 'viewed' | 'rejected_413' = 'viewed'): string {
  const { path, payload } = baseToolImageMetadata(parsed)
  const note = reason === 'rejected_413'
    ? path
      ? `Image pixels for "${path}" were unloaded because the previous request exceeded the upstream gateway's HTTP 413 body size limit. The original file remains untouched; do not re-read the same oversized image as raw pixels on the same gateway. Use read_file({ path: ${JSON.stringify(path)}, mode: "ocr" }) for text, or pass "${path}" directly to generate_image({ referencePaths: [...] }) if you only need it as a generation reference.`
      : 'Image pixels were unloaded because the previous request exceeded the upstream gateway\'s HTTP 413 body size limit. Do not re-read the same oversized image on the same gateway.'
    : 'Image pixels unloaded to reduce request size. Reuse established observations. Reinspect only for missing details, changed content or explicit verification.'
  return JSON.stringify({
    ...payload,
    imagePixelsUnloaded: true,
    ...(reason === 'rejected_413' ? { imagePayloadRejectedBy413: true } : {}),
    note,
  })
}

function deferredBatchToolImageContent(parsed: Record<string, any>): string {
  const { path, payload } = baseToolImageMetadata(parsed)
  const pathHint = path ? `call read_file({ path: ${JSON.stringify(path)} })` : 'call read_file for this image'
  return JSON.stringify({
    ...payload,
    imagePixelsDeferredByBatchBudget: true,
    note: `This request already carries earlier uncompressed image pixels up to the single-request image byte budget, so pixels for this image were deferred to avoid HTTP 413. Do NOT guess or fabricate visual details from this image. Finish analyzing the loaded image(s) first, then ${pathHint} alone in the next turn when needed.`,
  })
}

function inlineImageIdentity(part: unknown): { mime: string; sha256: string; base64Chars: number } | undefined {
  if (!part || typeof part !== 'object') return undefined
  const block = part as Record<string, any>
  if (block.type === 'image_url' && typeof block.image_url?.url === 'string' && block.image_url.url.startsWith('data:image/')) {
    const mime = /^data:([^;,]+)/i.exec(block.image_url.url)?.[1] ?? 'image/*'
    return {
      mime,
      sha256: createHash('sha256').update(block.image_url.url).digest('hex').slice(0, 16),
      base64Chars: base64PayloadLength(block.image_url.url),
    }
  }
  if (block.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
    const mime = typeof block.source.media_type === 'string' ? block.source.media_type : 'image/png'
    return {
      mime,
      sha256: createHash('sha256').update(block.source.data).digest('hex').slice(0, 16),
      base64Chars: block.source.data.length,
    }
  }
  return undefined
}

/** Summarize live (un-unloaded) image payloads present in a single outbound request message list. */
export function collectRequestImageStats(messages: Message[]): RequestImageStats {
  let toolImages = 0
  let inlineUserImages = 0
  let totalBase64Chars = 0
  const toolCallIds: string[] = []
  const messageIds: string[] = []
  const paths: string[] = []
  const seenToolCalls = new Set<string>()
  const seenMessages = new Set<string>()
  const seenPaths = new Set<string>()

  for (const message of messages) {
    const content = modelMessageContent(message)
    if (message.role === 'tool') {
      const parsed = imageToolPayload(content)
      if (!parsed) continue
      toolImages++
      totalBase64Chars += base64PayloadLength(parsed.dataUrl)
      if (message.toolCallId && !seenToolCalls.has(message.toolCallId)) {
        seenToolCalls.add(message.toolCallId)
        toolCallIds.push(message.toolCallId)
      }
      if (message.id && !seenMessages.has(message.id)) {
        seenMessages.add(message.id)
        messageIds.push(message.id)
      }
      const p = toolImagePath(parsed)
      if (p && !seenPaths.has(p)) {
        seenPaths.add(p)
        paths.push(p)
      }
      continue
    }
    if (message.role === 'user' && Array.isArray(content)) {
      let foundInMsg = false
      for (const part of content) {
        const identity = inlineImageIdentity(part)
        if (!identity) continue
        inlineUserImages++
        totalBase64Chars += identity.base64Chars
        foundInMsg = true
      }
      if (foundInMsg && message.id && !seenMessages.has(message.id)) {
        seenMessages.add(message.id)
        messageIds.push(message.id)
      }
    }
  }

  return {
    totalImages: toolImages + inlineUserImages,
    toolImages,
    inlineUserImages,
    toolCallIds,
    messageIds,
    paths,
    totalBase64Chars,
    estimatedRawBytes: Math.floor(totalBase64Chars * 3 / 4),
  }
}

/**
 * Unload already-viewed image pixels from the request-only history projection,
 * enforce forced 413 unloading, and bound parallel unseen image batches.
 *
 * Stored durable history and workspace files are never modified or compressed:
 * - Tool image results that precede the latest assistant response (or a newer
 *   user turn) have already been seen by the model and are projected back to a
 *   compact metadata placeholder with their path/version intact.
 * - Images previously rejected with HTTP 413 are unconditionally unloaded so
 *   continuations (input === null) or controller deliveries do not retry-loop.
 * - Trailing unseen tool image results (including full parallel batches before
 *   pairToolHistory reorders them) keep the first image lossless and defer
 *   additional images once the single-request byte budget would be exceeded.
 * - Historical user turns strictly before the current user turn have inline
 *   base64 image blocks replaced with compact text markers so long sessions do
 *   not re-upload old image bytes on every subsequent turn.
 */
export function projectHistoricalImages(
  messages: Message[],
  options?: ProjectHistoricalImagesOptions,
): HistoricalImageProjection {
  const visual = options?.visual
  const rejected = visual?.restoredRejections()
  if (rejected?.size) options = { ...options, forceUnloadMessageIds: new Set([...options?.forceUnloadMessageIds ?? [], ...rejected]) }
  visual?.beginProjection(options?.retentionWindow)
  const candidates: Array<{ id: string; url: string; index: number }> = []
  let lastAssistantIndex = -1
  let lastUserTurnIndex = -1
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role === 'assistant'
      && message.metadata?.outputToolRecovery !== true
      && message.metadata?.outputContinuation !== true
      && message.metadata?.imagePayloadRejectedBy413 !== true) lastAssistantIndex = i
    else if (message.role === 'user' && !isControllerDelivery(message)) lastUserTurnIndex = i
  }

  // A lost anchor must not promote an earlier turn to active.
  if (options?.currentUserMissing) lastUserTurnIndex = messages.length
  const forceUnloadToolCallIds = options?.forceUnloadToolCallIds
  const forceUnloadMessageIds = options?.forceUnloadMessageIds
  const maxBatchBase64Chars = options?.maxBatchBase64Chars ?? MAX_BATCH_NATIVE_IMAGE_BASE64_CHARS

  let unloadedImages = 0
  let deferredImages = 0
  let changed = false
  let activeBatchBase64Chars = 0
  // One ledger for both native user formats and tool results. An explicit lower
  // batch limit still allows one valid original, never an oversized image.
  function reserve(chars: number): boolean {
    if (chars > MAX_NATIVE_IMAGE_BASE64_CHARS || (activeBatchBase64Chars > 0 &&
      activeBatchBase64Chars + chars > maxBatchBase64Chars)) return false
    activeBatchBase64Chars += chars
    return true
  }

  // Keep the legacy projection for completed turns and rejected anchors. Only
  // the active suffix competes for budget. A new tool batch takes precedence
  // under hard pressure so deferred images can actually be inspected later.
  const active = new Map<number, Candidate[]>()
  const parsedTools = new Map<number, Record<string, any>>()
  if (options?.stable) {
    for (let i = options.currentUserMissing ? 0 : Math.max(0, lastUserTurnIndex); i < messages.length; i++) {
      const msg = messages[i]
      if (options.currentUserMissing && (msg.role !== 'tool' || !options.currentTurnId || msg.metadata?.turnId !== options.currentTurnId)) continue
      if (msg.id && forceUnloadMessageIds?.has(msg.id)) continue
      const content = modelMessageContent(msg)
      if (msg.role === 'tool') {
        if (msg.toolCallId && forceUnloadToolCallIds?.has(msg.toolCallId)) continue
        const image = imageToolPayload(content)
        if (!image) continue
        parsedTools.set(i, image)
        const file = msg.toolName === 'read_file' && image.page == null ? imageFileVersion(image.fileVersion) : undefined
        active.set(i, [{ url: image.dataUrl, version: file, precision: image.precision,
          order: i, priority: i > lastAssistantIndex ? 0 : file ? 2 : 3 }])
      } else if (msg.role === 'user' && Array.isArray(content)) {
        const batch: Candidate[] = []
        for (const part of content) {
          if (!inlineImageIdentity(part)) continue
          const file = msg.metadata?.initialVisionImages?.[batch.length]
          const url = part.type === 'image_url' ? part.image_url.url : `data:${part.source.media_type};base64,${part.source.data}`
          batch.push({ url, version: initialImageVersion(file), precision: file?.precision, order: i, priority: 1 })
        }
        if (batch.length) active.set(i, batch)
      }
    }
  }
  const decisions = chooseImages([...active.values()].flat(), options?.retentionWindow ?? 0, maxBatchBase64Chars)
  // Only use available inline evidence. Never reopen paths, resurrect archived
  // messages or let an old duplicate displace a current attachment.
  const retained = new Set<number>()
  if (options?.stable && options.adaptiveScope && adaptiveImages() && !options.currentUserMissing && lastUserTurnIndex > 0) {
    const indices = recentImages(messages, lastUserTurnIndex, options.adaptiveScope)
    const history: Candidate[] = []
    const complete = indices.length > 0 && indices.length <= 4 && indices.every(index => {
      const msg = messages[index]
      if (!msg.id || forceUnloadMessageIds?.has(msg.id)) return false
      const parts = modelMessageContent(msg)
      const files = msg.metadata?.initialVisionImages
      if (!Array.isArray(parts) || !Array.isArray(files) || !files.length || files.length + history.length > 4) return false
      let n = 0
      for (const part of parts) {
        if (part?.type === 'text') continue
        if (!inlineImageIdentity(part)) return false
        const file = files[n++]
        const version = initialImageVersion(file)
        if (!version) return false
        const url = part.type === 'image_url' ? part.image_url.url : `data:${part.source.media_type};base64,${part.source.data}`
        history.push({ url, version, precision: file.precision, priority: 4, order: index })
      }
      return n === files.length
    })
    if (complete && admitHistory(decisions, history, options.retentionWindow ?? 0, maxBatchBase64Chars)) {
      for (const index of indices) retained.add(index)
    }
  }
  const projected = messages.map((message, index): Message => {
    if (retained.has(index)) return message
    const batch = active.get(index)
    if (batch && message.role === 'tool') {
      const item = batch[0]
      const decision = decisions.get(item)!
      if (decision === 'live') {
        visual?.project(message.id, 'live', item.url.length - item.url.indexOf(',') - 1)
        return message
      }
      const parsed = parsedTools.get(index)!
      const payload = baseToolImageMetadata(parsed).payload
      changed = true
      if (decision === 'deferred') {
        visual?.project(message.id, 'deferred')
        deferredImages++
      } else unloadedImages++
      const next: Message = { ...message, content: JSON.stringify(decision === 'deferred'
        ? { ...payload, imagePixelsDeferredByBatchBudget: true, note: 'Image budget exceeded. Pixels not sent. Do not infer details.' }
        : { ...payload, reused: true, precision: decision.source.precision,
          note: decision.repeat >= 3 ? 'Repeated unchanged image. Continue with other evidence; do not repeat this read.'
            : decision.repeat === 2 ? 'Reused earlier pixels. Request higher imageDetail only for missing details.' : 'Same version as earlier image; no additional pixels.' }) }
      delete next.modelInputContent
      return next
    }
    if (batch && message.role === 'user') {
      let ordinal = 0, replaced = false
      const files = message.metadata?.initialVisionImages
      const kept: unknown[] = []
      const ordinals: number[] = []
      const parts = (modelMessageContent(message) as any[]).map(part => {
        if (!inlineImageIdentity(part)) return part
        const n = ordinal++
        const item = batch[n]
        const decision = decisions.get(item)!
        if (decision === 'live') {
          visual?.project(visual.initialId(message.id, n), 'live', base64PayloadLength(item.url))
          kept.push(files?.[n])
          ordinals.push(n)
          return part
        }
        replaced = changed = true
        if (decision !== 'deferred') {
          unloadedImages++
          return { type: 'text', text: `[Same image as #${batch.indexOf(decision.source) + 1}.]` }
        }
        visual?.projectInitial(message.id, n, 'deferred')
        deferredImages++
        return { type: 'text', text: `[Image ${n + 1} deferred by request budget. No pixels sent; do not infer its contents.]` }
      })
      if (!replaced) return message
      const next: Message = { ...message, content: parts }
      if (files) next.metadata = { ...message.metadata, initialVisionImages: kept, [attachmentOrdinals]: ordinals }
      delete next.modelInputContent
      return next
    }
    if (message.role === 'tool') {
      const content = modelMessageContent(message)
      const parsed = imageToolPayload(content)
      if (!parsed) return message

      const rejectedBy413 = Boolean(
        (message.toolCallId && forceUnloadToolCallIds?.has(message.toolCallId))
        || (message.id && forceUnloadMessageIds?.has(message.id))
      )
      if (rejectedBy413) {
        unloadedImages++
        changed = true
        const next: Message = { ...message, content: unloadedToolImageContent(parsed, 'rejected_413') }
        delete next.modelInputContent
        return next
      }

      if (index < lastAssistantIndex || index < lastUserTurnIndex) {
        unloadedImages++
        changed = true
        if (index > lastUserTurnIndex && message.id && visual?.eligible(message.id)) {
          candidates.push({ id: message.id, url: parsed.dataUrl, index })
        }
        const state = visual?.state(message.id)
        const content = state === 'deferred' || state === 'loaded'
          ? JSON.stringify({ ...baseToolImageMetadata(parsed).payload, imagePixelsUnloaded: true,
            imagePixelsDeferredByBatchBudget: state === 'deferred',
            note: 'Pixel delivery not confirmed. Do not infer details. Use other verified observations or inspect separately if needed.' })
          : unloadedToolImageContent(parsed, 'viewed')
        const next: Message = { ...message, content }
        delete next.modelInputContent
        return next
      }

      const b64Chars = base64PayloadLength(parsed.dataUrl)
      if (!reserve(b64Chars)) {
        options?.visual?.project(message.id, 'deferred')
        deferredImages++
        changed = true
        const next: Message = { ...message, content: deferredBatchToolImageContent(parsed) }
        delete next.modelInputContent
        return next
      }

      options?.visual?.project(message.id, 'live')
      return message
    }

    if (message.role === 'user') {
      const content = modelMessageContent(message)
      if (!Array.isArray(content)) return message
      const rejectedBy413 = Boolean(message.id && forceUnloadMessageIds?.has(message.id))
      // Legacy inline messages keep their existing lifetime. Only a registered,
      // successfully sent attachment can participate in short-term retention.
      if (index < lastUserTurnIndex || rejectedBy413 || (message.metadata?.initialVisionInput === true && index < lastAssistantIndex)) {
        let replacedInMessage = 0
        const parts = content.map(part => {
          const identity = inlineImageIdentity(part)
          if (!identity) return part
          const id = visual?.initialId(message.id, replacedInMessage)
          if (id && !rejectedBy413 && index === lastUserTurnIndex && visual?.eligible(id) && part.type === 'image_url') {
            candidates.push({ id, url: part.image_url.url, index })
          }
          replacedInMessage++
          return {
            type: 'text',
            text: rejectedBy413
              ? `[Inline image pixels unloaded after HTTP 413 payload limit (mime=${identity.mime}, sha256=${identity.sha256}...). Original file remains intact.]`
              : id && visual?.state(id) === 'loaded' ? '[Image delivery not confirmed. Do not infer details.]'
              : `[Historical image pixels unloaded from this request (mime=${identity.mime}, sha256=${identity.sha256}...). Reuse established observations. Reinspect only for missing details, changes or explicit verification.]`,
          }
        })
        if (!replacedInMessage) return message
        // Restoring a user message must never restore a deferred/rejected sibling.
        const count = candidates.filter(candidate => candidate.index === index).length
        if (count && count !== replacedInMessage) candidates.splice(-count)
        unloadedImages += replacedInMessage
        changed = true
        const next: Message = { ...message, content: parts }
        delete next.modelInputContent
        return next
      }

      let ordinal = 0
      let deferred = false
      const parts = content.map(part => {
        const identity = inlineImageIdentity(part)
        if (!identity) return part
        const admitted = reserve(identity.base64Chars)
        options?.visual?.projectInitial(message.id, ordinal++, admitted ? 'live' : 'deferred')
        if (admitted) return part
        deferred = true
        deferredImages++
        return { type: 'text', text: `[Image ${ordinal} deferred by request budget. No pixels sent; do not infer its contents.]` }
      })
      if (!deferred) return message
      changed = true
      const next: Message = { ...message, content: parts }
      delete next.modelInputContent
      return next
    }

    return message
  })

  // Select after the mandatory batch; never retain historical pixels alongside new ones.
  if (candidates.length && !deferredImages && !activeBatchBase64Chars && visual?.retainGroup(candidates, maxBatchBase64Chars)) {
    for (const { index } of candidates) projected[index] = messages[index]
    unloadedImages -= candidates.length
  }
  return { messages: changed ? projected : messages, unloadedImages, deferredImages }
}
