/**
 * agent-engine-sdk 主入口（Node 18+）
 *
 * 导出：
 * 1. AgentEngineSdk：双模式（embedded / remote）生命周期管理，并在 start() 后通过 sdk.client 暴露业务客户端；
 * 2. AgentClient 与全部业务类型/错误类（跨运行时纯 Fetch 入口见 `agent-engine-sdk/client`）。
 *
 * 用法示例：
 * ```ts
 * import { AgentEngineSdk } from 'agent-engine-sdk'
 *
 * const sdk = new AgentEngineSdk({
 *   mode: 'remote',
 *   remote: { baseUrl: 'http://127.0.0.1:12323' },
 *   apiKey: 'your-api-key',
 * })
 * await sdk.start()
 * const reply = await sdk.client.chatComplete({ sessionId: 'demo', message: '你好' })
 * await sdk.stop()
 * ```
 */
import * as path from 'path'
import * as fs from 'fs'
import type {
  AgentEngineSdkConfig,
  EngineHealthResult,
  SdkMode,
  SdkStartResult,
} from './types.js'
import { findAvailablePort } from './embedded/portFinder.js'
import { startProcess, type ProcessHandle } from './embedded/processManager.js'
import { waitUntilReady } from './embedded/readinessProbe.js'
import { getSdkPackageRoot } from './embedded/packageRoot.js'
import { AgentClient } from './client/agent-client.js'

export type {
  AgentEngineSdkConfig,
  EmbeddedOptions,
  EngineHealthResult,
  RemoteOptions,
  SdkMode,
  SdkStartResult,
} from './types.js'

export {
  AgentClient,
  agent,
  EngineTransport,
  EngineHttpError,
  EngineApiError,
  EngineHttpTimeoutError,
  EngineHttpAbortedError,
  SDK_CLIENT_VERSION,
} from './client/index.js'
export type { HttpTransportConfig } from './client/index.js'
export type * from './client/types.js'

// ==================== 默认值 ====================

const DEFAULT_PREFERRED_PORT = 12323
const DEFAULT_STARTUP_TIMEOUT_MS = 15000

// ==================== SDK 主类 ====================

export class AgentEngineSdk {
  private readonly config: AgentEngineSdkConfig
  private _baseUrl: string = ''
  private _started: boolean = false
  private processHandle: ProcessHandle | null = null
  private _client: AgentClient | null = null

  constructor(config: AgentEngineSdkConfig) {
    // 校验 remote 模式必须有 baseUrl
    if (config.mode === 'remote') {
      if (!config.remote?.baseUrl) {
        throw new Error(
          '[AgentEngineSdk] remote.baseUrl is required when mode is "remote"',
        )
      }
    }
    this.config = config
  }

  // ==================== 访问器 ====================

  /**
   * 当前连接的 baseUrl。
   * start() 成功后可用；未启动时返回空字符串。
   */
  get baseUrl(): string {
    return this._baseUrl
  }

  /** 当前运行模式 */
  get mode(): SdkMode {
    return this.config.mode
  }

  /** 是否已启动 */
  get started(): boolean {
    return this._started
  }

  /**
   * 已绑定当前 baseUrl 与鉴权配置的业务客户端（AgentClient）。
   * 需在 start() 成功后访问；若未启动则抛出明确错误。
   */
  get client(): AgentClient {
    if (!this._client) {
      throw new Error(
        '[AgentEngineSdk] SDK is not started. Call await sdk.start() before accessing sdk.client',
      )
    }
    return this._client
  }

  // ==================== 生命周期 ====================

  /**
   * 启动 SDK。
   *
   * - embedded 模式：端口探测 → 启动子进程 → 就绪探测，resolve 实际 baseUrl
   * - remote 模式：直接 resolve config.remote.baseUrl
   * - 幂等：已启动时直接返回当前 baseUrl
   */
  async start(): Promise<SdkStartResult> {
    if (this._started) {
      return { baseUrl: this._baseUrl }
    }

    if (this.config.mode === 'embedded') {
      await this._startEmbedded()
    } else {
      this._startRemote()
    }

    this._client = this._createClient(this._baseUrl)
    this._started = true
    return { baseUrl: this._baseUrl }
  }

