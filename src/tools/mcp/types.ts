import type { Tool } from '../../core/agent-context/index.js'
import type { NetworkContext } from '../../security/guarded-http.js'
import type { ExtensionSandboxConfig } from '../../core/sandbox/types.js'
import type { McpToolLoadingMode } from '../../storage/mcp/mcp-config.js'

export type { McpToolLoadingMode }

export interface MCPToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

export interface MCPServerCapabilities {
  tools?: { listChanged?: boolean }
  resources?: { subscribe?: boolean; listChanged?: boolean }
  prompts?: { listChanged?: boolean }
  logging?: Record<string, unknown>
  completions?: Record<string, unknown>
  experimental?: Record<string, unknown>
  [key: string]: unknown
}

export interface MCPResource {
  uri: string
  name: string
  description?: string
  mimeType?: string
  size?: number
}

export interface MCPResourceTemplate {
  uriTemplate: string
  name: string
  description?: string
  mimeType?: string
}

export interface MCPResourceContent {
  uri: string
  mimeType?: string
  text?: string
  blob?: string
}

export interface MCPResourceListResult {
  resources: MCPResource[]
  nextCursor?: string
}

export interface MCPResourceTemplateListResult {
  resourceTemplates: MCPResourceTemplate[]
  nextCursor?: string
}

export interface MCPResourceReadResult {
  contents: MCPResourceContent[]
}

export interface MCPPromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface MCPPromptDefinition {
  name: string
  description?: string
  arguments?: MCPPromptArgument[]
}

export interface MCPPromptListResult {
  prompts: MCPPromptDefinition[]
  nextCursor?: string
}

export interface MCPPromptMessage {
  role: 'user' | 'assistant' | string
  content:
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'audio'; data: string; mimeType: string }
    | { type: 'resource'; resource: MCPResourceContent }
    | Record<string, unknown>
}

export interface MCPPromptGetResult {
  description?: string
  messages: MCPPromptMessage[]
}

export interface MCPServerNotification {
  method: string
  params?: Record<string, unknown>
}

export interface MCPServerRequest {
  id: string | number
  method: string
  params?: Record<string, unknown>
}

export type MCPNotificationListener = (notification: MCPServerNotification) => void

export type MCPServerRequestHandler = (
  method: string,
  params: Record<string, unknown> | undefined,
) => Promise<unknown>

export class MCPJsonRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'MCPJsonRpcError'
    this.code = code
    this.data = data
  }
}

export interface McpElicitationWireEvent {
  phase: 'request' | 'resolved' | 'cancelled'
  requestId: string
  sessionId: string
  toolCallId?: string
  serverId: string
  serverName: string
  message: string
  requestedSchema?: Record<string, unknown>
  action?: 'accept' | 'decline' | 'cancel'
  expiresAt?: number
}

export interface McpServerWireEvent {
  kind: 'tools_changed' | 'resources_changed' | 'prompts_changed' | 'resource_updated' | 'progress' | 'log'
  serverId: string
  serverName?: string
  toolCallId?: string
  uri?: string
  progressToken?: string | number
  progress?: number
  total?: number
  message?: string
  level?: string
  logger?: string
}

export interface MCPServerConfig {
  id?: string
  name: string
  transportType?: 'stdio' | 'sse' | 'http' | 'streamableHttp'
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  headers?: Record<string, string>
  /** Per-operation deadline in ms. Omitted preserves transport defaults; 0 disables the deadline. */
  timeoutMs?: number
  /** Optional OS sandbox, env allowlist, cache reuse and network policy for stdio MCP servers. */
  sandbox?: ExtensionSandboxConfig
  /** Optional workspace root bound to this MCP server for workspace-write / cache scoping. */
  workspaceRoot?: string
  /** Optional tool schema loading mode: 'on-demand' (default) or 'eager'. */
  toolLoading?: McpToolLoadingMode
}

export interface MCPClientOptions {
  /** Declare client elicitation capability during MCP initialize handshake. */
  supportsElicitation?: boolean
  /** Keep persistent transport open across toTools() discovery and tool invocations. */
  keepAlive?: boolean
}

export interface MCPCallToolOptions {
  progressToken?: string | number
}

export interface MCPClient {
  connect(signal?: AbortSignal): Promise<void>
  disconnect(): Promise<void>
  getServerCapabilities(): MCPServerCapabilities
  onNotification(listener: MCPNotificationListener): () => void
  setRequestHandler(handler: MCPServerRequestHandler | undefined): void
  listTools(signal?: AbortSignal, options?: { forceRefresh?: boolean }): Promise<MCPToolDefinition[]>
  listResources(cursor?: string, signal?: AbortSignal): Promise<MCPResourceListResult>
  listResourceTemplates(cursor?: string, signal?: AbortSignal): Promise<MCPResourceTemplateListResult>
  readResource(uri: string, signal?: AbortSignal): Promise<MCPResourceReadResult>
  subscribeResource(uri: string, signal?: AbortSignal): Promise<void>
  unsubscribeResource(uri: string, signal?: AbortSignal): Promise<void>
  listPrompts(cursor?: string, signal?: AbortSignal): Promise<MCPPromptListResult>
  getPrompt(name: string, args?: Record<string, string>, signal?: AbortSignal): Promise<MCPPromptGetResult>
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    ctx?: NetworkContext,
    options?: MCPCallToolOptions,
  ): Promise<string>
  toTools(signal?: AbortSignal): Promise<Tool[]>
}
