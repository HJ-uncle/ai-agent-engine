import type { IToolRegistry } from '../../core/agent-context/index.js'
import { logger } from '../../observability/index.js'
import { listServers, type McpToolLoadingMode } from '../../storage/mcp/mcp-config.js'
import type { NetworkContext } from '../../security/guarded-http.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { McpSessionPool, mcpSessionPool } from './session-pool.js'
import type { McpServerWireEvent } from './types.js'

export type { McpToolLoadingMode }

// Legacy threshold kept for AETHER_MCP_TOOL_LOADING=auto compatibility.
const EAGER_MCP_TOOLS_PER_SERVER = 8

/**
 * Resolve per-server eager tool schema limit for MCP tools.
 * Priority: server.toolLoading > process.env.AETHER_MCP_TOOL_LOADING > default ('on-demand').
 */
export function resolveMcpEagerLimit(serverToolLoading?: McpToolLoadingMode): number {
  const envRaw = process.env.AETHER_MCP_TOOL_LOADING?.trim().toLowerCase()
  const envMode = envRaw === 'on-demand' || envRaw === 'eager' || envRaw === 'auto'
    ? envRaw
    : undefined
  const mode = serverToolLoading ?? envMode ?? 'on-demand'
  if (mode === 'eager') return Number.POSITIVE_INFINITY
  if (mode === 'auto') return EAGER_MCP_TOOLS_PER_SERVER
  return 0
}

/**
 * 内联 MCP server 配置（来自客户端请求级透传，如 桌面客户端）
 * 仅作"运行时临时挂载"，不会写入 mcp.config.json。
 */
export interface InlineMcpServer {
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
  toolLoading?: McpToolLoadingMode
}

export interface RegisterMCPToolsOptions {
  supportsElicitation?: boolean
  eventSink?: (event: McpServerWireEvent) => void
  pool?: McpSessionPool
}

/**
 * 从 mcp.config.json 读取所有已启用的 MCP 服务器，
 * 通过会话级持久连接池建立连接、绑定通知热刷新，并将其工具注册到 registry。
 * 连接失败的服务器会被跳过（不影响其他工具）。
 */
export async function registerMCPTools(
  registry: IToolRegistry,
  toolFilter?: (name: string) => boolean,
  inlineServers?: InlineMcpServer[],
  securityContext?: NetworkContext,
  workspaceRoot?: string,
  signal?: AbortSignal,
  allowedMcpServers?: readonly string[] | null,
  options?: RegisterMCPToolsOptions,
): Promise<string[]> {
  throwIfAborted(signal)
  const registeredNames: string[] = []
  const pool = options?.pool ?? mcpSessionPool
  const tenantId = securityContext?.tenantId ?? 'default'
  const sessionId = securityContext?.sessionId ?? ''

  // Filter before constructing clients so an unbound server never starts a
  // process or receives a handshake merely because another server was selected.
  const allowedServerIds = allowedMcpServers == null ? null : new Set(allowedMcpServers)
  if (allowedServerIds?.size === 0) return registeredNames
  const localServers = listServers(workspaceRoot).filter(server => !allowedServerIds || allowedServerIds.has(server.id))

  // ── 合并 inlineServers（去重） ──────────────────────────────────────────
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

  const connectAndBind = async (
    server: Pick<InlineMcpServer, 'id' | 'name' | 'transportType' | 'url' | 'command' | 'args' | 'env' | 'headers' | 'timeoutMs' | 'disabledTools' | 'toolLoading'>,
    isInline: boolean,
  ): Promise<void> => {
    try {
      const eagerLimit = resolveMcpEagerLimit(server.toolLoading)
      const entry = await pool.acquire({
        tenantId,
        sessionId,
        config: {
          id: server.id,
          name: server.name || server.id,
          url: server.url,
          command: server.command,
          args: server.args,
          env: server.env,
          transportType: server.transportType,
          headers: server.headers,
          timeoutMs: server.timeoutMs,
          toolLoading: server.toolLoading,
        },
        supportsElicitation: options?.supportsElicitation ?? true,
        signal,
        eventSink: options?.eventSink,
      })
      let names: string[]
      let toolCount = 0
      if (typeof entry.client.listTools === 'function' && typeof entry.client.createToolAdapters === 'function') {
        const definitions = await entry.client.listTools(signal)
        toolCount = definitions.length
        names = pool.bindRegistry(
          entry,
          {
            registry,
            disabledTools: server.disabledTools,
            toolFilter,
            eagerLimit,
          },
          definitions,
        )
      } else {
        const prebuiltTools = await entry.client.toTools(signal)
        toolCount = prebuiltTools.length
        pool.bindRegistry(
          entry,
          {
            registry,
            disabledTools: server.disabledTools,
            toolFilter,
            eagerLimit,
          },
          [],
        )
        names = pool.reconcileAdapterTools(entry, prebuiltTools)
      }
      registeredNames.push(...names)
      logger.info(
        { id: server.id, name: server.name, url: server.url, toolCount },
        isInline ? 'Inline MCP server registered (request-level)' : 'MCP server registered',
      )
    } catch (err) {
      throwIfAborted(signal)
      logger.warn(
        { id: server.id, name: server.name, url: server.url, err },
        isInline ? 'Inline MCP server unavailable, skipping' : 'MCP server unavailable, skipping',
      )
    }
  }

  // 本地 mcp.config.json 中的 server（保留原行为）
  await Promise.allSettled(
    localServers.map(async (server) => {
      if (!server.enabled) {
        logger.info({ id: server.id }, 'MCP server disabled, skipping')
        return
      }
      if (server.transportType !== 'stdio' && !server.url) {
        logger.warn({ id: server.id }, 'MCP server has no url, skipping')
        return
      }
      await connectAndBind(server, false)
    }),
  )
  throwIfAborted(signal)

  // 客户端 inline server（请求级临时挂载）
  await Promise.allSettled(
    validInlineServers.map(async (server) => {
      await connectAndBind(server, true)
    }),
  )
  throwIfAborted(signal)

  return registeredNames
}