  /**
   * 停止 SDK。
   *
   * - embedded 模式：终止子进程，清理状态
   * - remote 模式：清空本地状态，不停止远端服务
   * - 未启动时：no-op
   */
  async stop(): Promise<void> {
    if (!this._started && this.processHandle === null) {
      return
    }

    if (this.config.mode === 'embedded' && this.processHandle !== null) {
      try {
        await this.processHandle.stop()
      } catch (err) {
        console.warn('[AgentEngineSdk] stop: 子进程关闭异常:', err)
      }
      this.processHandle = null
    }

    this._baseUrl = ''
    this._started = false
    this._client = null
  }

  /**
   * 健康检查。
   *
   * 发送 GET /health，返回 EngineHealthResult。
   * 不 reject，失败时返回 ok=false + error 信息。
   */
  async healthCheck(): Promise<EngineHealthResult> {
    const baseUrl = this._baseUrl || this.config.remote?.baseUrl || ''
    if (!baseUrl) {
      return { ok: false, error: 'SDK not started. Call sdk.start() before healthCheck()' }
    }

    const client = this._client ?? this._createClient(baseUrl, 5000)

    const start = Date.now()
    try {
      const result = await client.health({ timeoutMs: 5000 })
      const latencyMs = Date.now() - start
      const ok = result?.status === 'ok' || Boolean(result)
      return {
        ok,
        latencyMs,
        version: result?.version,
        detail: result ? JSON.stringify(result) : undefined,
      }
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: error instanceof Error ? error.message : 'health check failed',
      }
    }
  }

  // ==================== 私有方法 ====================

  private _createClient(baseUrl: string, timeoutOverride?: number): AgentClient {
    const resolvedInstanceToken =
      this.config.instanceToken ??
      (this.config.mode === 'embedded'
        ? this.config.embedded?.env?.AETHER_INSTANCE_TOKEN
        : undefined)

    return new AgentClient({
      baseUrl,
      apiKey: this.config.apiKey,
      bearerToken: this.config.bearerToken,
      instanceToken: resolvedInstanceToken,
      headers: this.config.headers,
      timeout: timeoutOverride ?? this.config.timeoutMs ?? 60_000,
    })
  }

  private async _startEmbedded(): Promise<void> {
    const embeddedOpts = this.config.embedded ?? {}
    const preferredPort = embeddedOpts.preferredPort ?? DEFAULT_PREFERRED_PORT
    const startupTimeoutMs = embeddedOpts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    const packageRoot = getSdkPackageRoot()

    // 1. 端口探测
    const port = await findAvailablePort(preferredPort)

    // 2. 解析入口脚本
    const binPath = embeddedOpts.binaryPath ?? path.join(packageRoot, 'bin', 'dist', 'main.js')

    // 3. 解析 dataDir（兼容历史目录路径与明确 SQLite 文件路径）
    const configuredData = embeddedOpts.dataDir
    const dataDir = configuredData
      ? (fs.existsSync(configuredData) && fs.statSync(configuredData).isDirectory()) ||
        !path.extname(configuredData)
        ? path.join(configuredData, 'agent.db')
        : configuredData
      : path.join(packageRoot, 'data', 'agent.db')

    // 4. 启动子进程
    console.log(`[AgentEngineSdk] 启动内嵌 agent-engine，端口: ${port}，bin: ${binPath}`)

    this.processHandle = startProcess({
      binPath,
      port,
      dataDir,
      env: embeddedOpts.env,
      onExit: (code, signal) => {
        console.warn(`[AgentEngineSdk] agent-engine 子进程退出: code=${code}, signal=${signal}`)
        if (this._started) {
          this._started = false
          this._client = null
        }
      },
    })

    // 5. 就绪探测
    const baseUrl = `http://127.0.0.1:${port}`
    try {
      await waitUntilReady({ baseUrl, timeoutMs: startupTimeoutMs })
    } catch (err) {
      await this.processHandle.stop().catch(() => {})
      this.processHandle = null
      throw err
    }

    this._baseUrl = baseUrl
    console.log(`[AgentEngineSdk] agent-engine 已就绪: ${baseUrl}`)
  }

  private _startRemote(): void {
    this._baseUrl = this.config.remote!.baseUrl
    console.log(`[AgentEngineSdk] 使用远端 agent-engine: ${this._baseUrl}`)
  }
}
