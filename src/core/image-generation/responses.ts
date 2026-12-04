import { MAX_RESULT_ASSET_BYTES } from '../final-result.js'

export class ImageResponsesError extends Error {}
const reject = (message: string): never => { throw new ImageResponsesError(message) }
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const noImage = () => reject('Responses 没有返回一张完整图片，请检查调用模型、图像模型和网关的出图工具权限。')
const maxEvent = Math.ceil(MAX_RESULT_ASSET_BYTES / 3) * 4 + 256 * 1024
const tooLarge = () => reject('Responses 图像数据超过大小上限。')
function imageItem(item: unknown): { id?: string; result: string } {
  if (!record(item) || item.type !== 'image_generation_call' || item.status !== 'completed' || typeof item.result !== 'string' || !item.result) return noImage()
  if (item.result.length > maxEvent) return tooLarge()
  return { id: typeof item.id === 'string' ? item.id : undefined, result: item.result }
}
function completedOutput(response: unknown, done?: { id?: string; result: string }): string {
  if (!record(response) || response.status !== 'completed' || response.error != null || response.incomplete_details != null || !Array.isArray(response.output)) return noImage()
  const items = response.output.filter(item => record(item) && item.type === 'image_generation_call')
  // A small completion envelope without repeated output is common in Codex-compatible streams.
  if (!items.length && done && !response.output.length) return done.result
  if (items.length !== 1) return noImage()
  const image = imageItem(items[0])
  if (done && (done.id && image.id && done.id !== image.id || done.result !== image.result)) return noImage()
  return image.result
}
export const responsesJsonImage = (value: unknown): string => completedOutput(value)

/** Each completed image may appear twice (output_item.done, then response.completed). Partial-image and tool-completed events are not deliverables. */
export async function readResponsesImageStream(response: Response): Promise<string> {
  if (!response.body) return noImage()
  const reader = response.body.getReader()
  let release = false, total = 0, eventBytes = 0, remainingCR = false, eventCount = 0
  let lineParts: Uint8Array[] = [], data: string[] = [], eventName = '', finished: string | undefined
  let done: ReturnType<typeof imageItem> | undefined
  function finishEvent() {
    if (!data.length) { eventBytes = 0; eventName = ''; return }
    if (++eventCount > 16384) return tooLarge()
    const raw = data.join('\n'), name = eventName; data = []; eventName = ''; eventBytes = 0
    if (raw.trim() === '[DONE]') { if (!finished) return noImage(); return }
    let body: unknown
    try { body = JSON.parse(raw) } catch { return noImage() }
    if (!record(body) || typeof body.type !== 'string' || (name && name !== 'message' && name !== body.type)) return noImage()
    if (body.type === 'error' || body.type === 'response.failed' || body.type === 'response.incomplete' || body.type === 'response.cancelled' || finished !== undefined) return noImage()
    if (body.type === 'response.output_item.done' && record(body.item) && body.item.type === 'image_generation_call') {
      if (done) return noImage()
      done = imageItem(body.item)
    } else if (body.type === 'response.completed') finished = completedOutput(body.response, done)
  }
  function line() {
    const text = Buffer.concat(lineParts).toString('utf8'); lineParts = []
    if (!text) { finishEvent(); return }
    if (text.startsWith('data:')) data.push(text.slice(5).replace(/^ /, ''))
    else if (text.startsWith('event:')) eventName = text.slice(6).trim()
  }
  try {
    // Bound memory before JSON decoding; collect slices instead of repeatedly copying a many-MiB Base64 line.
    const streamLimit = maxEvent * 2 + 1024 * 1024
    if (Number(response.headers.get('content-length') ?? 0) > streamLimit) return tooLarge()
    for (;;) {
      const { done: eof, value } = await reader.read(); if (eof) break
      total += value.length; if (total > streamLimit) return tooLarge()
      let start = 0
      for (let i = 0; i < value.length; i++) {
        const c = value[i]
        if (remainingCR) { remainingCR = false; if (c === 10) { start = i + 1; continue } }
        if (c !== 10 && c !== 13) continue
        eventBytes += i - start + 1; if (eventBytes > maxEvent) return tooLarge()
        if (i > start) lineParts.push(value.subarray(start, i)); line(); remainingCR = c === 13; start = i + 1
      }
      if (start < value.length) { eventBytes += value.length - start; if (eventBytes > maxEvent) return tooLarge(); lineParts.push(value.subarray(start)) }
      // response.completed is terminal. Do not wait for a proxy to close its keep-alive socket.
      if (finished !== undefined) return finished
    }
    // EOF before a framed completion is not proof of success even when output_item.done was received.
    release = true; return noImage()
  } finally { if (!release) await reader.cancel().catch(() => undefined); reader.releaseLock() }
}
