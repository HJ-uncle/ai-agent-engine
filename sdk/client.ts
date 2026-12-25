/**
 * AI Agent Engine TypeScript / JavaScript SDK（历史路径薄转发入口）
 *
 * 正式包已统一收口至 `sdk-package`（`agent-engine-sdk` >= 0.2.0）：
 * - Node 18+（含 embedded/remote 生命周期）：`import { AgentEngineSdk, AgentClient } from 'agent-engine-sdk'`
 * - 浏览器 / Electron Renderer / 纯 Fetch：`import { AgentClient } from 'agent-engine-sdk/client'`
 *
 * 本文件保留为薄 re-export，避免仓库内既有脚本或文档引用断裂。
 */

export {
  AgentClient,
  agent,
  default,
  EngineTransport,
  EngineHttpError,
  EngineApiError,
  EngineHttpTimeoutError,
  EngineHttpAbortedError,
  SDK_CLIENT_VERSION,
} from '../sdk-package/src/client/index.js'

export type { HttpTransportConfig } from '../sdk-package/src/client/index.js'
export type * from '../sdk-package/src/client/types.js'
