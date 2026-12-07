export interface ChatAttachmentSource {
  messageId: string
  attachmentId: string
}

export interface ChatAttachmentInput {
  sourceImage?: { runId: string; assetId: string }
  sourceAttachment?: ChatAttachmentSource
  name: string
  type?: string
  content?: string
  encoding?: 'utf-8' | 'base64'
  attachmentId?: string
  referenceLabel?: string
  displayName?: string
  size?: number
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const isValidBoundedId = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL_CHARS.test(value)

export function normalizedAttachmentSource(value: unknown): ChatAttachmentSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { messageId, attachmentId } = value as { messageId?: unknown; attachmentId?: unknown }
  return isValidBoundedId(messageId, 512) && isValidBoundedId(attachmentId, 4096)
    ? { messageId, attachmentId }
    : undefined
}

/** Persist only replay metadata, never inline file bytes. Older clients need no new fields. */
export function attachmentHistoryMetadata(file: ChatAttachmentInput): Omit<ChatAttachmentInput, 'content' | 'encoding'> {
  const source = file.sourceImage
  const sourceAttachment = normalizedAttachmentSource(file.sourceAttachment)
  return { name: file.name,
    ...(source && isValidBoundedId(source.runId, 512) && isValidBoundedId(source.assetId, 512) ? { sourceImage: { runId: source.runId, assetId: source.assetId } } : {}),
    ...(sourceAttachment ? { sourceAttachment } : {}),
    ...(typeof file.type === 'string' ? { type: file.type } : {}),
    ...(isValidBoundedId(file.attachmentId, 4096) ? { attachmentId: file.attachmentId } : {}),
    ...(typeof file.referenceLabel === 'string' && file.referenceLabel && file.referenceLabel.length <= 512 ? { referenceLabel: file.referenceLabel } : {}),
    ...(typeof file.displayName === 'string' && file.displayName.length <= 512 ? { displayName: file.displayName } : {}),
    ...(typeof file.size === 'number' && Number.isSafeInteger(file.size) && file.size >= 0 ? { size: file.size } : {}) }
}

export function attachmentDescription(file: ChatAttachmentInput): string {
  const metadata = attachmentHistoryMetadata(file)
  return metadata.referenceLabel ? `${metadata.referenceLabel}（文件：${file.name}）` : `文件 ${file.name}`
}
