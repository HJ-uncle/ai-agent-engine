import { throwIfAborted } from '../../core/utils/abort.js'
import {
  MCPJsonRpcError,
  type MCPCallToolOptions,
  type MCPClient,
  type MCPClientOptions,
  type MCPNotificationListener,
  type MCPPromptGetResult,
  type MCPPromptListResult,
  type MCPResourceListResult,
  type MCPResourceReadResult,
  type MCPResourceTemplateListResult,
  type MCPServerCapabilities,
  type MCPServerConfig,
  type MCPServerRequestHandler,
  type MCPToolDefinition,
} from './types.js'
import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { guardedHttp, type NetworkContext } from '../../security/guarded-http.js'
import { extensionPolicy } from '../../security/tool-policy.js'
import { getSecurityMode } from '../../security/policy-engine.js'
import {
  buildSandboxedExtensionEnv,
  defaultSensitiveDenyReadPaths,
  isForbiddenSandboxEnvKey,
  resolveExtensionFsMode,
  resolveExtensionNetworkPolicy,
  resolveWorkspaceSandboxCache,
} from '../../core/sandbox/extension-policy.js'
import { resolveActiveSandboxAdapter } from '../../core/sandbox/registry.js'
import type { SandboxedProcessHandle } from '../../core/sandbox/types.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { validateOperationTimeout } from '../../core/utils/operation-timeout.js'
import { stopCommandProcessTree } from '../../core/command-jobs/process-tree.js'
import { renderMcpResult } from './result.js'
import { stdioCommand } from './stdio-command.js'

let _rpcId = 1

interface JsonRpcFrame {
  jsonrpc?: '2.0'
  id?: string | number | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

interface LegacySseSession {
  controller: AbortController
  reader?: ReadableStreamDefaultReader<Uint8Array>
  endpoint?: string
  closed: boolean
  pending: Map<number, PendingRpc>
  resolveEndpoint: () => void
  rejectEndpoint: (error: unknown) => void
}

interface StreamableSseSession {
  controller: AbortController
  reader?: ReadableStreamDefaultReader<Uint8Array>
  closed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSseEvent(frame: string): { event: string; data: string } {
  let event = 'message'
  const data: string[] = []
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '')
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  return { event, data: data.join('\n') }
}

/**
 * Pausable timeout timer used so in-flight RPC calls (e.g. tools/call) do not
 * prematurely expire while awaiting interactive server requests such as
 * elicitation/create.
 */
class PausableDeadline {
  private remainingMs: number
  private startedAt = 0
  private timer?: ReturnType<typeof setTimeout>
  private pausedCount: number
  private disposed = false

  constructor(
    timeoutMs: number,
    private readonly onTimeout: () => void,
    initialPauseDepth = 0,
  ) {
    this.remainingMs = timeoutMs
    this.pausedCount = initialPauseDepth
    if (this.remainingMs > 0 && this.pausedCount === 0) {
      this.schedule()
    }
  }

