import { createHash } from 'node:crypto'
import type { Message } from '../agent-context/types.js'
import { browserSnapshotImageText } from '../utils/browser-output.js'
import { modelMessageContent } from '../utils/model-context.js'
import {
  imageDimensions,
  imageDocumentPage,
  imageFileVersion,
  imageToolPayload,
} from '../utils/multimodal-context.js'

export interface HistoricalImageProjection {
  messages: Message[]
  unloadedImages: number
}

function isControllerDelivery(message: Message): boolean {
  return message.role === 'user' && message.metadata?.collaborationDelivery?.source === 'user-controller'
}

function unloadedToolImageContent(parsed: Record<string, any>): string {
  const path = typeof parsed.fileVersion?.path === 'string'
    ? parsed.fileVersion.path
    : typeof parsed.path === 'string'
      ? parsed.path
      : undefined
  const browserText = browserSnapshotImageText(parsed)
  const payload: Record<string, unknown> = {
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
    imagePixelsUnloaded: true,
    note: path
      ? `Previously viewed image pixels were unloaded from this request to keep the request body small. The original file remains untouched; call read_file with "${path}" if you need to inspect the image pixels again.`
      : 'Previously viewed image pixels were unloaded from this request to keep the request body small. Read the image again if pixel-level inspection is needed.',
  }
  return JSON.stringify(payload)
}

function inlineImageIdentity(part: unknown): { mime: string; sha256: string } | undefined {
  if (!part || typeof part !== 'object') return undefined
  const block = part as Record<string, any>
  if (block.type === 'image_url' && typeof block.image_url?.url === 'string' && block.image_url.url.startsWith('data:image/')) {
    const mime = /^data:([^;,]+)/i.exec(block.image_url.url)?.[1] ?? 'image/*'
    return { mime, sha256: createHash('sha256').update(block.image_url.url).digest('hex').slice(0, 16) }
  }
  if (block.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
    const mime = typeof block.source.media_type === 'string' ? block.source.media_type : 'image/png'
    return { mime, sha256: createHash('sha256').update(block.source.data).digest('hex').slice(0, 16) }
  }
  return undefined
}

/**
 * Unload already-viewed image pixels from the request-only history projection.
 *
 * Stored durable history and workspace files are never modified or compressed:
 * - Tool image results that precede the latest assistant response (or a newer
 *   user turn) have already been seen by the model and are projected back to a
 *   compact metadata placeholder with their path/version intact.
 * - Trailing unseen tool image results (including full parallel batches before
 *   pairToolHistory reorders them) retain full uncompressed pixels.
 * - Historical user turns strictly before the current user turn have inline
 *   base64 image blocks replaced with compact text markers so long sessions do
 *   not re-upload old image bytes on every subsequent turn.
 */
export function projectHistoricalImages(messages: Message[]): HistoricalImageProjection {
  let lastAssistantIndex = -1
  let lastUserTurnIndex = -1
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role === 'assistant'
      && message.metadata?.outputToolRecovery !== true
      && message.metadata?.outputContinuation !== true) lastAssistantIndex = i
    else if (message.role === 'user' && !isControllerDelivery(message)) lastUserTurnIndex = i
  }

  let unloadedImages = 0
  let changed = false
  const projected = messages.map((message, index): Message => {
    if (message.role === 'tool' && (index < lastAssistantIndex || index < lastUserTurnIndex)) {
      const content = modelMessageContent(message)
      const parsed = imageToolPayload(content)
      if (!parsed) return message
      unloadedImages++
      changed = true
      const next: Message = { ...message, content: unloadedToolImageContent(parsed) }
      delete next.modelInputContent
      return next
    }

    if (message.role === 'user' && index < lastUserTurnIndex) {
      const content = modelMessageContent(message)
      if (!Array.isArray(content)) return message
      let replacedInMessage = 0
      const parts = content.map(part => {
        const identity = inlineImageIdentity(part)
        if (!identity) return part
        replacedInMessage++
        return {
          type: 'text',
          text: `[Historical image pixels unloaded from this request (mime=${identity.mime}, sha256=${identity.sha256}...). Original file remains intact; call read_file with its workspace path if you need to inspect it again.]`,
        }
      })
      if (!replacedInMessage) return message
      unloadedImages += replacedInMessage
      changed = true
      const next: Message = { ...message, content: parts }
      delete next.modelInputContent
      return next
    }

    return message
  })

  return { messages: changed ? projected : messages, unloadedImages }
}
