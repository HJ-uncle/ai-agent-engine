/**
 * Agent Engine HTTP Client（兼容适配器）
 *
 * 0.2.0 起传输层统一收口至 ./transport.ts（EngineTransport）。
 * 保留本文件与 AgentEngineHttpClient 类以确保历史直接引用不中断。
 */

import {
  EngineTransport,
  EngineHttpError,
  EngineApiError,
  EngineHttpTimeoutError,
  EngineHttpAbortedError,
} from './transport.js'

export {
  EngineHttpError,
  EngineApiError,
  EngineHttpTimeoutError,
  EngineHttpAbortedError,
}

export interface AgentEngineHttpClientConfig {
  baseUrl: string
  /** API Key，通过 X-API-Key 发送 */
  apiKey?: string
  /** JWT 或账户会话 Token，通过 Authorization: Bearer 发送 */
  bearerToken?: string
  /** 实例级访问令牌，通过 X-Aether-Instance-Token 发送 */
  instanceToken?: string
  /** 附加自定义请求头 */
  headers?: Record<string, string>
  /** 请求级默认超时（ms） */
  timeoutMs?: number
}

export class AgentEngineHttpClient {
  private config: AgentEngineHttpClientConfig
  private transport: EngineTransport

  constructor(config: AgentEngineHttpClientConfig) {
    if (!config.baseUrl) throw new Error('AgentEngineHttpClient: baseUrl is required')
    this.config = { ...config }
    this.transport = new EngineTransport(this.config)
  }

  updateConfig(patch: Partial<AgentEngineHttpClientConfig>): void {
    this.config = { ...this.config, ...patch }
    this.transport = new EngineTransport(this.config)
  }

  getConfig(): Readonly<AgentEngineHttpClientConfig> {
    return this.config
  }

  async requestJson<TBody = unknown, TResp = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
    path: string,
    options?: {
      body?: TBody
      query?: Record<string, string | number | boolean | undefined>
      signal?: AbortSignal
      timeoutMs?: number
      extraHeaders?: Record<string, string>
    },
  ): Promise<TResp> {
    return this.transport.request<TResp>(method, path, {
      body: options?.body,
      query: options?.query,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
      headers: options?.extraHeaders,
    })
  }
}
