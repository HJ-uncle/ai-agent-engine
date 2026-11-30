import type { EngineConnection } from './engine.js'
import { parseEnvelope, SseDecoder, type SseEvent } from './sse.js'

export interface PendingRequest {
  requestId: string
  toolCallId: string
  name: string
  kind: 'ask' | 'permission'
  question?: string
  options?: string[]
  args?: Record<string, unknown>
  runId?: string
}

export interface ToolResponse {
  requestId: string
  toolCallId: string
  name: string
  output: string
  runId: string
}

export interface ChatEnvelope {
  id?: string
  payload: Record<string, unknown>
}

export interface ChatTurnResult {
  text: string
  runId?: string
  status?: string
  pending?: PendingRequest
  usage?: Record<string, unknown>
  error?: string
}

export interface ChatClientOptions {
  connection: EngineConnection
  sessionId: string
  tenantId: string
  /** Omit to let the running engine resolve its post-startup configuration. */
  model?: string
  cwd: string
  workspaceBindingEpoch?: string
  profile: 'code' | 'general'
  noTools: boolean
  showThinking: boolean
}

export type ChatEnvelopeHandler = (frame: ChatEnvelope) => void | Promise<void>

interface ApiErrorEnvelope {
  code?: number
  message?: string
  data?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === 'string' && record[key] ? record[key] as string : undefined
}

/**
 * Read the public pending projection emitted by both protocol generations.
 *
 * Older clients receive `ask_user` and newer clients receive
 * `permissionRequest`. During compatibility emission the two envelopes may
 * arrive separately, and older servers sometimes put the ids in different
 * fields. The CLI must be able to continue from either envelope without
 * guessing a new request identity.
 */
export function pendingFromPayload(payload: Record<string, unknown>, runId?: string): PendingRequest | undefined {
  const raw = payload.permissionRequest
  const pending = isRecord(raw) ? raw : isRecord(payload.ask_user) ? payload.ask_user : undefined
  if (!pending) return undefined
  const args = isRecord(pending.args) ? pending.args : undefined
  const toolCallId = stringValue(pending, 'toolCallId') ?? stringValue(args ?? {}, 'toolCallId')
  const requestId = stringValue(pending, 'requestId') ?? stringValue(args ?? {}, 'requestId') ?? toolCallId
  const name = stringValue(pending, 'toolName') ?? stringValue(pending, 'name') ?? (payload.ask_user ? 'ask_user' : undefined)
  if (!requestId || !toolCallId || !name) return undefined
  const kind = pending.kind === 'ask' || name === 'ask_user' ? 'ask' : 'permission'
  const options = Array.isArray(pending.options) ? pending.options.filter((item): item is string => typeof item === 'string') : undefined
  return {
    requestId, toolCallId, name, kind,
    question: stringValue(pending, 'question') ?? stringValue(pending, 'description'),
    ...(options?.length ? { options } : {}),
    ...(args ? { args } : {}),
    runId: runId ?? stringValue(pending, 'rootRunId'),
  }
}

function runIdFromPayload(payload: Record<string, unknown>): { runId?: string; status?: string } {
  const run = isRecord(payload.run) ? payload.run : undefined
  return { runId: stringValue(run ?? {}, 'runId'), status: stringValue(run ?? {}, 'status') }
}

function isTerminalStatus(status: string | undefined): boolean {
  return Boolean(status && status !== 'running' && status !== 'waiting')
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || /aborted|cancelled|canceled/i.test(error.message))
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function parseHttpError(response: Response): Promise<Error> {
  const text = await response.text()
  let parsed: ApiErrorEnvelope | undefined
  try { parsed = JSON.parse(text) as ApiErrorEnvelope } catch { /* use body below */ }
  const message = parsed?.message || text.slice(0, 500) || `HTTP ${response.status}`
  return new Error(`引擎请求失败（HTTP ${response.status}）：${message}`)
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function responseData(body: Record<string, unknown>): Record<string, unknown> | undefined {
  return isRecord(body.data) ? body.data : undefined
}

function latestAssistantText(history: unknown): string | undefined {
  if (!Array.isArray(history)) return undefined
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]
    if (!isRecord(message) || message.role !== 'assistant') continue
    if (typeof message.content === 'string') return message.content
    if (Array.isArray(message.content)) {
      const text = message.content
        .filter(isRecord)
        .filter(item => item.type === 'text' && typeof item.text === 'string')
        .map(item => item.text as string)
        .join('')
      if (text) return text
    }
  }
  return undefined
}

export class CliChatClient {
  private active?: { controller: AbortController; runId?: string }
  private lastEventId?: string

