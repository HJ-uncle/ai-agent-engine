import { createHash } from 'node:crypto'
import type { Message } from '../agent-context/types.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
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
    : path
      ? `Previously viewed image pixels were unloaded from this request to keep the request body small. The original file remains untouched; call read_file with "${path}" if you need to inspect the image pixels again.`
      : 'Previously viewed image pixels were unloaded from this request to keep the request body small. Read the image again if pixel-level inspection is needed.'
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

  const forceUnloadToolCallIds = options?.forceUnloadToolCallIds
  const forceUnloadMessageIds = options?.forceUnloadMessageIds
  const maxBatchBase64Chars = options?.maxBatchBase64Chars ?? MAX_BATCH_NATIVE_IMAGE_BASE64_CHARS

  let unloadedImages = 0
  let deferredImages = 0
  let changed = false
  let activeBatchImagesKept = 0
  let activeBatchBase64Chars = 0

  const projected = messages.map((message, index): Message => {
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
        const next: Message = { ...message, content: unloadedToolImageContent(parsed, 'viewed') }
        delete next.modelInputContent
        return next
      }

      const b64Chars = base64PayloadLength(parsed.dataUrl)
      if (activeBatchImagesKept > 0 && activeBatchBase64Chars + b64Chars > maxBatchBase64Chars) {
        deferredImages++
        changed = true
        const next: Message = { ...message, content: deferredBatchToolImageContent(parsed) }
        delete next.modelInputContent
        return next
      }

      activeBatchImagesKept++
      activeBatchBase64Chars += b64Chars
      return message
    }

    if (message.role === 'user') {
      const content = modelMessageContent(message)
      if (!Array.isArray(content)) return message
      const rejectedBy413 = Boolean(message.id && forceUnloadMessageIds?.has(message.id))
      if (index < lastUserTurnIndex || rejectedBy413) {
        let replacedInMessage = 0
        const parts = content.map(part => {
          const identity = inlineImageIdentity(part)
          if (!identity) return part
          replacedInMessage++
          return {
            type: 'text',
            text: rejectedBy413
              ? `[Inline image pixels unloaded after HTTP 413 payload limit (mime=${identity.mime}, sha256=${identity.sha256}...). Original file remains intact.]`
              : `[Historical image pixels unloaded from this request (mime=${identity.mime}, sha256=${identity.sha256}...). Original file remains intact; call read_file with its workspace path if you need to inspect it again.]`,
          }
        })
        if (!replacedInMessage) return message
        unloadedImages += replacedInMessage
        changed = true
        const next: Message = { ...message, content: parts }
        delete next.modelInputContent
        return next
      }

      for (const part of content) {
        const identity = inlineImageIdentity(part)
        if (!identity) continue
        activeBatchImagesKept++
        activeBatchBase64Chars += identity.base64Chars
      }
      return message
    }

    return message
  })

  return { messages: changed ? projected : messages, unloadedImages, deferredImages }
}
