import { HTTPMCPClient } from './client.js'
import type { IToolRegistry, Tool } from '../../core/agent-context/index.js'
import { ToolRegistry } from '../../core/tool-registry/registry.js'
import { logger } from '../../observability/index.js'
import { listServers } from '../../storage/mcp/mcp-config.js'
import type { NetworkContext } from '../../security/guarded-http.js'
import { throwIfAborted } from '../../core/utils/abort.js'

// Keep small servers' schemas in the first model request.
const EAGER_MCP_TOOLS_PER_SERVER = 8

/**
 * 内联 MCP server 配置（来自客户端请求级透传，如 桌面客户端）
 * 仅作"运行时临时挂载"，不会写入 mcp.config.json。
 */
interface InlineMcpServer {
  id: string
  name: string
  transportType: 'stdio' | 'sse' | 'http' | 'streamableHttp'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  timeoutMs?: number
  disabledTools?: string[]
}

/**
 * 从 mcp.config.json 读取所有已启用的 MCP 服务器，
 * 连接并将其工具注册到 registry。
 * 连接失败的服务器会被跳过（不影响其他工具）。
 *
 * @param inlineServers - 客户端透传的临时 MCP server 列表（可选）。
 *   仅追加 http/sse/streamableHttp 三种远程协议；stdio 跳过（agent-engine
 *   无法接管 客户端启动的 stdio 子进程）。inline server 通过 id 与
 *   本地 mcp.config.json 中的 server 去重，本地优先。
 */
export async function registerMCPTools(
  registry: IToolRegistry,
  toolFilter?: (name: string) => boolean,
  inlineServers?: InlineMcpServer[],
  securityContext?: NetworkContext,
  workspaceRoot?: string,
  signal?: AbortSignal,
  allowedMcpServers?: readonly string[] | null
): Promise<string[]> {
  throwIfAborted(signal)
  const registeredNames: string[] = []
  const registerServerTools = (server: Pick<InlineMcpServer, 'id' | 'disabledTools'>, tools: Tool[]) => {
    const prefix = `mcp_${server.id}_`
    const available = tools.filter(tool => {
      const definitionName = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name
      return !server.disabledTools?.includes(definitionName) && (!toolFilter || toolFilter(tool.name))
    })
    const deferred = available.length > EAGER_MCP_TOOLS_PER_SERVER
    for (const tool of available) {
      try {
        // A model definition marks the tool as loadable without changing its execution policy.
        // The trusted loader may be installed by the factory after MCP registration.
        if (deferred && registry instanceof ToolRegistry) {
          registry.register(tool, { description: tool.description, parameters: tool.parameters })
        } else {
          registry.register(tool)
        }
        registeredNames.push(tool.name)
      } catch { /* 工具名冲突时跳过 */ }
    }
  }
  // Filter before constructing clients so an unbound server never starts a
  // process or receives a handshake merely because another server was selected.
  const allowedServerIds = allowedMcpServers == null ? null : new Set(allowedMcpServers)
  if (allowedServerIds?.size === 0) return registeredNames
  const localServers = listServers(workspaceRoot).filter(server => !allowedServerIds || allowedServerIds.has(server.id))

  // ── 合并 inlineServers（去重 + 仅保留远程协议） ─────────────────────────
  const localIds = new Set(localServers.map(s => s.id))
  const validInlineServers: InlineMcpServer[] = []
  if (Array.isArray(inlineServers) && inlineServers.length > 0) {
    for (const s of inlineServers) {
      if (!s || !s.id || !s.name || (allowedServerIds && !allowedServerIds.has(s.id))) continue
      if (localIds.has(s.id)) {
        logger.debug({ id: s.id }, 'Inline MCP server overridden by local config, skipping')
        continue
      }
      if (s.transportType === 'stdio' && !s.command) {
        logger.warn({ id: s.id }, 'Inline MCP stdio server has no command, skipping')
        continue
      }
      if (s.transportType !== 'stdio' && !s.url) {
        logger.warn({ id: s.id }, 'Inline MCP server has no url, skipping')
        continue
      }
      validInlineServers.push(s)
    }
  }

  if (localServers.length === 0 && validInlineServers.length === 0) return registeredNames

  // 本地 mcp.config.json 中的 server（保留原行为）
  await Promise.allSettled(
    localServers.map(async (server) => {
      // 跳过禁用的服务器
      if (!server.enabled) {
        logger.info({ id: server.id }, 'MCP server disabled, skipping')
        return
      }
      if (server.transportType !== 'stdio' && !server.url) {
        logger.warn({ id: server.id }, 'MCP server has no url, skipping')
        return
      }

      const client = new HTTPMCPClient({
        id: server.id,
        name: server.name || server.id,
        url: server.url,
        command: server.command,
        args: server.args,
        env: server.env,
        transportType: server.transportType,
        headers: server.headers,
        timeoutMs: server.timeoutMs,
      }, securityContext)

      try {
        const tools = await client.toTools(signal)
        registerServerTools(server, tools)
        logger.info({ id: server.id, toolCount: tools.length }, 'MCP server registered')
      } catch (err) {
        throwIfAborted(signal)
        logger.warn({ id: server.id, url: server.url, err }, 'MCP server unavailable, skipping')
      } finally {
        if (signal?.aborted) await client.disconnect()
      }
    }),
  )
  throwIfAborted(signal)

  // 客户端 inline server（请求级临时挂载）
  await Promise.allSettled(
    validInlineServers.map(async (server) => {
      const client = new HTTPMCPClient({
        id: server.id,
        name: server.name || server.id,
        url: server.url,
        command: server.command,
        args: server.args,
        env: server.env,
        transportType: server.transportType,
        headers: server.headers,
        timeoutMs: server.timeoutMs,
      }, securityContext)
      try {
        const tools = await client.toTools(signal)
        registerServerTools(server, tools)
        logger.info(
          { id: server.id, name: server.name, url: server.url, toolCount: tools.length },
          'Inline MCP server registered (request-level)'
        )
      } catch (err) {
        throwIfAborted(signal)
        logger.warn(
          { id: server.id, name: server.name, url: server.url, err },
          'Inline MCP server unavailable, skipping'
        )
      } finally {
        if (signal?.aborted) await client.disconnect()
      }
    }),
  )
  throwIfAborted(signal)

  return registeredNames
}
