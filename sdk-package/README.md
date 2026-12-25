# agent-engine-sdk

`agent-engine-sdk`（`0.2.0`）提供两层零第三方依赖的官方入口，同时支持 **ESM** 与 **CommonJS**：

1. **`agent-engine-sdk`（Node 18+ 主入口）**：`AgentEngineSdk` 双模式生命周期管理（`embedded` / `remote`）+ `sdk.client` + 全部业务客户端与类型。
2. **`agent-engine-sdk/client`（跨运行时纯 Fetch 入口）**：**零 `node:*` 依赖**，仅导出 `AgentClient`、传输错误类与 TypeScript 类型，可直接用于浏览器、Electron Renderer、Edge 与 Node 18+。

> 插件扩展开发属于另一套接口体系，详见 `aether-code/docs/plugin-api/dist/index.html`。

---

## 快速开始

### 1. 远端连接（Node / 服务端，使用 `AgentEngineSdk`）

```ts
import { AgentEngineSdk } from 'agent-engine-sdk'

const sdk = new AgentEngineSdk({
  mode: 'remote',
  remote: { baseUrl: 'http://127.0.0.1:12323' },
  apiKey: process.env.AETHER_API_KEY,          // -> X-API-Key
  instanceToken: process.env.AETHER_INSTANCE_TOKEN, // -> X-Aether-Instance-Token
})

await sdk.start()
const health = await sdk.healthCheck()
if (!health.ok) throw new Error(health.error ?? 'Engine unavailable')

// 直接通过 sdk.client 发起流式对话或调用业务 API
for await (const chunk of sdk.client.chat({ sessionId: 'demo', message: '你好' })) {
  process.stdout.write(chunk)
}

await sdk.stop()
```

### 2. 纯 Fetch 客户端（浏览器 / Electron Renderer / 轻量 Node）

```ts
import { AgentClient, EngineApiError } from 'agent-engine-sdk/client'

const client = new AgentClient({
  baseUrl: 'http://127.0.0.1:12323',
  apiKey: 'your-api-key',         // 发送 X-API-Key
  bearerToken: undefined,         // 可选：发送 Authorization: Bearer <jwt|session>
  instanceToken: undefined,       // 可选：发送 X-Aether-Instance-Token
})

const controller = new AbortController()
for await (const event of client.chatEvents(
  { sessionId: 'demo', message: '分析当前项目结构' },
  { signal: controller.signal },
)) {
  if (event.thinking) console.debug('[thinking]', event.thinking)
  if (event.content) process.stdout.write(event.content)
}
```

### 3. 调用尚未封装的新路由（通用逃生舱）

```ts
const plugins = await client.request('GET', '/api/v1/plugins')
```

---

## 0.2.0 鉴权与传输层变更（从 0.1.x 升级必读）

- **修复 `apiKey` 请求头语义**：`0.1.x` 曾将 `config.apiKey` 作为 `Authorization: Bearer` 发送；`0.2.0` 起严格对齐引擎中间件（`src/auth/middleware.ts`）：
  - `apiKey` → `X-API-Key`
  - `bearerToken` → `Authorization: Bearer <token>`（用于 JWT / `aether_session_*`）
  - `instanceToken` → `X-Aether-Instance-Token`（`embedded` 模式未显式传时会自动读取 `embedded.env.AETHER_INSTANCE_TOKEN`）
- **条件 `Content-Type`**：仅当请求包含非 `FormData` 请求体时才发送 `Content-Type: application/json`，避免 Fastify 拒绝无请求体 `DELETE` / `GET`。
- **长对话 SSE 支持**：`chat` / `chatEvents` / `chatComplete` / `chatWithUsage` / `messages.edit` / `messages.regenerate` 支持传入 `{ signal, connectTimeoutMs }`，响应体读取阶段不再被 60 秒默认超时强行中断。
- **结构化错误**：统一导出 `EngineApiError`（业务 `{ code, message, data }` 非 200）、`EngineHttpError`（HTTP 非 2xx）、`EngineHttpTimeoutError`、`EngineHttpAbortedError`。

---

## 业务命名空间稳定性分层

`AgentClient` 完整保留既有业务命名空间并划分为两层：

| 分层 | 命名空间 / 方法 | 说明 |
| --- | --- | --- |
| **Core（核心稳定）** | `health()`、`request()`、`chat()`、`chatEvents()`、`chatComplete()`、`chatWithUsage()`、`agents`、`conversation`、`sessions`、`messages`、`tools`（含 `listToolkits`）、`models`、`settings`、`security`、`workspace`、`mcp`、`knowledge`（含 `bases`/`formats`/`uploadForm`） | 高频主力接口，遵循 SemVer 稳定承诺并纳入契约测试 |
| **Experimental（扩展/实验）** | `memory`、`tasks`、`todos`、`cron`、`lsp`、`performance`、`deepseek`、`terminal`、`getMetrics()` | 为兼容既有集成保留，随引擎演进可能调整字段或路径；新路由优先使用 `client.request()` |

---

## 内嵌运行（Embedded）

`embedded.binaryPath` 默认定位包根目录旁 `bin/dist/main.js`，`preferredPort` 默认 `12323`，`startupTimeoutMs` 默认 `15000`。`dataDir` 推荐传入明确的 SQLite 文件路径（历史目录形式会自动追加 `agent.db`）。

```ts
const sdk = new AgentEngineSdk({
  mode: 'embedded',
  embedded: {
    binaryPath: '/absolute/path/to/engine/dist/main.js',
    dataDir: '/absolute/path/to/app-data/agent.db',
    startupTimeoutMs: 60_000,
    env: { AETHER_INSTANCE_TOKEN: 'local-secret' },
  },
})
await sdk.start()
const tools = await sdk.client.tools.listToolkits()
await sdk.stop()
```

---

## 构建、测试与分发

```powershell
# 1. 类型检查 + 双格式构建（CJS dist/ + ESM dist/esm/ + .d.ts）
npm run typecheck
npm run build

# 2. 运行客户端双格式契约测试
npm run test:client

# 3. 检查纯 SDK npm 打包清单（不含 bin/ 二进制）
npm pack --dry-run

# 4. 复制内嵌引擎产物（在主仓库 build:bundle 后）
npm run build:full
```
