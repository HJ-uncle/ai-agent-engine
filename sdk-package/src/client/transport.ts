/**
 * 统一 HTTP / SSE 传输层
 *
 * 合并原 sdk-package/src/client/httpClient.ts 与 sdk/client.ts 的 fetch/SSE 逻辑：
 * - 正确映射引擎鉴权头：apiKey → X-API-Key，bearerToken → Authorization: Bearer，instanceToken → X-Aether-Instance-Token
 * - 仅在存在非 FormData 请求体时设置 Content-Type: application/json（避免 Fastify v5 拒绝空 body 请求）
 * - 统一结构化错误：EngineHttpError / EngineApiError / EngineHttpTimeoutError / EngineHttpAbortedError
 * - SSE 流式读取支持外部 AbortSignal 与 \r\n 换行，不对读取阶段套固定 60s 超时
 *
 * 零 Node.js 内置模块依赖，可在浏览器、Electron Renderer、Edge 与 Node 18+ 共用。
 */

import type {
  AgentClientOptions,
  ChatStreamEvent,
  ChatStreamOptions,
  RequestOptions,
  StandardResponse,
} from './types.js'

export const SDK_CLIENT_VERSION = 'agent-engine-sdk/0.2.0'

// ═══════════════════════════════════════════════════════════════════════════════
// 结构化错误类
// ═══════════════════════════════════════════════════════════════════════════════

/** HTTP 非 2xx 响应错误 */
export class EngineHttpError extends Error {
  readonly status: number
  readonly statusText: string
  readonly body: unknown
  readonly url: string
  readonly requestId?: string

  constructor(
    status: number,
    statusText: string,
    body: unknown,
    url: string,
    requestId?: string,
  ) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body)
    super(`HTTP ${status} ${statusText} (${url}): ${detail}`)
    this.name = 'EngineHttpError'
    this.status = status
    this.statusText = statusText
    this.body = body
    this.url = url
    this.requestId = requestId
  }
}

/** 引擎标准响应体（{ code, message, data }）返回非 200 业务码错误 */
export class EngineApiError extends Error {
  readonly code: number
  readonly status: number
  readonly url: string
  readonly data?: unknown
  readonly requestId?: string

  constructor(
    code: number,
    message: string,
    status: number,
    url: string,
    data?: unknown,
    requestId?: string,
  ) {
    super(`API Error [${code}]: ${message}`)
    this.name = 'EngineApiError'
    this.code = code
    this.status = status
    this.url = url
    this.data = data
    this.requestId = requestId
  }
}

/** HTTP 请求超时错误 */
export class EngineHttpTimeoutError extends Error {
  readonly url: string
  readonly timeoutMs: number

  constructor(url: string, timeoutMs: number) {
    super(`Request timeout after ${timeoutMs}ms (${url})`)
    this.name = 'EngineHttpTimeoutError'
    this.url = url
    this.timeoutMs = timeoutMs
  }
}

/** HTTP 请求被调用方主动取消错误 */
export class EngineHttpAbortedError extends Error {
  readonly url: string