  constructor(private readonly options: ChatClientOptions) {}

  get activeRunId(): string | undefined { return this.active?.runId }

  private async applyPayload(
    result: ChatTurnResult,
    payload: Record<string, unknown>,
    onEnvelope?: ChatEnvelopeHandler,
    id?: string,
  ): Promise<void> {
    const run = runIdFromPayload(payload)
    if (run.runId) {
      result.runId = run.runId
      if (this.active) this.active.runId = run.runId
    }
    if (run.status) result.status = run.status
    if (typeof payload.content === 'string') result.text += payload.content
    if (isRecord(payload.usage)) result.usage = { ...result.usage, ...payload.usage }
    const pending = pendingFromPayload(payload, result.runId)
    if (pending) {
      // The service emits ask_user and permissionRequest for the same item.
      // Keep only one copy, keyed by the durable request identity.
      if (!result.pending || result.pending.requestId !== pending.requestId || result.pending.toolCallId !== pending.toolCallId) {
        result.pending = pending
      } else {
        result.pending = { ...result.pending, ...pending, runId: result.runId ?? pending.runId }
      }
    }
    if (typeof payload.error === 'string') result.error = payload.error
    if (onEnvelope) await onEnvelope({ ...(id ? { id } : {}), payload })
  }

  private async consumeSseResponse(
    response: Response,
    result: ChatTurnResult,
    onEnvelope?: ChatEnvelopeHandler,
  ): Promise<boolean> {
    const body = response.body
    if (!body) throw new Error('引擎没有返回 SSE body')
    const reader = body.getReader()
    const decoder = new TextDecoder()
    const sse = new SseDecoder()
    let sawDone = false
    const consume = async (events: SseEvent[]) => {
      for (const event of events) {
        if (event.id) this.lastEventId = event.id
        if (event.data === '[DONE]') {
          sawDone = true
          continue
        }
        const parsed = parseEnvelope(event)
        if (!parsed || parsed === '[DONE]') {
          if (parsed === '[DONE]') sawDone = true
          continue
        }
        await this.applyPayload(result, parsed, onEnvelope, event.id)
      }
    }
    while (true) {
      const next = await reader.read()
      if (next.done) break
      await consume(sse.push(decoder.decode(next.value, { stream: true })))
    }
    await consume(sse.push(decoder.decode()))
    await consume(sse.finish())
    return sawDone
  }

  private async applySnapshot(
    snapshot: Record<string, unknown>,
    result: ChatTurnResult,
    onEnvelope?: ChatEnvelopeHandler,
  ): Promise<void> {
    const eventId = typeof snapshot.eventId === 'string' && snapshot.eventId ? snapshot.eventId : undefined
    if (eventId) this.lastEventId = eventId
    const priorText = result.text
    let projectedText = ''
    const projection = Array.isArray(snapshot.projection) ? snapshot.projection : []
    for (const item of projection) {
      if (!isRecord(item)) continue
      if (typeof item.content === 'string') {
        projectedText += item.content
        continue
      }
      // Apply control state without replaying duplicate tool/thinking lines to
      // the terminal. The text delta is emitted once below.
      await this.applyPayload(result, item, undefined, eventId)
    }
    const run = isRecord(snapshot.run) ? snapshot.run : undefined
    if (run) await this.applyPayload(result, { run }, undefined, eventId)
    const pending = Array.isArray(run?.pending)
      ? run.pending.find(item => isRecord(item) && item.status === 'pending')
      : undefined
    if (isRecord(pending)) await this.applyPayload(result, { permissionRequest: pending }, undefined, eventId)
    const usage = isRecord(snapshot.sessionUsage) ? snapshot.sessionUsage : undefined
    if (usage && !result.usage) result.usage = usage
    if (!projectedText) projectedText = latestAssistantText(snapshot.history) ?? ''
    if (projectedText) {
      const delta = projectedText.startsWith(priorText) ? projectedText.slice(priorText.length) : priorText ? '' : projectedText
      if (delta) {
        result.text += delta
        if (onEnvelope) await onEnvelope({ ...(eventId ? { id: eventId } : {}), payload: { content: delta } })
      }
    }
  }

