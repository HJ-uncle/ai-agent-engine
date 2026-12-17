import { createHash } from 'node:crypto'
import type { Message } from '../agent-context/types.js'
import { adaptiveImages } from '../utils/image-policy.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageToolPayload, multimodalSummaryText } from '../utils/multimodal-context.js'
import { clearedToolEvidence, isClearedToolMessage } from '../utils/tool-evidence.js'

export const ARCHIVED_SUMMARY_PREFIX = 'AETHER_ARCHIVED_SUMMARY_V1\n'
const LIMIT = 8
interface Reference {
  messageId: string
  source: 'user' | 'tool'
  part: number // one-based block position; tool receipts have one image
  inputHash?: string // digest of the provider input URL, not a file version
  expectedHash?: string
  page?: number
}
interface Manifest { version: 1; entries: Reference[] }

// Never propagate arbitrary archive metadata, file names, URLs, captions or tool arguments.
function reference(value: Partial<Reference> | undefined): Reference | undefined {
  if (!value || typeof value.messageId !== 'string' || !/^[\w-]{1,96}$/.test(value.messageId)
    || (value.source !== 'user' && value.source !== 'tool') || !Number.isSafeInteger(value.part) || !value.part || value.part < 1) return
  const { messageId, source, part, inputHash, expectedHash, page } = value
  return { messageId, source, part,
    ...(typeof inputHash === 'string' && /^[a-f0-9]{64}$/.test(inputHash) ? { inputHash } : {}),
    ...(typeof expectedHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(expectedHash) ? { expectedHash } : {}),
    ...(typeof page === 'number' && Number.isSafeInteger(page) && page > 0 ? { page } : {}) }
}

export function storedVisualEvidence(value: unknown): Manifest | undefined {
  if (!adaptiveImages() || !value || typeof value !== 'object') return
  const manifest = value as Manifest
  if (manifest.version !== 1 || !Array.isArray(manifest.entries) || manifest.entries.length > LIMIT) return
  const entries = manifest.entries.map(reference).filter((entry): entry is Reference => !!entry)
  return entries.length ? { version: 1, entries } : undefined
}

function digest(url: string): string {
  return createHash('sha256').update(url).digest('hex')
}

function collect(messages: Message[]): Manifest | undefined {
  const entries: Reference[] = []
  const add = (candidate: Partial<Reference>) => {
    const entry = reference(candidate)
    if (entry && !entries.some(item => item.messageId === entry.messageId && item.part === entry.part)) entries.push(entry)
  }
  // Keep the latest user comparison together even if many later tools generated screenshots.
  let latest = messages.length - 1
  while (latest >= 0 && messages[latest].role !== 'user') latest--
  const addUser = (message: Message) => {
    const blocks = modelMessageContent(message)
    if (!Array.isArray(blocks)) return
    for (let i = 0; i < blocks.length && entries.length < LIMIT; i++) {
      const block = blocks[i] as Record<string, any> | null
      const url = block?.type === 'image_url' ? block.image_url?.url : block?.type === 'input_image' ? block.image_url
        : block?.type === 'image' ? (block.source?.type === 'base64' && typeof block.source.data === 'string'
          ? `data:${block.source.media_type ?? 'image/png'};base64,${block.source.data}` : block.source?.url) : undefined
      if (typeof url === 'string' && url) add({ messageId: message.id, source: 'user', part: i + 1, inputHash: digest(url) })
    }
  }
  if (latest >= 0) addUser(messages[latest])
  for (let i = messages.length - 1; i >= 0 && entries.length < LIMIT; i--) {
    const message = messages[i]
    if (message.role === 'user' && i !== latest) addUser(message)
    if (message.role === 'system' && message.metadata?.isCompactSummary === true) {
      for (const entry of storedVisualEvidence(message.metadata.visualEvidence)?.entries ?? []) {
        if (entries.length >= LIMIT) break
        add(entry)
      }
    }
    if (message.role !== 'tool') continue
    const cleared = isClearedToolMessage(message)
    const image = cleared ? undefined : imageToolPayload(modelMessageContent(message))
    const receipt = cleared ? clearedToolEvidence(message) : undefined
    const render = receipt?.office?.operation === 'render' && receipt.office.success
      ? receipt.office.files.find(file => file.success) : undefined
    if (!image && !render && !receipt?.hadNativeImage) continue
    add({ messageId: message.id, source: 'tool', part: 1, inputHash: image && digest(image.dataUrl),
      expectedHash: image?.fileVersion?.expectedHash ?? image?.expectedHash ?? render?.expectedHash ?? receipt?.file?.expectedHash,
      page: image?.page ?? render?.page })
  }
  return entries.length ? { version: 1, entries } : undefined
}

function indexText(manifest: Manifest): string {
  return 'Visual refs v1 (no pixels or verdicts; do not auto-reload; archive availability varies): ' + manifest.entries.map(entry =>
    `${entry.source} messageId=${entry.messageId} part=${entry.part}` + (entry.page ? ` page=${entry.page}` : '')
    + (entry.expectedHash ? ` version=${entry.expectedHash.slice(7, 19)}` : '')
    + (entry.inputHash ? ` input=${entry.inputHash.slice(0, 12)}` : '')).join('; ')
}

// Plain summary instructions are retained verbatim on the next pass. Remove only our own exact suffix.
export function compactEvidenceText(message: Message): string {
  const content = modelMessageContent(message)
  if (adaptiveImages()) {
    if (message.role === 'tool' && imageToolPayload(content)) return '[Image receipt only; no visual verdict.]'
    if (Array.isArray(content)) {
      // SQLite may retire the original. Never promise archived pixels or expose a remote URL.
      return multimodalSummaryText(content.map(block => ['image_url', 'input_image', 'image'].includes(block?.type)
        ? { type: 'text', text: '[Image input omitted; no visual verdict.]' } : block))
    }
  }
  const text = multimodalSummaryText(content, message.role === 'tool')
  const prior = message.role === 'system' && message.metadata?.isCompactSummary && storedVisualEvidence(message.metadata.visualEvidence)
  const suffix = prior && '\n' + indexText(prior)
  return suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text
}

/** Build before the existing atomic commit. Never expand retention or rehydrate images. */
export function withVisualEvidence(summary: string, messages: Message[]): { summary: string; visualEvidence?: Manifest } {
  if (!adaptiveImages()) return { summary }
  if (!summary.trim()) throw new Error('Empty compact summary; original history was preserved')
  const visualEvidence = collect(messages)
  if (!visualEvidence) return { summary }
  const visualRefs = indexText(visualEvidence)
  if (summary.startsWith(ARCHIVED_SUMMARY_PREFIX)) {
    const envelope = JSON.parse(summary.slice(ARCHIVED_SUMMARY_PREFIX.length))
    return { summary: ARCHIVED_SUMMARY_PREFIX + JSON.stringify({ ...envelope, visualRefs }), visualEvidence }
  }
  return { summary: summary + '\n' + visualRefs, visualEvidence }
}
