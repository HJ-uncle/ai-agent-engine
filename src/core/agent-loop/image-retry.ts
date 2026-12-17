import { createHash } from 'node:crypto'
import type { Message } from '../agent-context/types.js'
import { prepareImageForAnalysis, type ImagePrecision } from '../utils/image-preparation.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageToolPayload, MAX_NATIVE_IMAGE_BASE64_CHARS } from '../utils/multimodal-context.js'

export function imagePrecision(value: unknown): ImagePrecision | undefined {
  return value === 'high' || value === 'standard' || value === 'overview' || value === 'original' ? value : undefined
}

export function explicit413(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as Record<string, unknown>
  return (e.status ?? e.statusCode ?? e.httpStatus ?? e.providerStatus ?? e.responseStatus) === 413
}

type Variant = { dataUrl: string; width?: number; height?: number; precision: 'overview' }

function key(url: string, metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return
  const info = metadata as Record<string, unknown>
  const precision = imagePrecision(info.precision)
  if (!precision || info.exact === true || (precision === 'original' && info.exact !== false)) return
  if (typeof url !== 'string' || url.length > MAX_NATIVE_IMAGE_BASE64_CHARS + 32 || !/^data:image\/(png|jpeg|webp);base64,/.test(url)) return
  return createHash('sha256').update(url).digest('hex')
}

// Only model-facing projections are changed. Keep both content fields consistent:
// adapters may project modelInputContent again just before serializing the request.
function replace(message: Message, content: Message['content']): Message {
  return { ...message, content, ...(message.modelInputContent !== undefined ? { modelInputContent: content } : {}) }
}

/** One recovery per run, not per iteration. Match the rejected pixel bytes rather
 * than a path: edits, higher-resolution reads and explicit originals stay intact. */
export class ImageRetry {
  private readonly variants = new Map<string, Variant>()
  private attempted = false

  apply(message: Message): Message {
    return this.project(message)
  }

  private project(message: Message, candidates?: Map<string, string>): Message {
    if (!candidates && !this.variants.size) return message
    const variant = (url: string, metadata: unknown) => {
      const id = key(url, metadata)
      if (!id) return
      candidates?.set(id, url)
      return this.variants.get(id)
    }
    const content = modelMessageContent(message)
    if (message.role === 'tool') {
      const payload = imageToolPayload(content)
      const smaller = payload && variant(payload.dataUrl, payload)
      if (smaller) return replace(message, JSON.stringify({ ...payload, ...smaller }))
    }
    const images = message.metadata?.initialVisionImages
    if (message.role !== 'user' || !Array.isArray(content) || !Array.isArray(images)
      || content.filter(part => part.type === 'image_url').length !== images.length) return message
    const updated = images.slice()
    let ordinal = 0
    let changed = false
    const parts = content.map(part => {
      if (part.type !== 'image_url') return part
      const index = ordinal++
      const smaller = variant(part.image_url?.url, images[index])
      if (!smaller) return part
      changed = true
      updated[index] = { ...images[index], precision: smaller.precision }
      return { ...part, image_url: { ...part.image_url, url: smaller.dataUrl } }
    })
    return changed ? { ...replace(message, parts), metadata: { ...message.metadata, initialVisionImages: updated } } : message
  }

  async *stream<T>(messages: Message[], dispatch: (input: Message[]) => AsyncIterable<T>, signal?: AbortSignal): AsyncGenerator<T> {
    let started = false
    try {
      for await (const chunk of dispatch(messages)) {
        started = true
        yield chunk
      }
    } catch (error) {
      if (started || !explicit413(error) || (error as Error).name === 'AbortError') throw error
      const reduced = await this.reduce(messages, signal)
      if (!reduced) throw error
      yield* dispatch(reduced)
    }
  }

  async reduce(messages: Message[], signal?: AbortSignal): Promise<Message[] | undefined> {
    if (this.attempted || signal?.aborted) return
    this.attempted = true
    const candidates = new Map<string, string>()
    for (const message of messages) this.project(message, candidates)
    for (const [id, url] of candidates) {
      if (signal?.aborted) return
      const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
      const result = await prepareImageForAnalysis(bytes, url.slice(5, url.indexOf(';')), 'overview')
      if (!result.isAnalysisVariant) continue
      const dataUrl = `data:${result.mime};base64,${result.buffer.toString('base64')}`
      // Avoid replay for negligible encoder/padding changes.
      if (url.length - dataUrl.length < Math.max(256, url.length * 0.1)) continue
      this.variants.set(id, { dataUrl, width: result.width, height: result.height, precision: 'overview' })
    }
    if (this.variants.size && !signal?.aborted) return messages.map(message => this.apply(message))
  }
}
