import { createHash } from 'node:crypto'
import type { AgentContext, Tool, ToolResult } from '../../core/agent-context/index.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { extensionPolicy } from '../../security/tool-policy.js'
import { McpSessionPool, mcpSessionPool, type PooledMcpConnection } from './session-pool.js'
import type { MCPPromptMessage, MCPResourceContent } from './types.js'

const MAX_RESOURCE_TEXT_CHARS = 64 * 1024
const MAX_BLOB_HASH_CHARS = 4 * 1024 * 1024

export const MCP_CAPABILITY_TOOL_NAMES = [
  'mcp_list_resources',
  'mcp_read_resource',
  'mcp_subscribe_resource',
  'mcp_unsubscribe_resource',
  'mcp_list_prompts',
  'mcp_get_prompt',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function estimateBase64Bytes(base64: string): number {
  const cleaned = base64.replace(/\s+/g, '')
  if (!cleaned.length) return 0
  let padding = 0
  if (cleaned.endsWith('==')) padding = 2
  else if (cleaned.endsWith('=')) padding = 1
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding)
}

function truncateText(text: string, maxChars = MAX_RESOURCE_TEXT_CHARS): { text: string; truncated: boolean; totalChars: number } {
  if (text.length <= maxChars) return { text, truncated: false, totalChars: text.length }
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated: showing ${maxChars} of ${text.length} chars]`,
    truncated: true,
    totalChars: text.length,
  }
}

function formatResourceContent(item: MCPResourceContent): Record<string, unknown> {
  if (typeof item.text === 'string') {
    const { text, truncated, totalChars } = truncateText(item.text)
    return {
      uri: item.uri,
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      kind: 'text',
      text,
      ...(truncated ? { truncated: true, totalChars } : {}),
    }
  }
  if (typeof item.blob === 'string') {
    const byteLength = estimateBase64Bytes(item.blob)
    const sha256 = item.blob.length <= MAX_BLOB_HASH_CHARS
      ? createHash('sha256').update(Buffer.from(item.blob, 'base64')).digest('hex')
      : undefined
    return {
      uri: item.uri,
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      kind: 'blob',
      byteLength,
      ...(sha256 ? { sha256 } : {}),
      summary: `[Binary resource omitted from text output: ${byteLength} bytes${item.mimeType ? `, ${item.mimeType}` : ''}]`,
    }
  }
  return {
    uri: item.uri,
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
    kind: 'empty',
  }
}

function formatPromptMessage(msg: MCPPromptMessage): Record<string, unknown> {
  const content = msg.content
  if (isRecord(content)) {
    if (content.type === 'text' && typeof content.text === 'string') {
      const { text, truncated, totalChars } = truncateText(content.text)
      return {
        role: msg.role,
        content: { type: 'text', text, ...(truncated ? { truncated: true, totalChars } : {}) },
      }
    }
    if ((content.type === 'image' || content.type === 'audio') && typeof content.data === 'string') {
      const byteLength = estimateBase64Bytes(content.data)
      return {
        role: msg.role,
        content: {
          type: content.type,
          mimeType: content.mimeType,
          byteLength,
          summary: `[Binary ${content.type} omitted: ${byteLength} bytes]`,
        },
      }
    }
    if (content.type === 'resource' && isRecord(content.resource) && typeof content.resource.uri === 'string') {
      return {
        role: msg.role,
        content: {
          type: 'resource',
          resource: formatResourceContent(content.resource as unknown as MCPResourceContent),
        },
      }
    }
  }
  return { role: msg.role, content }
}

function resolveConnection(
  pool: McpSessionPool,
  ctx: AgentContext,
  serverId: string,
): { connection?: PooledMcpConnection; error?: ToolResult } {
  const allowedServers = ctx.resourceScope?.mcpServers
  if (Array.isArray(allowedServers) && !allowedServers.includes(serverId)) {
    return {
      error: {
        success: false,
        output: `MCP server "${serverId}" is not bound to this session scope.`,
      },
    }
  }
  const connection = pool.get(ctx.tenantId, ctx.sessionId, serverId)
  if (!connection) {
    const available = pool
      .listSessionConnections(ctx.tenantId, ctx.sessionId)
      .map(entry => entry.serverId)
    return {
      error: {
        success: false,
        output: available.length
          ? `MCP server "${serverId}" is not connected in this session. Available servers: ${available.join(', ')}`
          : `MCP server "${serverId}" is not connected in this session.`,
      },
    }
  }
  return { connection }
}

function listAllowedConnections(pool: McpSessionPool, ctx: AgentContext): PooledMcpConnection[] {
  const allowedServers = ctx.resourceScope?.mcpServers
  const allowedSet = Array.isArray(allowedServers) ? new Set(allowedServers) : null
  return pool
    .listSessionConnections(ctx.tenantId, ctx.sessionId)
    .filter(entry => !allowedSet || allowedSet.has(entry.serverId))
}

export function createMcpCapabilityTools(pool: McpSessionPool = mcpSessionPool): Tool[] {
  const mcpListResourcesTool: Tool = {
    name: 'mcp_list_resources',
    description: 'List available resources (and optional resource templates) exposed by bound MCP servers in this session.',
    parameters: {
      type: 'object',
      properties: {
        serverId: {
          type: 'string',
          description: 'Optional MCP server ID. When omitted, lists resources across all connected MCP servers in this session.',
        },
        cursor: {
          type: 'string',
          description: 'Optional pagination cursor (only used when serverId is specified).',
        },
        includeTemplates: {
          type: 'boolean',
          description: 'When true, also query resources/templates/list.',
        },
      },
    },
    preflight: async (_args, ctx) => extensionPolicy(ctx),
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      throwIfAborted(ctx.signal)
      const denied = extensionPolicy(ctx)
      if (denied) return denied
      const args = isRecord(rawArgs) ? rawArgs : {}
      const serverId = typeof args.serverId === 'string' && args.serverId.trim() ? args.serverId.trim() : undefined
      const cursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined
      const includeTemplates = args.includeTemplates === true

      try {
        if (serverId) {
          const { connection, error } = resolveConnection(pool, ctx, serverId)
          if (error || !connection) return error!
          const listResult = await connection.client.listResources(cursor, ctx.signal)
          let resourceTemplates: unknown[] | undefined
          if (includeTemplates) {
            try {
              const tpl = await connection.client.listResourceTemplates(cursor, ctx.signal)
              resourceTemplates = tpl.resourceTemplates
            } catch {
              resourceTemplates = []
            }
          }
          return {
            success: true,
            output: JSON.stringify({
              serverId: connection.serverId,
              serverName: connection.serverName,
              resources: listResult.resources,
              ...(listResult.nextCursor ? { nextCursor: listResult.nextCursor } : {}),
              ...(includeTemplates ? { resourceTemplates } : {}),
            }, null, 2),
          }
        }

        const connections = listAllowedConnections(pool, ctx)
        if (!connections.length) {
          return { success: true, output: JSON.stringify({ servers: [] }, null, 2) }
        }
        const results = await Promise.all(connections.map(async (conn) => {
          try {
            const listResult = await conn.client.listResources(undefined, ctx.signal)
            let resourceTemplates: unknown[] | undefined
            if (includeTemplates) {
              try {
                const tpl = await conn.client.listResourceTemplates(undefined, ctx.signal)
                resourceTemplates = tpl.resourceTemplates
              } catch {
                resourceTemplates = []
              }
            }
            return {
              serverId: conn.serverId,
              serverName: conn.serverName,
              resources: listResult.resources,
              ...(listResult.nextCursor ? { nextCursor: listResult.nextCursor } : {}),
              ...(includeTemplates ? { resourceTemplates } : {}),
            }
          } catch (err) {
            return {
              serverId: conn.serverId,
              serverName: conn.serverName,
              error: err instanceof Error ? err.message : String(err),
            }
          }
        }))
        return { success: true, output: JSON.stringify({ servers: results }, null, 2) }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return {
          success: false,
          output: `MCP list_resources error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    },
  }

  const mcpReadResourceTool: Tool = {
    name: 'mcp_read_resource',
    description: 'Read a resource by URI from a bound MCP server. Large text is safely truncated and binary blobs are summarized by byte size.',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'MCP server ID' },
        uri: { type: 'string', description: 'Resource URI to read' },
      },
      required: ['serverId', 'uri'],
    },
    preflight: async (_args, ctx) => extensionPolicy(ctx),
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      throwIfAborted(ctx.signal)
      const denied = extensionPolicy(ctx)
      if (denied) return denied
      const args = isRecord(rawArgs) ? rawArgs : {}
      const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : ''
      const uri = typeof args.uri === 'string' ? args.uri.trim() : ''
      if (!serverId || !uri) {
        return { success: false, output: 'Both serverId and uri are required.' }
      }
      const { connection, error } = resolveConnection(pool, ctx, serverId)
      if (error || !connection) return error!
      try {
        const result = await connection.client.readResource(uri, ctx.signal)
        const formatted = result.contents.map(formatResourceContent)
        return {
          success: true,
          output: JSON.stringify({
            serverId: connection.serverId,
            uri,
            contents: formatted,
          }, null, 2),
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return {
          success: false,
          output: `MCP read_resource error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    },
  }

  const mcpSubscribeResourceTool: Tool = {
    name: 'mcp_subscribe_resource',
    description: 'Subscribe to update notifications for a specific resource URI on a bound MCP server.',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'MCP server ID' },
        uri: { type: 'string', description: 'Resource URI to subscribe to' },
      },
      required: ['serverId', 'uri'],
    },
    preflight: async (_args, ctx) => extensionPolicy(ctx),
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      throwIfAborted(ctx.signal)
      const denied = extensionPolicy(ctx)
      if (denied) return denied
      const args = isRecord(rawArgs) ? rawArgs : {}
      const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : ''
      const uri = typeof args.uri === 'string' ? args.uri.trim() : ''
      if (!serverId || !uri) {
        return { success: false, output: 'Both serverId and uri are required.' }
      }
      const { connection, error } = resolveConnection(pool, ctx, serverId)
      if (error || !connection) return error!
      try {
        await connection.client.subscribeResource(uri, ctx.signal)
        return {
          success: true,
          output: JSON.stringify({ subscribed: true, serverId: connection.serverId, uri }),
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return {
          success: false,
          output: `MCP subscribe_resource error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    },
  }

  const mcpUnsubscribeResourceTool: Tool = {
    name: 'mcp_unsubscribe_resource',
    description: 'Unsubscribe from update notifications for a specific resource URI on a bound MCP server.',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'MCP server ID' },
        uri: { type: 'string', description: 'Resource URI to unsubscribe from' },
      },
      required: ['serverId', 'uri'],
    },
    preflight: async (_args, ctx) => extensionPolicy(ctx),
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      throwIfAborted(ctx.signal)
      const denied = extensionPolicy(ctx)
      if (denied) return denied
      const args = isRecord(rawArgs) ? rawArgs : {}
      const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : ''
      const uri = typeof args.uri === 'string' ? args.uri.trim() : ''
      if (!serverId || !uri) {
        return { success: false, output: 'Both serverId and uri are required.' }
      }
      const { connection, error } = resolveConnection(pool, ctx, serverId)
      if (error || !connection) return error!
      try {
        await connection.client.unsubscribeResource(uri, ctx.signal)
        return {
          success: true,
          output: JSON.stringify({ unsubscribed: true, serverId: connection.serverId, uri }),
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return {
          success: false,
          output: `MCP unsubscribe_resource error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    },
  }

  const mcpListPromptsTool: Tool = {
    name: 'mcp_list_prompts',
    description: 'List prompt templates exposed by bound MCP servers in this session.',
    parameters: {
      type: 'object',
      properties: {
        serverId: {
          type: 'string',
          description: 'Optional MCP server ID. When omitted, lists prompts across all connected MCP servers.',
        },
        cursor: {
          type: 'string',
          description: 'Optional pagination cursor (only used when serverId is specified).',
        },
      },
    },
    preflight: async (_args, ctx) => extensionPolicy(ctx),
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      throwIfAborted(ctx.signal)
      const denied = extensionPolicy(ctx)
      if (denied) return denied
      const args = isRecord(rawArgs) ? rawArgs : {}
      const serverId = typeof args.serverId === 'string' && args.serverId.trim() ? args.serverId.trim() : undefined
      const cursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined

      try {
        if (serverId) {
          const { connection, error } = resolveConnection(pool, ctx, serverId)
          if (error || !connection) return error!
          const listResult = await connection.client.listPrompts(cursor, ctx.signal)
          return {
            success: true,
            output: JSON.stringify({
              serverId: connection.serverId,
              serverName: connection.serverName,
              prompts: listResult.prompts,
              ...(listResult.nextCursor ? { nextCursor: listResult.nextCursor } : {}),
            }, null, 2),
          }
        }

        const connections = listAllowedConnections(pool, ctx)
        if (!connections.length) {
          return { success: true, output: JSON.stringify({ servers: [] }, null, 2) }
        }
        const results = await Promise.all(connections.map(async (conn) => {
          try {
            const listResult = await conn.client.listPrompts(undefined, ctx.signal)
            return {
              serverId: conn.serverId,
              serverName: conn.serverName,
              prompts: listResult.prompts,
              ...(listResult.nextCursor ? { nextCursor: listResult.nextCursor } : {}),
            }
          } catch (err) {
            return {
              serverId: conn.serverId,
              serverName: conn.serverName,
              error: err instanceof Error ? err.message : String(err),
            }
          }
        }))
        return { success: true, output: JSON.stringify({ servers: results }, null, 2) }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return {
          success: false,
          output: `MCP list_prompts error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    },
  }

  const mcpGetPromptTool: Tool = {
    name: 'mcp_get_prompt',
    description: 'Render and retrieve a prompt template by name from a bound MCP server.',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'MCP server ID' },
        name: { type: 'string', description: 'Prompt name' },
        arguments: {
          type: 'object',
          description: 'Optional key-value string arguments for the prompt template.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['serverId', 'name'],
    },
    preflight: async (_args, ctx) => extensionPolicy(ctx),
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      throwIfAborted(ctx.signal)
      const denied = extensionPolicy(ctx)
      if (denied) return denied
      const args = isRecord(rawArgs) ? rawArgs : {}
      const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : ''
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      if (!serverId || !name) {
        return { success: false, output: 'Both serverId and name are required.' }
      }
      const promptArgs: Record<string, string> = {}
      if (isRecord(args.arguments)) {
        for (const [key, val] of Object.entries(args.arguments)) {
          if (val !== undefined && val !== null) promptArgs[key] = String(val)
        }
      }
      const { connection, error } = resolveConnection(pool, ctx, serverId)
      if (error || !connection) return error!
      try {
        const result = await connection.client.getPrompt(
          name,
          Object.keys(promptArgs).length > 0 ? promptArgs : undefined,
          ctx.signal,
        )
        return {
          success: true,
          output: JSON.stringify({
            serverId: connection.serverId,
            name,
            ...(result.description ? { description: result.description } : {}),
            messages: result.messages.map(formatPromptMessage),
          }, null, 2),
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return {
          success: false,
          output: `MCP get_prompt error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    },
  }

  return [
    mcpListResourcesTool,
    mcpReadResourceTool,
    mcpSubscribeResourceTool,
    mcpUnsubscribeResourceTool,
    mcpListPromptsTool,
    mcpGetPromptTool,
  ]
}
