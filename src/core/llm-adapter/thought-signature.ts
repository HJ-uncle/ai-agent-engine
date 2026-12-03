// This token is part of the AIGW Gemini compatibility contract, not the model's real signature.
export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator'

export function thoughtSignatureRoute(provider: string, model: string, baseURL?: string): string | undefined {
  let host = ''
  try { host = new URL(baseURL ?? '').hostname.toLowerCase() } catch { /* A custom gateway may use a non-URL transport. */ }
  const gateway = provider.toLowerCase() === 'aigw' || host.includes('aigw')
  const gemini = provider.toLowerCase() === 'gemini' || host.includes('googleapis.com')
  return (gateway || gemini) && model.toLowerCase().includes('gemini') ? `${model}\0${baseURL ?? ''}` : undefined
}

export function readThoughtSignature(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const call = value as Record<string, unknown>
  for (const container of [call, call.function, call.extra_content, call.extraContent]) {
    if (!container || typeof container !== 'object') continue
    const record = container as Record<string, unknown>
    const direct = record.thought_signature ?? record.thoughtSignature
    if (typeof direct === 'string' && direct) return direct
    const nested = record.extra_content ?? record.extraContent
    if (nested && typeof nested === 'object') {
      const signature = (nested as Record<string, unknown>).google
      if (signature && typeof signature === 'object') {
        const text = (signature as Record<string, unknown>).thought_signature
        if (typeof text === 'string' && text) return text
      }
    }
    const google = record.google
    if (google && typeof google === 'object') {
      const text = (google as Record<string, unknown>).thought_signature
      if (typeof text === 'string' && text) return text
    }
  }
  return undefined
}

export function mergeThoughtSignature(previous: string | undefined, next: string | undefined): string | undefined {
  if (!next) return previous
  return !previous || previous === next ? next : undefined
}

export function toolThoughtSignature(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const signature = (value as {toolCall?: unknown}).toolCall
  if (!signature || typeof signature !== 'object') return undefined
  const text = (signature as Record<string, unknown>).thoughtSignature
  return typeof text === 'string' && text ? text : undefined
}