  constructor(url: string) {
    super(`Request aborted (${url})`)
    this.name = 'EngineHttpAbortedError'
    this.url = url
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 传输层实现
// ═══════════════════════════════════════════════════════════════════════════════

export interface HttpTransportConfig extends AgentClientOptions {
  /** 与 AgentEngineSdkConfig 保持兼容的超时别名 */
  timeoutMs?: number
}

export class EngineTransport {
  readonly baseUrl: string
  readonly timeoutMs: number
  private readonly baseHeaders: Record<string, string>
  private readonly fetchImpl: typeof globalThis.fetch
  private requestCounter = 0

  constructor(config: HttpTransportConfig = {}) {
    this.baseUrl = (config.baseUrl ?? 'http://127.0.0.1:12323').replace(/\/+$/, '')
    this.timeoutMs = config.timeoutMs ?? config.timeout ?? 60_000
    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis)

    const headers: Record<string, string> = {
      'X-Client-Version': SDK_CLIENT_VERSION,
    }
    if (config.apiKey) {
      headers['X-API-Key'] = config.apiKey
    }
    if (config.bearerToken) {
      headers['Authorization'] = `Bearer ${config.bearerToken}`
    }
    if (config.instanceToken) {
      headers['X-Aether-Instance-Token'] = config.instanceToken
    }
    if (config.headers) {
      Object.assign(headers, config.headers)
    }
    this.baseHeaders = headers
  }

  /**
   * 构造完整 URL。
   * - 绝对 URL（http:// 或 https://）原样保留
   * - 以 `/` 开头或已知根路由（health/metrics/meta/models/auth/accounts/api/v1）直接拼接到 baseUrl
   * - 其他不带 `/` 前缀的简写路径自动补 `/api/v1/`（兼容旧 httpClient 调用习惯）
   */
  buildUrl(
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
  ): string {
    let url: string
    if (/^https?:\/\//i.test(path)) {
      url = path
    } else if (path.startsWith('/')) {
      url = `${this.baseUrl}${path}`
    } else {
      const normalized = path.replace(/^\/+/, '')
      const isRootRoute =
        normalized === 'health' ||
        normalized === 'metrics' ||
        normalized === 'meta' ||
        normalized.startsWith('api/v1') ||
        normalized.startsWith('health/') ||
        normalized.startsWith('metrics/') ||
        normalized.startsWith('models') ||
        normalized.startsWith('auth/') ||
        normalized.startsWith('accounts')
      url = isRootRoute
        ? `${this.baseUrl}/${normalized}`
        : `${this.baseUrl}/api/v1/${normalized}`
    }

    if (query) {
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) {
          params.set(k, String(v))
        }
      }
      const qs = params.toString()
      if (qs) {
        url += (url.includes('?') ? '&' : '?') + qs
      }
    }
    return url
  }

  /** 生成轻量请求追踪 ID（无 Node crypto 依赖） */
  genRequestId(): string {
    this.requestCounter = (this.requestCounter + 1) % 1_000_000
    const rand = Math.random().toString(36).slice(2, 8)
    return `sdk_${Date.now().toString(36)}_${this.requestCounter.toString(36)}_${rand}`
  }

  /**
   * 发起普通 JSON / 文本 / FormData 请求，并自动解包引擎标准响应 `{ code, message, data }`。
   */
  async request<T = unknown>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    const url = this.buildUrl(path, options.query)
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const requestId = this.genRequestId()

    const { headers, serializedBody } = this.prepareRequest(
      options.body,
      options.headers,
      requestId,
    )

    const { signal, cleanup, wasTimedOut, wasExternalAbort } = this.composeSignal(
      timeoutMs,
      options.signal,
    )

    try {
      const resp = await this.fetchImpl(url, {
        method,
        headers,
        body: serializedBody,
        signal,
      })

      if (!resp.ok) {
        const errBody = await this.readErrorBody(resp)
        if (this.isStandardResponse(errBody) && errBody.code !== 200) {
          throw new EngineApiError(
            errBody.code,
            errBody.message || resp.statusText,
            resp.status,
            url,
            errBody.data,
            requestId,
          )
        }
        throw new EngineHttpError(resp.status, resp.statusText, errBody, url, requestId)
      }

      if (options.rawText) {
        return (await resp.text()) as unknown as T
      }

      const contentType = resp.headers.get('content-type') ?? ''
      if (resp.status === 204 || contentType.length === 0) {
        const text = await resp.text()
        if (!text) return undefined as unknown as T
        try {
          return this.unwrapStandardResponse<T>(JSON.parse(text), resp.status, url, requestId)
        } catch {
          return text as unknown as T
        }
      }

      if (contentType.includes('application/json')) {
        const json = await resp.json()
        return this.unwrapStandardResponse<T>(json, resp.status, url, requestId)
      }

      return (await resp.text()) as unknown as T
    } catch (err: unknown) {
      if (
        err instanceof EngineHttpError ||
        err instanceof EngineApiError ||
        err instanceof EngineHttpTimeoutError ||
        err instanceof EngineHttpAbortedError
      ) {
        throw err
      }
      if (wasExternalAbort()) {
        throw new EngineHttpAbortedError(url)
      }
      if (wasTimedOut()) {
        throw new EngineHttpTimeoutError(url, timeoutMs)
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new EngineHttpAbortedError(url)
      }
      throw err
    } finally {
      cleanup()
    }
  }

  /**
   * 发起 SSE 流式请求并逐帧产出解析后的 ChatStreamEvent。
   *
   * 注意：
   * - connectTimeoutMs 仅作用于等待响应头阶段，建连成功后自动清理，不会掐断长对话或耗时工具调用；
   * - 外部 signal 可在建连与流式读取的任意阶段立即中断请求。
   */
  async *streamSse(
    method: string,
    path: string,
    body?: unknown,
    options: ChatStreamOptions = {},
  ): AsyncIterable<ChatStreamEvent> {
    const url = this.buildUrl(path)
    const requestId = this.genRequestId()
    const { headers, serializedBody } = this.prepareRequest(
      body,
      { Accept: 'text/event-stream', ...(options.headers ?? {}) },
      requestId,
    )

    const {
      signal,
      clearTimeoutOnly,
      cleanup,
      wasTimedOut,
      wasExternalAbort,
    } = this.composeSignal(options.connectTimeoutMs, options.signal)

    let resp: Response
    try {
      resp = await this.fetchImpl(url, {
        method,
        headers,
        body: serializedBody,
        signal,
      })
      // 响应头已到达，移除建连超时，保留外部 signal 以便调用方随时取消
      clearTimeoutOnly()
    } catch (err: unknown) {
      cleanup()
      if (wasExternalAbort()) throw new EngineHttpAbortedError(url)
      if (wasTimedOut() && options.connectTimeoutMs) {
        throw new EngineHttpTimeoutError(url, options.connectTimeoutMs)
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new EngineHttpAbortedError(url)
      }
      throw err
    }

    if (!resp.ok || !resp.body) {
      cleanup()
      const errBody = await this.readErrorBody(resp)
      if (this.isStandardResponse(errBody) && errBody.code !== 200) {
        throw new EngineApiError(
          errBody.code,
          errBody.message || resp.statusText,
          resp.status,
          url,
          errBody.data,
          requestId,
        )
      }
      throw new EngineHttpError(resp.status, resp.statusText, errBody, url, requestId)
    }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''

    const parseLine = (rawLine: string): { done?: boolean; event?: ChatStreamEvent } => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (!line.startsWith('data:')) return {}
      const data = line.slice(5).trim()
      if (!data) return {}
      if (data === '[DONE]') return { done: true }
      try {
        const parsed = JSON.parse(data)
        if (parsed && typeof parsed === 'object') {
          return { event: parsed as ChatStreamEvent }
        }
      } catch {
        // 忽略非 JSON 心跳或注释行
      }
      return {}
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          const parsed = parseLine(line)
          if (parsed.done) return
          if (parsed.event) yield parsed.event
        }
      }

      // 冲刷解码器尾部与残留未以换行符结束的最后一帧
      buffer += decoder.decode()
      if (buffer.trim()) {
        for (const line of buffer.split('\n')) {
          const parsed = parseLine(line)
          if (parsed.done) return
          if (parsed.event) yield parsed.event
        }
      }
    } catch (err: unknown) {
      if (wasExternalAbort() || (err instanceof Error && err.name === 'AbortError')) {
        throw new EngineHttpAbortedError(url)
      }
      throw err
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
      cleanup()
    }
  }

  private prepareRequest(
    body: unknown,
    extraHeaders: Record<string, string> | undefined,
    requestId: string,
  ): { headers: Record<string, string>; serializedBody: string | FormData | undefined } {
    const headers: Record<string, string> = {
      ...this.baseHeaders,
      ...(extraHeaders ?? {}),
      'X-Request-ID': requestId,
    }

    if (body === undefined) {
      return { headers, serializedBody: undefined }
    }

    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      // 让 fetch 运行时自动填充含 boundary 的 multipart/form-data Content-Type
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-type') {
          delete headers[key]
        }
      }
      return { headers, serializedBody: body }
    }

    if (typeof body === 'string') {
      const hasContentType = Object.keys(headers).some(k => k.toLowerCase() === 'content-type')
      if (!hasContentType) {
        headers['Content-Type'] = 'text/plain; charset=utf-8'
      }
      return { headers, serializedBody: body }
    }

    const hasContentType = Object.keys(headers).some(k => k.toLowerCase() === 'content-type')
    if (!hasContentType) {
      headers['Content-Type'] = 'application/json'
    }
    return { headers, serializedBody: JSON.stringify(body) }
  }

  private composeSignal(
    timeoutMs: number | undefined,
    externalSignal: AbortSignal | undefined,
  ): {
    signal: AbortSignal | undefined
    clearTimeoutOnly: () => void
    cleanup: () => void
    wasTimedOut: () => boolean
    wasExternalAbort: () => boolean
  } {
    if (!timeoutMs && !externalSignal) {
      return {
        signal: undefined,
        clearTimeoutOnly: () => {},
        cleanup: () => {},
        wasTimedOut: () => false,
        wasExternalAbort: () => false,
      }
    }

    const controller = new AbortController()
    let timedOut = false
    let externalAborted = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const onExternalAbort = (): void => {
      externalAborted = true
      controller.abort()
    }

    if (externalSignal) {
      if (externalSignal.aborted) {
        externalAborted = true
        controller.abort()
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    if (timeoutMs && timeoutMs > 0 && !controller.signal.aborted) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    }

    const clearTimeoutOnly = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    const cleanup = (): void => {
      clearTimeoutOnly()
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }

    return {
      signal: controller.signal,
      clearTimeoutOnly,
      cleanup,
      wasTimedOut: () => timedOut,
      wasExternalAbort: () => externalAborted,
    }
  }

  private isStandardResponse(value: unknown): value is StandardResponse {
    return (
      typeof value === 'object' &&
      value !== null &&
      'code' in value &&
      typeof (value as Record<string, unknown>).code === 'number' &&
      'data' in value
    )
  }

  private unwrapStandardResponse<T>(
    json: unknown,
    status: number,
    url: string,
    requestId: string,
  ): T {
    if (this.isStandardResponse(json)) {
      if (json.code !== 200) {
        throw new EngineApiError(
          json.code,
          json.message || 'Unknown API error',
          status,
          url,
          json.data,
          requestId,
        )
      }
      return json.data as T
    }
    return json as T
  }

  private async readErrorBody(resp: Response): Promise<unknown> {
    const contentType = resp.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      try {
        return await resp.json()
      } catch {
        return resp.statusText
      }
    }
    try {
      return await resp.text()
    } catch {
      return resp.statusText
    }
  }
}
