import type { CommandJobSnapshot, CommandOutputDeltaEvent, CommandOutputSubscriptionOptions } from './types.js'

export const DEFAULT_OUTPUT_FLUSH_INTERVAL_MS = 75
export const DEFAULT_OUTPUT_FLUSH_BYTES = 4 * 1024
export const DEFAULT_OUTPUT_MAX_FRAME_BYTES = 8 * 1024
export const DEFAULT_OUTPUT_MAX_TOTAL_BYTES = 256 * 1024
export const DEFAULT_OUTPUT_MAX_TOTAL_FRAMES = 200

export type CommandOutputDeltaListener = (event: CommandOutputDeltaEvent) => void

/**
 * Split a UTF-16 JS string into chunks whose UTF-8 byte length is at most `maxBytes`,
 * never splitting UTF-16 surrogate pairs or multi-byte UTF-8 code points.
 */
export function splitUtf8Safe(text: string, maxBytes: number): string[] {
  if (!text) return []
  const limit = Math.max(4, Math.floor(maxBytes))
  if (Buffer.byteLength(text, 'utf8') <= limit) return [text]
  const chunks: string[] = []
  let start = 0
  let chunkBytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    const isSurrogatePair = code >= 0xd800 && code <= 0xdbff && index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff
    const step = isSurrogatePair ? 2 : 1
    const charBytes = isSurrogatePair ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3
    if (chunkBytes > 0 && chunkBytes + charBytes > limit) {
      chunks.push(text.slice(start, index))
      start = index
      chunkBytes = 0
    }
    chunkBytes += charBytes
    index += step
  }
  if (start < text.length) chunks.push(text.slice(start))
  return chunks
}

/**
 * Take the leading prefix of `text` whose UTF-8 byte length is at most `maxBytes`,
 * never splitting a surrogate pair. Returns `{ head, tail, headBytes, tailBytes }`.
 */
function takeUtf8Prefix(text: string, maxBytes: number): { head: string; tail: string; headBytes: number; tailBytes: number } {
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (maxBytes <= 0) return { head: '', tail: text, headBytes: 0, tailBytes: totalBytes }
  if (totalBytes <= maxBytes) return { head: text, tail: '', headBytes: totalBytes, tailBytes: 0 }
  let chunkBytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    const isSurrogatePair = code >= 0xd800 && code <= 0xdbff && index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff
    const step = isSurrogatePair ? 2 : 1
    const charBytes = isSurrogatePair ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3
    if (chunkBytes + charBytes > maxBytes) break
    chunkBytes += charBytes
    index += step
  }
  return {
    head: text.slice(0, index),
    tail: text.slice(index),
    headBytes: chunkBytes,
    tailBytes: totalBytes - chunkBytes,
  }
}

export interface CommandOutputSubscriberInit extends CommandOutputSubscriptionOptions {
  jobId: string
  pty?: boolean
  listener: CommandOutputDeltaListener
  onComplete?: (job: CommandJobSnapshot) => void
}

/**
 * Per-subscriber throttler, UTF-8 frame slicer, and high-frequency budget guard.
 * Guarantees:
 * - Batch window of 75ms or 4KB UTF-8 (configurable)
 * - Hard per-frame UTF-8 cap of 8KB with surrogate-pair safety
 * - Cumulative byte & frame budgets with accurate `droppedBytes` accounting
 * - Trailing buffer flush before completion notification
 */
export class CommandOutputSubscriber {
  private readonly jobId: string
  private readonly pty: boolean
  private readonly toolCallId?: string
  private readonly listener: CommandOutputDeltaListener
  private readonly onComplete?: (job: CommandJobSnapshot) => void
  private readonly flushIntervalMs: number
  private readonly flushBytes: number
  private readonly maxFrameBytes: number
  private readonly maxTotalBytes: number
  private readonly maxTotalFrames: number

  private pendingStream: 'stdout' | 'stderr' | 'pty' | null = null
  private pendingText = ''
  private pendingBytes = 0
  private pendingOffset = 0
  private pendingSeq = 0
  private timer: NodeJS.Timeout | null = null

  private emittedBytes = 0
  private emittedFrames = 0
  private droppedBytes = 0
  private lastReportedDroppedBytes = 0
  private lastStream: 'stdout' | 'stderr' | 'pty'
  private lastOffset = 0
  private lastSeq = 0
  private closed = false

