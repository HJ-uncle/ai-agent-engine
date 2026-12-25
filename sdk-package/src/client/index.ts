/**
 * agent-engine-sdk/client — 跨运行时纯 Fetch 业务客户端入口
 *
 * 零 Node.js 内置模块依赖，适用于浏览器、Electron Renderer、Edge Runtime 与 Node 18+。
 */

export { AgentClient, agent, default } from './agent-client.js'
export {
  EngineTransport,
  EngineHttpError,
  EngineApiError,
  EngineHttpTimeoutError,
  EngineHttpAbortedError,
  SDK_CLIENT_VERSION,
} from './transport.js'
export type { HttpTransportConfig } from './transport.js'
export type * from './types.js'
