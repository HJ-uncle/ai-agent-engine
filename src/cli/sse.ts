export interface SseEvent {
  id?: string
  event?: string
  data: string
}

/** Incremental SSE decoder. It tolerates CRLF, comments, split UTF-8 chunks and multi-line data. */
export class SseDecoder {
  private buffer = ''

  push(text: string): SseEvent[] {
    this.buffer += text
    this.buffer = this.buffer.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
    const events: SseEvent[] = []
    while (true) {
      const boundary = this.buffer.indexOf('\n\n')
      if (boundary < 0) break
      const block = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      const event = parseSseBlock(block)
      if (event) events.push(event)
    }
    return events
  }

  finish(): SseEvent[] {
    if (!this.buffer.trim()) return []
    const event = parseSseBlock(this.buffer)
    this.buffer = ''
    return event ? [event] : []
  }
}

export function parseSseBlock(block: string): SseEvent | undefined {
  let id: string | undefined
  let event: string | undefined
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const separator = line.indexOf(':')
    const field = separator < 0 ? line : line.slice(0, separator)
    const rawValue = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '')
    if (field === 'id') id = rawValue
    else if (field === 'event') event = rawValue
    else if (field === 'data') data.push(rawValue)
  }
  if (!data.length) return undefined
  return { ...(id ? { id } : {}), ...(event ? { event } : {}), data: data.join('\n') }
}

export function parseEnvelope(event: SseEvent): Record<string, unknown> | '[DONE]' | undefined {
  if (event.data === '[DONE]') return '[DONE]'
  try {
    const parsed: unknown = JSON.parse(event.data)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}
