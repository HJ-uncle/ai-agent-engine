export const MAX_RPC_FRAME_BYTES = 32 * 1024 * 1024 // 32 MiB

export class NdjsonFrameTooLargeError extends Error {
  readonly maxFrameBytes: number
  readonly observedBytes: number

  constructor(observedBytes: number, maxFrameBytes: number) {
    super(`NDJSON frame exceeded maximum allowed size (${observedBytes} > ${maxFrameBytes} bytes)`)
    this.name = 'NdjsonFrameTooLargeError'
    this.maxFrameBytes = maxFrameBytes
    this.observedBytes = observedBytes
  }
}

export interface NdjsonDecoderOptions {
  maxFrameBytes?: number
  onFrame: (rawJson: string) => void
  onError?: (error: Error) => void
}

/**
 * Byte-oriented NDJSON decoder.
 * Scans raw Buffers for 0x0a (`\n`) before decoding UTF-8 so multi-byte
 * characters split across arbitrary TCP/Pipe chunks never get corrupted.
 */
export class NdjsonDecoder {
  private readonly maxFrameBytes: number
  private readonly onFrame: (rawJson: string) => void
  private readonly onError?: (error: Error) => void
  private chunks: Buffer[] = []
  private bufferedBytes = 0
  private overflowed = false

  constructor(options: NdjsonDecoderOptions) {
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_RPC_FRAME_BYTES
    this.onFrame = options.onFrame
    this.onError = options.onError
  }

  push(chunk: Buffer | Uint8Array): void {
    if (this.overflowed || chunk.length === 0) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let searchStart = 0

    while (searchStart < buf.length && !this.overflowed) {
      const nlIndex = buf.indexOf(0x0a, searchStart)
      if (nlIndex === -1) {
        const remaining = searchStart === 0 ? buf : buf.subarray(searchStart)
        const nextTotal = this.bufferedBytes + remaining.length
        if (nextTotal > this.maxFrameBytes) {
          this.handleOverflow(nextTotal)
          return
        }
        // Copy small slices or retain buffer reference safely.
        this.chunks.push(Buffer.from(remaining))
        this.bufferedBytes = nextTotal
        return
      }

      const part = buf.subarray(searchStart, nlIndex)
      const frameLen = this.bufferedBytes + part.length
      if (frameLen > this.maxFrameBytes) {
        this.handleOverflow(frameLen)
        return
      }

      let lineBuf: Buffer
      if (this.chunks.length === 0) {
        lineBuf = part
      } else {
        this.chunks.push(part)
        lineBuf = Buffer.concat(this.chunks, frameLen)
        this.chunks = []
        this.bufferedBytes = 0
      }

      // Strip optional trailing CR (0x0d) for CRLF producers.
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
      }

      searchStart = nlIndex + 1

      if (lineBuf.length === 0) continue

      const line = lineBuf.toString('utf8')
      if (line.trim().length === 0) continue
      this.onFrame(line)
    }
  }

  reset(): void {
    this.chunks = []
    this.bufferedBytes = 0
    this.overflowed = false
  }

  private handleOverflow(observedBytes: number): void {
    this.chunks = []
    this.bufferedBytes = 0
    this.overflowed = true
    const err = new NdjsonFrameTooLargeError(observedBytes, this.maxFrameBytes)
    if (this.onError) {
      this.onError(err)
      return
    }
    throw err
  }
}

export function encodeNdjsonFrame(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}
