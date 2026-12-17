import type { AgentContext } from '../../../core/agent-context/index.js'

import type { ImagePrecision } from '../../../core/utils/image-preparation.js'

export interface ReadOptions {
  imageDetail?: ImagePrecision | 'auto'
  imageSource?: { buffer: Buffer; originalHash: string }
  mode?: 'auto' | 'full' | 'summary' | 'vision' | 'ocr'
  language?: string
  encoding?: string
  startLine?: number
  endLine?: number
}

export interface ReadResult {
  type: string
  data: any
  /** Set by the image handler itself, never inferred from ordinary file JSON. */
  image?: { filename: string; mimeType: string; size: number; precision: ImagePrecision; exact: boolean; width?: number; height?: number; dataUrl: string; hasDataUrl: true }
  raw?: string
  content?: string // 用于向 AI 展示的文本内容
}

export interface FileHandler {
  extensions: string[]
  read(path: string, ctx: AgentContext, options?: ReadOptions): Promise<ReadResult>
  write(path: string, data: any, ctx: AgentContext): Promise<void>
}
