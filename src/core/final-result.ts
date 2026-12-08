/** A final result is explicit delivery, independent of the file-operation ledger. */
export interface FinalResultItem {
  id: string
  name: string
  path: string
  mimeType: string
  size: number
  sha256: string
  assetId: string
  kind: 'image' | 'file'
  sourceImage?: { runId: string; assetId: string }
  sourceAttachment?: { messageId: string; attachmentId: string }
  /** The exact prompt sent for this output, and only the immutable inputs consumed by it. Indices are 1-based. */
  imageFrame?: { index: number; prompt: string; inputAssetIds: string[]; durationMs?: number }
  /** Session media asset reference for streaming video/audio deliverables without 32 MiB base64 copies. */
  mediaAssetId?: string
  mediaJobId?: string
  /** Exact ordinary-chat invocation, used to settle its canvas placeholder on replay. */
  toolCallId?: string
  durationMs?: number
  width?: number
  height?: number
  /** Produced from a stored child receipt, never supplied as a display-only claim. */
  producerChildSessionId?: string
  producerRunId?: string
  producerArtifactId?: string
}

export interface FinalResultImageModel {
  modelId: string
  displayName?: string
  imageHostModel?: string
}

export interface FinalResult {
  schemaVersion: 1
  presentation?: 'generated-image'
  /** Verified per-file media publication, before the root's final delivery. */
  incremental?: 'generated-media'
  sessionId: string
  turnId: string
  runId: string
  assistantMessageId: string
  text: string
  items: FinalResultItem[]
  imageInputs?: FinalResultItem[]
  /** Actual image generation model executed for this turn (persisted for direct and delegated runs). */
  imageModel?: FinalResultImageModel
  publishedAt: number
}

export const MAX_RESULT_ASSET_BYTES = 32 * 1024 * 1024
export const MAX_RESULT_TOTAL_BYTES = 128 * 1024 * 1024
export const MAX_RESULT_ITEMS = 16