  private async recoverStream(
    result: ChatTurnResult,
    onEnvelope: ChatEnvelopeHandler | undefined,
    signal: AbortSignal,
    initialError?: unknown,
  ): Promise<void> {
    if (!result.runId) {
      throw initialError instanceof Error ? initialError : new Error('SSE 流已断开，且没有可恢复的 runId')
    }
    let lastError = initialError instanceof Error ? initialError : new Error('SSE 流已断开')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
      const query = new URLSearchParams({ sessionId: this.options.sessionId })
      if (this.lastEventId) query.set('lastEventId', this.lastEventId)
      try {
        const response = await fetch(`${this.options.connection.apiUrl}/chat/stream?${query.toString()}`, {
          headers: { ...this.options.connection.headers, accept: 'text/event-stream', 'x-aether-subagent-protocol': '2', 'x-aether-tenant-id': this.options.tenantId },
          signal,
        })
        if (response.ok) {
          const sawDone = await this.consumeSseResponse(response, result, onEnvelope)
          if (sawDone || result.pending || isTerminalStatus(result.status)) return
          lastError = new Error('恢复的 SSE 流提前结束，任务仍未进入终态')
        } else if (response.status === 409) {
          const body = await readJson(response)
          const snapshotResponse = await fetch(`${this.options.connection.apiUrl}/chat/snapshot?sessionId=${encodeURIComponent(this.options.sessionId)}`, {
            headers: { ...this.options.connection.headers, accept: 'application/json', 'x-aether-subagent-protocol': '2', 'x-aether-tenant-id': this.options.tenantId },
            signal,
          })
          if (!snapshotResponse.ok) throw await parseHttpError(snapshotResponse)
          const snapshotBody = await readJson(snapshotResponse)
          const snapshot = responseData(snapshotBody)
          if (!snapshot) throw new Error('恢复快照缺少 data')
          await this.applySnapshot(snapshot, result, onEnvelope)
          const finished = snapshot.finished === true
          if (result.pending || isTerminalStatus(result.status)) return
          if (finished) {
            const reason = typeof body.message === 'string' ? body.message : 'snapshot_required'
            throw new Error(`引擎已结束但无法恢复流：${reason}`)
          }
          lastError = new Error('恢复快照仍在运行，等待新的 SSE 事件')
        } else {
          throw await parseHttpError(response)
        }
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw error
        lastError = error instanceof Error ? error : new Error(String(error))
      }
      await delay(150 * (attempt + 1))
    }
    throw new Error(`SSE 流恢复失败：${lastError.message}`)
  }

  async turn(message: string, toolResponse?: ToolResponse, onEnvelope?: ChatEnvelopeHandler): Promise<ChatTurnResult> {
    const controller = new AbortController()
    this.active = { controller }
    this.lastEventId = undefined
    const payload: Record<string, unknown> = {
      message: toolResponse ? null : message,
      sessionId: this.options.sessionId,
      workspacePaths: [this.options.cwd],
      memoryScope: 'off',
      ...(this.options.workspaceBindingEpoch ? { workspaceRoot: this.options.cwd, workspaceBindingEpoch: this.options.workspaceBindingEpoch } : {}),
    }
    if (this.options.model) payload.model = this.options.model
    if (!toolResponse) {
      payload.toolProfile = this.options.profile
      if (this.options.noTools) payload.allowedTools = []
    }
    if (toolResponse) payload.toolResponse = toolResponse

    let response: Response
    try {
      response = await fetch(`${this.options.connection.apiUrl}/chat`, {
        method: 'POST',
        headers: {
          ...this.options.connection.headers,
          accept: 'text/event-stream',
          'x-aether-tenant-id': this.options.tenantId,
          'content-type': 'application/json',
          'x-aether-tool-profile': this.options.profile,
          'x-aether-run-lifetime': 'durable',
          'x-aether-subagent-protocol': '2',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
    } catch (error) {
      this.active = undefined
      throw error
    }
    if (!response.ok) {
      this.active = undefined
      throw await parseHttpError(response)
    }

    const result: ChatTurnResult = { text: '' }
    try {
      const sawDone = await this.consumeSseResponse(response, result, onEnvelope)
      if (!sawDone && !result.pending && !isTerminalStatus(result.status)) {
        await this.recoverStream(result, onEnvelope, controller.signal)
      }
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) throw error
      await this.recoverStream(result, onEnvelope, controller.signal, error)
    } finally {
      this.active = undefined
    }
    return result
  }

  async cancel(runId = this.active?.runId): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    try {
      const response = await fetch(`${this.options.connection.apiUrl}/chat/cancel`, {
        method: 'POST',
        headers: { ...this.options.connection.headers, 'content-type': 'application/json', 'x-aether-tenant-id': this.options.tenantId },
        body: JSON.stringify({ sessionId: this.options.sessionId, ...(runId ? { runId } : {}) }),
        signal: controller.signal,
      })
      if (!response.ok) return false
      const body = await response.json() as ApiErrorEnvelope
      const data = isRecord(body.data) ? body.data : undefined
      return data?.cancelled === true || data?.settled === true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      this.active?.controller.abort()
    }
  }
}


