import { AnthropicError } from '@anthropic-ai/sdk'

export const MAX_ERROR_FRAME = 8192
export const safeProviderId = (value: unknown): string | undefined => typeof value === 'string' &&
  (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) || /^(?:req|request|msg|resp)_[A-Za-z0-9]{8,64}$/.test(value)) ? value : undefined
const object = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

// MessageStream 0.20 preserves subclasses of AnthropicError across its async iterator.
export class DataInspectionError extends AnthropicError {
  readonly code = 'DATA_INSPECTION_FAILED'
  readonly retryable = false
  constructor(readonly direction: 'input' | 'output' | 'unknown', readonly providerRequestId?: string) {
    const subject = direction === 'input' ? '本次请求的输入' : direction === 'output' ? '本次模型输出' : '本次调用'
    super(`模型服务报告${subject}未通过内容审核，本次执行已停止。请检查已有成果和任务内容后再决定下一步。${providerRequestId ? ` 请求 ID：${providerRequestId}` : ''}`)
    this.name = 'DataInspectionError'
  }
}

/** Match a machine code in a provider error envelope; never infer a refusal from prose or HTTP 400 alone. */
export function inspectionPayload(payload: unknown, headerId?: unknown): DataInspectionError | undefined {
  const envelope = object(payload), detail = object(envelope?.error) ?? envelope
  if (detail?.code !== 'DataInspectionFailed') return
  const message = typeof detail.message === 'string' ? detail.message.slice(0, MAX_ERROR_FRAME) : ''
  const direction = /\binput or output\b/i.test(message) ? 'unknown' : /\binput data may contain inappropriate content\b/i.test(message) ? 'input'
    : /\boutput data may contain inappropriate content\b/i.test(message) ? 'output' : 'unknown'
  return new DataInspectionError(direction, safeProviderId(envelope?.request_id) ?? safeProviderId(detail.request_id) ?? safeProviderId(headerId))
}

export function inspectionBody(raw: unknown, id?: unknown): DataInspectionError | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_ERROR_FRAME) return
  const body = raw.trim().replace(/^\d{3}[ \t]+/, '')
  const sse = /^event:[ \t]*error[ \t]*\r?\n((?:data:[^\r\n]*(?:\r?\n|$))+)$/.exec(body)
  const json = sse ? sse[1].trimEnd().split(/\r?\n/).map(line => line.slice(5)).join('\n').trim() : body
  if (!json.startsWith('{')) return
  try { return inspectionPayload(JSON.parse(json), id) } catch { return }
}

export function inspectionFailure(error: unknown): DataInspectionError | undefined {
  if (error instanceof DataInspectionError) return error
  const e = object(error)
  if (!e) return
  const header = object(e.headers), id = header?.['x-request-id'] ?? header?.['request-id']
  return inspectionPayload(e.error, id) ?? (typeof e.status === 'number' ? inspectionBody(e.message, id) : undefined)
}