  private schedule(): void {
    if (this.disposed || this.remainingMs <= 0 || this.pausedCount > 0) return
    this.startedAt = Date.now()
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.disposed) {
        this.disposed = true
        this.onTimeout()
      }
    }, this.remainingMs)
    this.timer.unref?.()
  }

  pause(): void {
    if (this.disposed) return
    this.pausedCount++
    if (this.pausedCount === 1 && this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
      const elapsed = Date.now() - this.startedAt
      this.remainingMs = Math.max(1, this.remainingMs - elapsed)
    }
  }

  resume(): void {
    if (this.disposed || this.pausedCount === 0) return
    this.pausedCount--
    if (this.pausedCount === 0 && this.remainingMs > 0) {
      this.schedule()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}

/**
 * MCP 客户端 —— 支持四种传输与完整双向 JSON-RPC 2.0：
 *   1. stdio（子进程双向管道）
 *   2. MCP Streamable HTTP（JSON-RPC 2.0 POST + 可选 Mcp-Session-Id 后台 GET SSE 流）
 *   3. 旧版 MCP SSE（GET 事件流 + POST /messages，结果与双向帧按 JSON-RPC 分发）
 *   4. 兼容旧版 REST 风格（GET /tools, POST /tools/:name）
 */
export class HTTPMCPClient implements MCPClient {
  private connected = false
  private cachedTools: MCPToolDefinition[] = []
  private serverCapabilities: MCPServerCapabilities = {}
  private mode: 'jsonrpc' | 'rest' = 'jsonrpc'
  private sessionId?: string
  private legacySse?: LegacySseSession
  private streamableSse?: StreamableSseSession
  private process?: ChildProcessWithoutNullStreams
  private sandboxHandle?: SandboxedProcessHandle
  private processStartedAt = 0
  private stdioBuffer = Buffer.alloc(0)
  private stdioPending = new Map<number, PendingRpc>()
  private notificationListeners = new Set<MCPNotificationListener>()
  private requestHandler?: MCPServerRequestHandler
  private activeDeadlines = new Set<PausableDeadline>()
  private pauseDepth = 0

  constructor(
    private readonly config: MCPServerConfig,
    private readonly securityContext: NetworkContext = { tenantId: 'default', sessionId: '' },
    private readonly options: MCPClientOptions = {},
  ) {
    validateOperationTimeout(config.timeoutMs)
  }

  getServerConfig(): MCPServerConfig {
    return this.config
  }

  getServerCapabilities(): MCPServerCapabilities {
    return this.serverCapabilities
  }

  getSessionId(): string | undefined {
    return this.sessionId
  }

  isConnected(): boolean {
    return this.connected
  }

  onNotification(listener: MCPNotificationListener): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  setRequestHandler(handler: MCPServerRequestHandler | undefined): void {
    this.requestHandler = handler
  }

  private createDeadline(timeoutMs: number, onTimeout: () => void): PausableDeadline | undefined {
    if (timeoutMs <= 0) return undefined
    const deadline = new PausableDeadline(timeoutMs, () => {
      this.activeDeadlines.delete(deadline)
      onTimeout()
    }, this.pauseDepth)
    this.activeDeadlines.add(deadline)
    return deadline
  }

  private disposeDeadline(deadline?: PausableDeadline): void {
    if (!deadline) return
    this.activeDeadlines.delete(deadline)
    deadline.dispose()
  }

  private pauseRpcTimeouts(): void {
    this.pauseDepth++
    for (const deadline of this.activeDeadlines) deadline.pause()
  }

  private resumeRpcTimeouts(): void {
    if (this.pauseDepth === 0) return
    this.pauseDepth--
    for (const deadline of this.activeDeadlines) deadline.resume()
  }

  private requestSignal(defaultMs: number, signal?: AbortSignal): AbortSignal | undefined {
    const timeoutMs = this.config.timeoutMs ?? defaultMs
    return timeoutMs === 0 ? signal : signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  }

  private httpTimeoutOptions(timeoutMs = this.config.timeoutMs) {
    return { timeoutMs, overridePolicyTimeout: timeoutMs !== undefined }
  }

  // ── 统一入站 JSON-RPC 2.0 帧分发器 ────────────────────────────────────────
  private handleInboundPayload(
    raw: unknown,
    pendingMap?: Map<number, PendingRpc>,
    matchId?: number,
  ): { matched: true; result?: unknown; error?: Error } | undefined {
    if (Array.isArray(raw)) {
      let matched: { matched: true; result?: unknown; error?: Error } | undefined
      for (const item of raw) {
        const res = this.handleInboundFrame(item, pendingMap, matchId)
        if (res?.matched) matched = res
      }
      return matched
    }
    return this.handleInboundFrame(raw, pendingMap, matchId)
  }

  private handleInboundFrame(
    raw: unknown,
    pendingMap?: Map<number, PendingRpc>,
    matchId?: number,
  ): { matched: true; result?: unknown; error?: Error } | undefined {
    if (!isRecord(raw)) return undefined
    const frame = raw as JsonRpcFrame
    const hasMethod = typeof frame.method === 'string' && frame.method.length > 0
    const hasId = typeof frame.id === 'number' || typeof frame.id === 'string'

    // 1. Server Request (has id AND method)
    if (hasId && hasMethod) {
      void this.dispatchServerRequest(frame.id as string | number, frame.method!, isRecord(frame.params) ? frame.params : undefined)
      return undefined
    }

    // 2. Server Notification (no id, has method)
    if (!hasId && hasMethod) {
      const notification = {
        method: frame.method!,
        ...(isRecord(frame.params) ? { params: frame.params } : {}),
      }
      for (const listener of this.notificationListeners) {
        try {
          listener(notification)
        } catch {
          // Listener errors must never crash transport stream processing.
        }
      }
      return undefined
    }

    // 3. Response (has id, no method)
    if (hasId && !hasMethod) {
      const error = frame.error ? new Error(`MCP error: ${frame.error.message}`) : undefined
      if (matchId !== undefined && frame.id === matchId) {
        return { matched: true, ...(error ? { error } : { result: frame.result }) }
      }
      if (pendingMap && typeof frame.id === 'number') {
        const pending = pendingMap.get(frame.id)
        if (!pending) return undefined
        pendingMap.delete(frame.id)
        if (error) pending.reject(error)
        else pending.resolve(frame.result)
      }
    }

    return undefined
  }

  private async dispatchServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    this.pauseRpcTimeouts()
    try {
      if (!this.requestHandler) {
        await this.sendServerRequestResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        })
        return
      }
      const result = await this.requestHandler(method, params)
      await this.sendServerRequestResponse({
        jsonrpc: '2.0',
        id,
        result: result ?? {},
      })
    } catch (err) {
      const payload = err instanceof MCPJsonRpcError
        ? {
            jsonrpc: '2.0',
            id,
            error: {
              code: err.code,
              message: err.message,
              ...(err.data !== undefined ? { data: err.data } : {}),
            },
          }
        : {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          }
      await this.sendServerRequestResponse(payload)
    } finally {
      this.resumeRpcTimeouts()
    }
  }

  private async sendServerRequestResponse(payload: Record<string, unknown>): Promise<void> {
    const body = JSON.stringify(payload)
    try {
      if (this.config.transportType === 'stdio') {
        if (this.process && !this.process.killed && this.process.stdin.writable) {
          this.process.stdin.write(`${body}\n`)
        }
        return
      }
      if (this.config.transportType === 'sse') {
        const endpoint = this.legacySse?.endpoint
        if (!endpoint || this.legacySse?.closed) return
        const res = await guardedHttp(endpoint, this.securityContext, 'mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...this.config.headers,
          },
          body,
          signal: this.requestSignal(10_000),
          ...this.httpTimeoutOptions(),
        })
        await res.body?.cancel().catch(() => undefined)
        return
      }
      const endpoint = this.config.url
      if (!endpoint) return
      const res = await guardedHttp(endpoint, this.securityContext, 'mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
          ...this.config.headers,
        },
        body,
        signal: this.requestSignal(10_000),
        ...this.httpTimeoutOptions(),
      })
      await res.body?.cancel().catch(() => undefined)
    } catch {
      // Best-effort response write; transport may have closed concurrently.
    }
  }

  // ── JSON-RPC 2.0 请求 ─────────────────────────────────────────────────────
  private async rpc<T>(
    method: string,
    params: unknown = {},
    signal?: AbortSignal,
    ctx = this.securityContext,
    operationTimeoutMs?: number,
  ): Promise<T> {
    throwIfAborted(signal)
    const id = _rpcId++
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })

    if (this.config.transportType === 'stdio') {
      return this.stdioRpc<T>(id, body, signal, operationTimeoutMs)
    }
    if (this.config.transportType === 'sse') return this.legacySseRpc<T>(id, body, signal, ctx, operationTimeoutMs)
    const endpoint = this.config.url
    if (!endpoint) throw new Error('MCP server URL is not configured')

    const effectiveTimeoutMs = operationTimeoutMs ?? this.config.timeoutMs ?? 15_000
    const overridePolicy = operationTimeoutMs !== undefined || this.config.timeoutMs !== undefined
    const deadlineController = new AbortController()
    const deadline = effectiveTimeoutMs > 0
      ? this.createDeadline(effectiveTimeoutMs, () => deadlineController.abort(new Error('MCP HTTP request timed out')))
      : undefined
    const combinedSignal = signal
      ? AbortSignal.any([signal, deadlineController.signal])
      : deadlineController.signal

    try {
      const res = await guardedHttp(endpoint, ctx, 'mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
          ...this.config.headers,
        },
        body,
        stream: true,
        signal: combinedSignal,
        // Let our PausableDeadline govern timeouts when overriding policy timeout
        // so server elicitation pauses do not prematurely abort in-flight calls.
        timeoutMs: overridePolicy ? 0 : effectiveTimeoutMs,
        overridePolicyTimeout: overridePolicy,
      })

      if (!res.ok) {
        throw new Error(`MCP JSON-RPC ${res.status}: ${await res.text()}`)
      }

      const contentType = res.headers.get('content-type') ?? ''
      const sessionHeader = res.headers.get('mcp-session-id')
      if (sessionHeader) this.sessionId = sessionHeader

      // Streamable HTTP may return an SSE stream carrying intermediate notifications,
      // server requests (e.g. elicitation/create), and finally the matching response.
      if (contentType.includes('text/event-stream')) {
        if (!res.body) throw new Error('MCP SSE: empty response stream')
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          for (;;) {
            const next = await reader.read()
            if (next.done) break
            buffer += decoder.decode(next.value, { stream: true })
            const events = buffer.split(/\r?\n\r?\n/)
            buffer = events.pop() ?? ''
            for (const event of events) {
              const parsed = parseSseEvent(event)
              if (!parsed.data || parsed.data === '[DONE]') continue
              let json: unknown
              try { json = JSON.parse(parsed.data) } catch { continue }
              const outcome = this.handleInboundPayload(json, undefined, id)
              if (outcome?.matched) {
                if (outcome.error) throw outcome.error
                return outcome.result as T
              }
            }
          }
          if (buffer.trim()) {
            const parsed = parseSseEvent(buffer)
            if (parsed.data && parsed.data !== '[DONE]') {
              try {
                const outcome = this.handleInboundPayload(JSON.parse(parsed.data), undefined, id)
                if (outcome?.matched) {
                  if (outcome.error) throw outcome.error
                  return outcome.result as T
                }
              } catch { /* ignore trailing non-JSON */ }
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined)
        }
        throw new Error('MCP SSE: matching response not received')
      }

      // 普通 JSON
      const json = (await res.json()) as JsonRpcFrame
      if (json.error) throw new Error(`MCP error: ${json.error.message}`)
      return json.result as T
    } catch (error) {
      throwIfAborted(signal)
      if (deadlineController.signal.aborted && deadlineController.signal.reason instanceof Error) {
        throw deadlineController.signal.reason
      }
      throw error
    } finally {
      this.disposeDeadline(deadline)
    }
  }

  private async stdioRpc<T>(id: number, body: string, signal?: AbortSignal, operationTimeoutMs?: number): Promise<T> {
    if (!this.process) throw new Error('MCP stdio process is not running')
    let deadline: PausableDeadline | undefined
    let abortHandler: (() => void) | undefined
    const promise = new Promise<T>((resolve, reject) => {
      this.stdioPending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      const timeoutMs = operationTimeoutMs ?? this.config.timeoutMs ?? 15_000
      deadline = this.createDeadline(timeoutMs, () => {
        const pending = this.stdioPending.get(id)
        if (pending) {
          this.stdioPending.delete(id)
          pending.reject(new Error('MCP stdio request timed out'))
        }
      })
    })
    this.process.stdin.write(`${body}\n`)
    if (signal) {
      const abort = () => {
        const pending = this.stdioPending.get(id)
        if (pending) {
          this.stdioPending.delete(id)
          pending.reject(signal.reason ?? new DOMException('Operation cancelled', 'AbortError'))
        }
      }
      abortHandler = abort
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    return promise.finally(() => {
      this.stdioPending.delete(id)
      this.disposeDeadline(deadline)
      if (signal && abortHandler) signal.removeEventListener('abort', abortHandler)
    })
  }

  private acceptStdioData(chunk: Buffer | string): void {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.stdioBuffer = Buffer.concat([this.stdioBuffer, incoming])
    // Accept both newline-delimited JSON and Content-Length framed JSON.
    for (;;) {
      let payload: string | undefined
      const marker = this.stdioBuffer.indexOf(Buffer.from('\r\n\r\n'))
      if (marker >= 0 && /^Content-Length:\s*\d+/i.test(this.stdioBuffer.subarray(0, marker).toString('ascii'))) {
        const header = this.stdioBuffer.subarray(0, marker).toString('ascii')
        const length = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1])
        const start = marker + 4
        if (this.stdioBuffer.length - start < length) return
        payload = this.stdioBuffer.subarray(start, start + length).toString('utf8')
        this.stdioBuffer = this.stdioBuffer.slice(start + length)
      } else {
        const newline = this.stdioBuffer.indexOf(0x0a)
        if (newline < 0) return
        payload = this.stdioBuffer.subarray(0, newline).toString('utf8').trim()
        this.stdioBuffer = this.stdioBuffer.slice(newline + 1)
      }
      if (!payload) continue
      try {
        const message = JSON.parse(payload) as unknown
        this.handleInboundPayload(message, this.stdioPending)
      } catch {
        // Server logs on stdout are ignored; only valid JSON-RPC frames are dispatched.
      }
    }
  }

  private async initialize(protocolVersion = '2025-06-18', signal?: AbortSignal): Promise<void> {
    const clientCapabilities: Record<string, unknown> = this.options.supportsElicitation
      ? { elicitation: {} }
      : {}
    const result = await this.rpc<{
      protocolVersion?: string
      capabilities?: MCPServerCapabilities
    }>('initialize', {
      protocolVersion,
      capabilities: clientCapabilities,
      clientInfo: { name: 'aether-code', version: '2.0.0' },
    }, signal)
    if (!result) throw new Error('MCP initialize returned no result')
    this.serverCapabilities = isRecord(result.capabilities) ? result.capabilities : {}
    if (this.config.transportType !== 'stdio' && this.config.url) {
      // Notification is best-effort: it must not hold the connection open waiting
      // for a response (notifications intentionally have no JSON-RPC id).
      await this.notifyHttp('notifications/initialized', {}, signal).catch(() => { throwIfAborted(signal) })
    } else if (this.process) {
      this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
    }
  }

  private shouldOpenStreamableSse(): boolean {
    if (this.config.transportType === 'stdio' || this.config.transportType === 'sse') return false
    if (!this.sessionId || !this.config.url) return false
    const caps = this.serverCapabilities
    return Boolean(
      caps.tools?.listChanged
      || caps.resources?.listChanged
      || caps.resources?.subscribe
      || caps.prompts?.listChanged
      || caps.logging !== undefined,
    )
  }

  private closeStreamableSse(): void {
    const session = this.streamableSse
    if (!session || session.closed) return
    session.closed = true
    this.streamableSse = undefined
    session.controller.abort()
    void session.reader?.cancel().catch(() => undefined)
  }

  private async startStreamableSse(signal?: AbortSignal): Promise<void> {
    if (!this.shouldOpenStreamableSse() || !this.config.url || !this.sessionId) return
    this.closeStreamableSse()
    const session: StreamableSseSession = {
      controller: new AbortController(),
      closed: false,
    }
    this.streamableSse = session
    const abortDuringSetup = () => {
      session.controller.abort(signal?.reason)
    }
    if (signal) signal.addEventListener('abort', abortDuringSetup, { once: true })
    try {
      const response = await guardedHttp(this.config.url, this.securityContext, 'mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Mcp-Session-Id': this.sessionId,
          ...this.config.headers,
        },
        stream: true,
        signal: session.controller.signal,
        timeoutMs: 0,
        overridePolicyTimeout: true,
      })
      if (response.status === 405 || !response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel().catch(() => undefined)
        if (this.streamableSse === session) {
          session.closed = true
          this.streamableSse = undefined
        }
        return
      }
      const reader = response.body.getReader()
      session.reader = reader
      void this.readStreamableSse(session, reader)
    } catch {
      if (this.streamableSse === session) {
        session.closed = true
        this.streamableSse = undefined
      }
    } finally {
      if (signal) signal.removeEventListener('abort', abortDuringSetup)
    }
  }

  private async readStreamableSse(
    session: StreamableSseSession,
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (!session.closed) {
        const next = await reader.read()
        if (next.done) break
        buffer += decoder.decode(next.value, { stream: true })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ''
        if (buffer.length > 1024 * 1024 || frames.some(frame => frame.length > 1024 * 1024)) {
          throw new Error('MCP SSE event exceeds 1 MiB')
        }
        for (const frame of frames) {
          const parsed = parseSseEvent(frame)
          if (!parsed.data || parsed.data === '[DONE]') continue
          if (parsed.event !== 'message') continue
          try {
            this.handleInboundPayload(JSON.parse(parsed.data))
          } catch {
            // Ignore malformed SSE JSON data frames.
          }
        }
      }
    } catch {
      // Background GET SSE stream closed or errored; degrade silently.
    } finally {
      session.closed = true
      if (this.streamableSse === session) this.streamableSse = undefined
      reader.releaseLock()
    }
  }

  private async notifyHttp(method: string, params: unknown, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    const endpoint = this.legacySse?.endpoint ?? this.config.url
    if (!endpoint) return
    const response = await guardedHttp(endpoint, this.securityContext, 'mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        ...this.config.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
      signal: this.requestSignal(5_000, signal),
      ...this.httpTimeoutOptions(),
    })
    if (!response.ok) throw new Error(`MCP notification ${response.status}`)
  }

  private async legacySseRpc<T>(
    id: number,
    body: string,
    signal?: AbortSignal,
    ctx = this.securityContext,
    operationTimeoutMs?: number,
  ): Promise<T> {
    const session = this.legacySse
    if (!session?.endpoint || session.closed) throw new Error('MCP SSE session is not connected')
    throwIfAborted(signal)
    const deadlineController = new AbortController()
    const timeoutMs = operationTimeoutMs ?? this.config.timeoutMs ?? 15_000
    const deadline = this.createDeadline(timeoutMs, () => {
      deadlineController.abort(new Error('MCP SSE request timed out'))
    })
    const requestSignal = AbortSignal.any([session.controller.signal, deadlineController.signal, ...(signal ? [signal] : [])])
    const pending = new Promise<T>((resolve, reject) => {
      session.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    })
    const abortHandler = () => {
      const item = session.pending.get(id)
      session.pending.delete(id)
      item?.reject(requestSignal.reason)
    }
    requestSignal.addEventListener('abort', abortHandler, { once: true })
    if (requestSignal.aborted) abortHandler()
    try {
      const acknowledgement = guardedHttp(session.endpoint, ctx, 'mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...this.config.headers },
        body,
        signal: requestSignal,
        stream: true,
        timeoutMs: 0,
        overridePolicyTimeout: operationTimeoutMs !== undefined || this.config.timeoutMs !== undefined,
      }).then(async response => {
        try {
          if (!response.ok) throw new Error(`MCP SSE POST ${response.status}`)
          // Legacy responses arrive on GET; some bridges also return JSON on POST.
          if ((response.headers.get('content-type') ?? '').includes('application/json') && response.status !== 202) {
            const json = (await response.json()) as unknown
            this.handleInboundPayload(json, session.pending)
          }
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
      })
      // Attach handlers to both immediately: the GET result may precede POST's
      // acknowledgement, including errors and cancellation.
      const [result] = await Promise.all([pending, acknowledgement])
      return result
    } catch (error) {
      deadlineController.abort(error)
      throwIfAborted(signal)
      throw error
    } finally {
      this.disposeDeadline(deadline)
      requestSignal.removeEventListener('abort', abortHandler)
      session.pending.delete(id)
    }
  }

  private closeLegacySse(session: LegacySseSession, error: unknown): void {
    if (session.closed) return
    session.closed = true
    if (this.legacySse === session) {
      this.legacySse = undefined
      this.connected = false
      this.cachedTools = []
    }
    session.rejectEndpoint(error)
    for (const pending of session.pending.values()) pending.reject(error)
    session.pending.clear()
    session.controller.abort(error)
    void session.reader?.cancel().catch(() => undefined)
  }

  private async readLegacySse(session: LegacySseSession, reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (!session.closed) {
        const next = await reader.read()
        if (next.done) break
        buffer += decoder.decode(next.value, { stream: true })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ''
        if (buffer.length > 1024 * 1024 || frames.some(frame => frame.length > 1024 * 1024)) throw new Error('MCP SSE event exceeds 1 MiB')
        for (const frame of frames) {
          const parsed = parseSseEvent(frame)
          if (!parsed.data) continue
          if (parsed.event === 'endpoint') {
            const endpoint = new URL(parsed.data, this.config.url)
            const origin = new URL(this.config.url!)
            if (endpoint.origin !== origin.origin || endpoint.username || endpoint.password) throw new Error('MCP SSE endpoint must have the same origin as the stream')
            if (session.endpoint && session.endpoint !== endpoint.href) throw new Error('MCP SSE endpoint changed during the session')
            session.endpoint = endpoint.href
            session.resolveEndpoint()
            continue
          }
          if (parsed.event === 'end') {
            throw new Error('MCP SSE stream ended')
          }
          if (parsed.event !== 'message') continue
          let message: unknown
          try { message = JSON.parse(parsed.data) } catch { continue }
          this.handleInboundPayload(message, session.pending)
        }
      }
      if (!session.closed) throw new Error('MCP SSE stream closed')
    } catch (error) {
      this.closeLegacySse(session, error)
    } finally {
      reader.releaseLock()
    }
  }

  /** Legacy MCP SSE handshake: keep GET open while POSTs return 202. */
  private async connectLegacySse(signal?: AbortSignal): Promise<void> {
    if (!this.config.url) throw new Error('MCP SSE URL is not configured')
    throwIfAborted(signal)
    let resolveEndpoint!: () => void
    let rejectEndpoint!: (error: unknown) => void
    const endpointPromise = new Promise<void>((resolve, reject) => { resolveEndpoint = resolve; rejectEndpoint = reject })
    // Observe early cancellation while headers have not arrived yet.
    void endpointPromise.catch(() => undefined)
    const session: LegacySseSession = { controller: new AbortController(), closed: false, pending: new Map(), resolveEndpoint, rejectEndpoint }
    this.legacySse = session
    const abortHandler = () => this.closeLegacySse(session, signal?.reason ?? new DOMException('Operation cancelled', 'AbortError'))
    if (signal) signal.addEventListener('abort', abortHandler, { once: true })
    if (signal?.aborted) abortHandler()
    const timeoutMs = this.config.timeoutMs ?? 15_000
    const endpointTimer = timeoutMs > 0 ? setTimeout(() => this.closeLegacySse(session, new Error('MCP SSE endpoint timed out')), timeoutMs) : undefined
    try {
      const response = await guardedHttp(this.config.url, this.securityContext, 'mcp-discovery', {
        headers: { Accept: 'text/event-stream', ...this.config.headers },
        stream: true,
        signal: session.controller.signal,
        timeoutMs: 0,
        overridePolicyTimeout: true,
      })
      if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel()
        throw new Error(`MCP SSE ${response.status}: expected an event stream`)
      }
      const reader = response.body.getReader()
      session.reader = reader
      void this.readLegacySse(session, reader)
      await endpointPromise
      throwIfAborted(signal)
    } catch (error) {
      this.closeLegacySse(session, error)
      throwIfAborted(signal)
      throw error
    } finally {
      clearTimeout(endpointTimer)
      if (signal) signal.removeEventListener('abort', abortHandler)
    }
  }

  // ── REST 降级：GET /tools ─────────────────────────────────────────────────
  private async restListTools(signal?: AbortSignal): Promise<MCPToolDefinition[]> {
    const res = await guardedHttp(`${this.config.url}/tools`, this.securityContext, 'mcp-discovery', {
      headers: this.config.headers,
      signal: this.requestSignal(10_000, signal),
      ...this.httpTimeoutOptions(),
    })
    if (!res.ok) throw new Error(`REST /tools ${res.status}`)
    const data = (await res.json()) as { tools: MCPToolDefinition[] }
    return data.tools ?? []
  }

  // ── REST 降级：POST /tools/:name ─────────────────────────────────────────
  private async restCallTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, ctx = this.securityContext): Promise<string> {
    const res = await guardedHttp(`${this.config.url}/tools/${encodeURIComponent(name)}`, ctx, 'mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.config.headers },
      body: JSON.stringify(args),
      signal: this.requestSignal(this.config.timeoutMs ?? 0, signal),
      ...this.httpTimeoutOptions(this.config.timeoutMs ?? 0),
    })
    if (!res.ok) throw new Error(`REST /tools/${name} ${res.status}`)
    return renderMcpResult(await res.json())
  }

  // ── 公开接口 ──────────────────────────────────────────────────────────────

  async connect(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    if (this.config.transportType === 'stdio') {
      if (!this.config.command) throw new Error('MCP stdio command is not configured')
      this.processStartedAt = Date.now()
      const launch = stdioCommand(this.config.command, this.config.args ?? [], this.config.env)
      const securityMode = getSecurityMode(this.securityContext.tenantId, this.securityContext.sessionId)
      const sandboxConfig = this.config.sandbox
      const wantsOsSandbox = securityMode === 'safe' || Boolean(sandboxConfig && sandboxConfig.fsMode !== 'none')
      const { ensureDefaultSandboxPolicyProxy, shouldAutoEnableSandboxProxy } = await import('../../core/sandbox/policy-proxy.js')
      const autoProxyEnabled = wantsOsSandbox && !sandboxConfig?.networkMode && securityMode === 'safe'
        ? await shouldAutoEnableSandboxProxy()
        : false
      const effectiveSandboxConfig = autoProxyEnabled
        ? { ...(sandboxConfig ?? {}), networkMode: 'proxy-only' as const }
        : sandboxConfig
      const proxyLease = wantsOsSandbox && effectiveSandboxConfig?.networkMode === 'proxy-only'
        ? await ensureDefaultSandboxPolicyProxy()
        : undefined
      const networkDecision = resolveExtensionNetworkPolicy({
        kind: 'mcp',
        securityMode,
        config: effectiveSandboxConfig,
        proxyEndpoint: proxyLease?.endpoint,
      })
      if (wantsOsSandbox && !networkDecision.allowed) {
        throw new Error(`MCP server "${this.config.name}" blocked by network policy: ${networkDecision.reason}`)
      }

      const cwd = this.config.workspaceRoot ?? process.cwd()
      const fsMode = resolveExtensionFsMode('mcp', securityMode, sandboxConfig)
      const cacheLayout = (wantsOsSandbox && sandboxConfig?.reuseWorkspaceCache !== false)
        ? resolveWorkspaceSandboxCache({
            kind: 'mcp',
            workspaceRoot: this.config.workspaceRoot,
            readOnly: fsMode === 'read-only',
          })
        : undefined

      let childEnv: NodeJS.ProcessEnv
      if (securityMode === 'safe' || sandboxConfig) {
        childEnv = buildSandboxedExtensionEnv({
          kind: 'mcp',
          mode: securityMode,
          scratchDir: cacheLayout?.tmpDir,
          cacheLayout,
          envAllowlist: sandboxConfig?.envAllowlist,
          envOverrides: {
            ...(this.config.env ?? {}),
            ...(sandboxConfig?.envOverrides ?? {}),
            ...(networkDecision.effectiveNetworkMode === 'proxy-only' && proxyLease ? proxyLease.env : {}),
          },
        }).env
      } else {
        // Standard / full-access: strip internal engine tokens while preserving user-declared config.env.
        const explicitConfigKeys = new Set(Object.keys(this.config.env ?? {}).map(k => k.toUpperCase()))
        childEnv = {}
        for (const [key, value] of Object.entries(launch.env)) {
          if (value === undefined) continue
          if (isForbiddenSandboxEnvKey(key) && !explicitConfigKeys.has(key.toUpperCase())) continue
          childEnv[key] = value
        }
      }

      let child: ChildProcessWithoutNullStreams
      if (wantsOsSandbox) {
        const resolved = await resolveActiveSandboxAdapter()
        if (!resolved.adapter) {
          throw new Error(`MCP server "${this.config.name}" requires OS sandbox in ${securityMode} mode, but no sandbox adapter is available on ${process.platform}`)
        }
        const handle = await resolved.adapter.spawn({
          command: launch.command,
          args: launch.args,
          cwd,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          interactive: true,
          spec: {
            fsMode,
            networkMode: networkDecision.effectiveNetworkMode,
            writableRoots: fsMode === 'workspace-write' && this.config.workspaceRoot ? [this.config.workspaceRoot] : [],
            readableRoots: [cwd, ...(this.config.workspaceRoot ? [this.config.workspaceRoot] : [])],
            denyReadPaths: defaultSensitiveDenyReadPaths(),
            cacheDir: cacheLayout?.rootDir,
            scratchDir: cacheLayout?.tmpDir,
            proxyEndpoint: networkDecision.proxyEndpoint,
            allowFallback: false,
          },
        })
        this.sandboxHandle = handle
        child = handle.child as ChildProcessWithoutNullStreams
      } else {
        child = spawn(launch.command, launch.args, {
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      }
      this.process = child
      child.stdout.on('data', chunk => { if (this.process === child) this.acceptStdioData(chunk) })
      // Drain diagnostics so a chatty MCP server cannot block on a full stderr pipe.
      child.stderr.on('data', () => undefined)
      const failure = (error: Error) => {
        if (this.process === child) {
          this.connected = false
        }
        for (const pending of this.stdioPending.values()) pending.reject(error)
        this.stdioPending.clear()
      }
      child.once('error', error => { if (this.process === child) failure(error) })
      child.once('exit', code => { if (this.process === child && code !== 0) failure(new Error(`MCP stdio exited with code ${code ?? 'unknown'}`)) })
      try {
        try { await this.initialize('2025-06-18', signal) } catch (error) {
          // Older servers commonly advertise 2024-11-05 only.
          if (!(error instanceof Error) || !/protocol|version|initialize/i.test(error.message)) throw error
          await this.initialize('2024-11-05', signal)
        }
        const result = await this.rpc<{ tools: MCPToolDefinition[] }>('tools/list', {}, signal)
        this.cachedTools = result.tools ?? []
        this.mode = 'jsonrpc'
        this.connected = true
        return
      } catch (error) {
        await this.disconnect()
        throw error
      }
    }
    if (this.config.transportType === 'sse') {
      await this.connectLegacySse(signal)
      try {
        try { await this.initialize('2025-06-18', signal) } catch (error) {
          if (!(error instanceof Error) || !/protocol|version|initialize/i.test(error.message)) throw error
          await this.initialize('2024-11-05', signal)
        }
        const result = await this.rpc<{ tools: MCPToolDefinition[] }>('tools/list', {}, signal)
        this.cachedTools = result.tools ?? []
        this.mode = 'jsonrpc'
        this.connected = true
        return
      } catch (error) {
        await this.disconnect()
        throw error
      }
    }
    // 先尝试 JSON-RPC（MCP 标准）
    try {
      try { await this.initialize('2025-06-18', signal) } catch (error) {
        if (!(error instanceof Error) || !/protocol|version|initialize/i.test(error.message)) throw error
        await this.initialize('2024-11-05', signal)
      }
      const result = await this.rpc<{ tools: MCPToolDefinition[] }>('tools/list', {}, signal)
      this.cachedTools = result.tools ?? []
      this.mode = 'jsonrpc'
      this.connected = true
      await this.startStreamableSse(signal)
      return
    } catch (_jsonrpcErr) {
      throwIfAborted(signal)
      // A few older JSON-RPC MCP bridges omit initialize. Keep compatibility
      // by trying direct discovery before falling back to REST.
      try {
        const result = await this.rpc<{ tools: MCPToolDefinition[] }>('tools/list', {}, signal)
        this.cachedTools = result.tools ?? []
        this.mode = 'jsonrpc'
        this.connected = true
        return
      } catch {
        throwIfAborted(signal)
        // JSON-RPC failed, continue with REST discovery.
      }
      // JSON-RPC 失败，降级尝试 REST
    }

    try {
      this.cachedTools = await this.restListTools(signal)
      this.mode = 'rest'
      this.connected = true
    } catch (restErr) {
      // Lazy discovery is part of callTool(), so cancellation must preserve
      // the caller's AbortError instead of being wrapped as a connection
      // failure after the JSON-RPC/REST fallbacks all observe the abort.
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('MCP request aborted')
      throw new Error(
        `Failed to connect to MCP server "${this.config.name}": ${restErr instanceof Error ? restErr.message : restErr}`,
      )
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false
    this.cachedTools = []
    this.serverCapabilities = {}
    for (const deadline of this.activeDeadlines) deadline.dispose()
    this.activeDeadlines.clear()
    this.pauseDepth = 0
    for (const pending of this.stdioPending.values()) pending.reject(new Error('MCP client disconnected'))
    this.stdioPending.clear()
    const child = this.process
    this.process = undefined
    const sandboxHandle = this.sandboxHandle
    this.sandboxHandle = undefined
    this.stdioBuffer = Buffer.alloc(0)
    this.sessionId = undefined
    this.closeStreamableSse()
    const sse = this.legacySse
    if (sse) {
      this.closeLegacySse(sse, new Error('MCP client disconnected'))
      await sse.reader?.cancel().catch(() => undefined)
    }
    if (sandboxHandle) {
      await sandboxHandle.terminate()
      sandboxHandle.dispose()
    } else if (child) {
      await stopCommandProcessTree(child, this.processStartedAt)
    }
  }

  async listTools(signal?: AbortSignal, options?: { forceRefresh?: boolean }): Promise<MCPToolDefinition[]> {
    throwIfAborted(signal)
    if (!this.connected) {
      await this.connect(signal)
      return this.cachedTools
    }
    if (options?.forceRefresh) {
      if (this.mode === 'jsonrpc') {
        const result = await this.rpc<{ tools: MCPToolDefinition[] }>('tools/list', {}, signal)
        this.cachedTools = result.tools ?? []
      } else {
        this.cachedTools = await this.restListTools(signal)
      }
    }
    return this.cachedTools
  }

  private async ensureJsonRpc(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    if (!this.connected) await this.connect(signal)
    if (this.mode !== 'jsonrpc') {
      throw new Error(`MCP server "${this.config.name}" does not support JSON-RPC protocol capabilities`)
    }
  }

  async listResources(cursor?: string, signal?: AbortSignal): Promise<MCPResourceListResult> {
    await this.ensureJsonRpc(signal)
    const result = await this.rpc<MCPResourceListResult>('resources/list', cursor ? { cursor } : {}, signal)
    return {
      resources: Array.isArray(result?.resources) ? result.resources : [],
      ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}),
    }
  }

  async listResourceTemplates(cursor?: string, signal?: AbortSignal): Promise<MCPResourceTemplateListResult> {
    await this.ensureJsonRpc(signal)
    const result = await this.rpc<MCPResourceTemplateListResult>('resources/templates/list', cursor ? { cursor } : {}, signal)
    return {
      resourceTemplates: Array.isArray(result?.resourceTemplates) ? result.resourceTemplates : [],
      ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}),
    }
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<MCPResourceReadResult> {
    await this.ensureJsonRpc(signal)
    const result = await this.rpc<MCPResourceReadResult>('resources/read', { uri }, signal)
    return {
      contents: Array.isArray(result?.contents) ? result.contents : [],
    }
  }

  async subscribeResource(uri: string, signal?: AbortSignal): Promise<void> {
    await this.ensureJsonRpc(signal)
    await this.rpc('resources/subscribe', { uri }, signal)
  }

  async unsubscribeResource(uri: string, signal?: AbortSignal): Promise<void> {
    await this.ensureJsonRpc(signal)
    await this.rpc('resources/unsubscribe', { uri }, signal)
  }

  async listPrompts(cursor?: string, signal?: AbortSignal): Promise<MCPPromptListResult> {
    await this.ensureJsonRpc(signal)
    const result = await this.rpc<MCPPromptListResult>('prompts/list', cursor ? { cursor } : {}, signal)
    return {
      prompts: Array.isArray(result?.prompts) ? result.prompts : [],
      ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}),
    }
  }

  async getPrompt(name: string, args?: Record<string, string>, signal?: AbortSignal): Promise<MCPPromptGetResult> {
    await this.ensureJsonRpc(signal)
    const result = await this.rpc<MCPPromptGetResult>(
      'prompts/get',
      args && Object.keys(args).length > 0 ? { name, arguments: args } : { name },
      signal,
    )
    return {
      ...(result?.description ? { description: result.description } : {}),
      messages: Array.isArray(result?.messages) ? result.messages : [],
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    ctx = this.securityContext,
    options?: MCPCallToolOptions,
  ): Promise<string> {
    throwIfAborted(signal)
    const denied = extensionPolicy(ctx)
    if (denied) throw new Error(denied.output)
    if (!this.connected) await this.connect(signal)
    if (this.mode === 'jsonrpc') {
      const params: Record<string, unknown> = {
        name,
        arguments: args,
        ...(options?.progressToken !== undefined ? { _meta: { progressToken: options.progressToken } } : {}),
      }
      const result = await this.rpc<{
        content?: Array<{ type: string; text?: string }>
        result?: unknown
        isError?: boolean
        structuredContent?: unknown
      }>('tools/call', params, signal, ctx, this.config.timeoutMs ?? 0)
      return renderMcpResult(result)
    }
    return this.restCallTool(name, args, signal, ctx)
  }

  createToolAdapters(
    definitions: MCPToolDefinition[],
    executor?: (def: MCPToolDefinition, rawArgs: Record<string, unknown>, ctx: AgentContext) => Promise<ToolResult>,
  ): Array<Tool & { source: string }> {
    const client = this
    const serverId = this.config.id ?? this.config.name
    const serverKey = serverId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return definitions.map((def): Tool & { source: string } => ({
      name: `mcp_${serverKey}_${def.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      source: `mcp:${serverId}`,
      ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
      preflight: async (_args, ctx) => extensionPolicy(ctx),
      description: `[MCP:${this.config.name}] ${def.description}`,
      parameters: {
        type: 'object',
        ...(def.inputSchema ?? {}),
      },
      async execute(rawArgs: unknown, _ctx: AgentContext): Promise<ToolResult> {
        const args = isRecord(rawArgs) ? rawArgs : {}
        if (executor) {
          return executor(def, args, _ctx)
        }
        const shouldSpawnTransient = !client.options.keepAlive
          && (client.config.transportType === 'stdio' || client.config.transportType === 'sse')
        const invocationClient = shouldSpawnTransient
          ? new HTTPMCPClient(client.config, { tenantId: _ctx.tenantId, sessionId: _ctx.sessionId }, client.options)
          : client
        try {
          const output = await invocationClient.callTool(def.name, args, _ctx.signal, _ctx)
          return { success: true, output }
        } catch (err) {
          throwIfAborted(_ctx.signal)
          return {
            success: false,
            output: `MCP tool error: ${err instanceof Error ? err.message : 'unknown error'}`,
          }
        } finally {
          if (invocationClient !== client) await invocationClient.disconnect()
        }
      },
    }))
  }

  async toTools(signal?: AbortSignal): Promise<Tool[]> {
    const definitions = await this.listTools(signal)
    // Discovery must not leave one child process or long-lived SSE stream per
    // chat registry alive unless explicitly managed in keepAlive mode (session pool).
    if (!this.options.keepAlive && (this.config.transportType === 'stdio' || this.config.transportType === 'sse')) {
      await this.disconnect()
    }
    throwIfAborted(signal)
    return this.createToolAdapters(definitions)
  }
}