  constructor(init: CommandOutputSubscriberInit) {
    this.jobId = init.jobId
    this.pty = Boolean(init.pty)
    this.toolCallId = init.toolCallId
    this.listener = init.listener
    this.onComplete = init.onComplete
    this.flushIntervalMs = Math.max(1, Math.floor(init.flushIntervalMs ?? DEFAULT_OUTPUT_FLUSH_INTERVAL_MS))
    this.flushBytes = Math.max(64, Math.floor(init.flushBytes ?? DEFAULT_OUTPUT_FLUSH_BYTES))
    this.maxFrameBytes = Math.max(64, Math.floor(init.maxFrameBytes ?? DEFAULT_OUTPUT_MAX_FRAME_BYTES))
    this.maxTotalBytes = Math.max(this.maxFrameBytes, Math.floor(init.maxTotalBytes ?? DEFAULT_OUTPUT_MAX_TOTAL_BYTES))
    this.maxTotalFrames = Math.max(1, Math.floor(init.maxTotalFrames ?? DEFAULT_OUTPUT_MAX_TOTAL_FRAMES))
    this.lastStream = this.pty ? 'pty' : 'stdout'
  }

  push(stream: 'stdout' | 'stderr' | 'pty', text: string, offset: number, seq: number): void {
    if (this.closed || !text) return
    const bytes = Buffer.byteLength(text, 'utf8')
    this.lastStream = stream
    this.lastOffset = offset + bytes
    this.lastSeq = seq

    if (this.emittedFrames >= this.maxTotalFrames || this.emittedBytes >= this.maxTotalBytes) {
      this.droppedBytes += bytes
      return
    }

    if (this.pendingStream !== null && this.pendingStream !== stream) {
      this.flush()
      if (this.emittedFrames >= this.maxTotalFrames || this.emittedBytes >= this.maxTotalBytes) {
        this.droppedBytes += bytes
        return
      }
    }

    if (this.pendingStream === null) {
      this.pendingStream = stream
      this.pendingOffset = offset
    }
    this.pendingText += text
    this.pendingBytes += bytes
    this.pendingSeq = seq

    if (this.pendingBytes >= this.flushBytes) {
      this.flush()
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.flush()
      }, this.flushIntervalMs)
      this.timer.unref?.()
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.closed || !this.pendingText || !this.pendingStream) {
      this.pendingText = ''
      this.pendingBytes = 0
      this.pendingStream = null
      return
    }

    const stream = this.pendingStream
    const text = this.pendingText
    let chunkOffset = this.pendingOffset
    const seq = this.pendingSeq
    this.pendingText = ''
    this.pendingBytes = 0
    this.pendingStream = null

    const pieces = splitUtf8Safe(text, this.maxFrameBytes)
    for (const piece of pieces) {
      if (this.closed) return
      const pieceBytes = Buffer.byteLength(piece, 'utf8')
      if (this.emittedFrames >= this.maxTotalFrames || this.emittedBytes >= this.maxTotalBytes) {
        this.droppedBytes += pieceBytes
        chunkOffset += pieceBytes
        continue
      }
      const remainingBytes = this.maxTotalBytes - this.emittedBytes
      if (pieceBytes > remainingBytes) {
        const { head, headBytes, tailBytes } = takeUtf8Prefix(piece, remainingBytes)
        this.droppedBytes += tailBytes
        if (head) {
          this.emit({
            ...(this.toolCallId ? { toolCallId: this.toolCallId } : {}),
            jobId: this.jobId,
            stream,
            delta: head,
            offset: chunkOffset,
            seq,
            ...(this.droppedBytes > 0 ? { droppedBytes: this.droppedBytes } : {}),
            ...(this.pty ? { pty: true } : {}),
          })
          this.emittedBytes += headBytes
          this.emittedFrames++
          this.lastReportedDroppedBytes = this.droppedBytes
        }
        chunkOffset += pieceBytes
        continue
      }

      this.emit({
        ...(this.toolCallId ? { toolCallId: this.toolCallId } : {}),
        jobId: this.jobId,
        stream,
        delta: piece,
        offset: chunkOffset,
        seq,
        ...(this.droppedBytes > 0 ? { droppedBytes: this.droppedBytes } : {}),
        ...(this.pty ? { pty: true } : {}),
      })
      this.emittedBytes += pieceBytes
      this.emittedFrames++
      this.lastReportedDroppedBytes = this.droppedBytes
      chunkOffset += pieceBytes
    }
  }

  finish(job: CommandJobSnapshot): void {
    if (this.closed) return
    this.flush()
    if (this.droppedBytes > this.lastReportedDroppedBytes && !this.closed) {
      this.emit({
        ...(this.toolCallId ? { toolCallId: this.toolCallId } : {}),
        jobId: this.jobId,
        stream: this.lastStream,
        delta: '',
        offset: this.lastOffset,
        seq: this.lastSeq,
        droppedBytes: this.droppedBytes,
        ...(this.pty ? { pty: true } : {}),
      })
      this.lastReportedDroppedBytes = this.droppedBytes
    }
    this.closed = true
    try {
      this.onComplete?.(job)
    } catch {
      // Never let a subscriber callback break job finalization.
    }
  }

  dispose(): void {
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pendingText = ''
    this.pendingBytes = 0
    this.pendingStream = null
  }

  private emit(event: CommandOutputDeltaEvent): void {
    try {
      this.listener(event)
    } catch {
      // Isolate subscriber errors so one consumer cannot break command output or other listeners.
    }
  }
}
