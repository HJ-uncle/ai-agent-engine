import type { AgentContext, IToolRegistry, Tool, ToolResult } from '../../core/agent-context/index.js'
import { ToolRegistry } from '../../core/tool-registry/registry.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { logger } from '../../observability/index.js'
import { HTTPMCPClient } from './client.js'
import { McpElicitationBroker, mcpElicitationBroker } from './elicitation-broker.js'
import {
  MCPJsonRpcError,
  type MCPServerConfig,
  type MCPServerNotification,
  type MCPToolDefinition,
  type McpServerWireEvent,
} from './types.js'

const DEFAULT_IDLE_TTL_MS = 8 * 60 * 1000 // 8 minutes (within 5-10 min requirement)
const DEFAULT_MAX_CONNECTIONS_PER_SESSION = 16
const DEFAULT_TOOLS_CHANGED_DEBOUNCE_MS = 250
const DEFAULT_PROGRESS_THROTTLE_MS = 100
const DEFAULT_LOG_THROTTLE_MS = 100

const WARNING_AND_ABOVE_LEVELS = new Set([
  'warning',
  'warn',
  'error',
  'critical',
  'alert',
  'emergency',
])

export interface McpSessionPoolOptions {
  idleTtlMs?: number
  maxConnectionsPerSession?: number
  toolsChangedDebounceMs?: number
  progressThrottleMs?: number
  logThrottleMs?: number
  elicitationBroker?: McpElicitationBroker
}

export interface McpRegistryBindingOptions {
  registry: IToolRegistry
  disabledTools?: string[]
  toolFilter?: (name: string) => boolean
  eagerLimit: number
}

interface McpRegistryBinding extends McpRegistryBindingOptions {
  registeredTools: Map<string, string>
}

interface ActiveProgressBinding {
  toolCallId?: string
  emit?: (event: McpServerWireEvent) => void
}

export interface PooledMcpConnection {
  readonly key: string
  readonly tenantId: string
  readonly sessionId: string
  readonly serverId: string
  readonly serverName: string
  readonly config: MCPServerConfig
  readonly configFingerprint: string
  readonly client: HTTPMCPClient
  lastUsedAt: number
  inFlight: number
  idleTimer?: ReturnType<typeof setTimeout>
  toolsChangedTimer?: ReturnType<typeof setTimeout>
  progressTimers: Map<string, ReturnType<typeof setTimeout>>
  pendingProgress: Map<string, McpServerWireEvent>
  logTimer?: ReturnType<typeof setTimeout>
  pendingLog?: McpServerWireEvent
  progressTokens: Map<string | number, ActiveProgressBinding>
  activeContexts: AgentContext[]
  eventSink?: (event: McpServerWireEvent) => void
  registryBinding?: McpRegistryBinding
  unsubscribeNotification?: () => void
  closed: boolean
}

export interface AcquireMcpConnectionParams {
  tenantId: string
  sessionId: string
  config: MCPServerConfig
  supportsElicitation?: boolean
  signal?: AbortSignal
  eventSink?: (event: McpServerWireEvent) => void
}

function poolKey(tenantId: string, sessionId: string, serverId: string): string {
  return `${tenantId}\0${sessionId}\0${serverId}`
}

function sessionKey(tenantId: string, sessionId: string): string {
  return `${tenantId}\0${sessionId}`
}

function fingerprintConfig(config: MCPServerConfig, supportsElicitation: boolean): string {
  return JSON.stringify({
    id: config.id ?? config.name,
    name: config.name,
    transportType: config.transportType ?? 'http',
    url: config.url,
    command: config.command,
    args: config.args,
    env: config.env,
    headers: config.headers,
    timeoutMs: config.timeoutMs,
    supportsElicitation,
  })
}

function fingerprintTool(tool: Tool, deferred: boolean): string {
  return JSON.stringify({
    description: tool.description,
    parameters: tool.parameters,
    outputSchema: tool.outputSchema,
    deferred,
  })
}

function formatLogData(data: unknown): string {
  if (typeof data === 'string') return data
  if (data === undefined || data === null) return ''
  try {
    return JSON.stringify(data)
  } catch {
    return String(data)
  }
}

export interface McpGlobalServerEvent {
  serverId: string
  serverName?: string
  sessionId?: string
  event: McpServerWireEvent
  timestamp: number
}

export class McpSessionPool {
  private readonly entries = new Map<string, PooledMcpConnection>()
  private readonly sessionEventSinks = new Map<string, (event: McpServerWireEvent) => void>()
  private readonly globalEventListeners = new Set<(event: McpGlobalServerEvent) => void>()
  private readonly idleTtlMs: number
  private readonly maxConnectionsPerSession: number
  private readonly toolsChangedDebounceMs: number
  private readonly progressThrottleMs: number
  private readonly logThrottleMs: number
  private readonly elicitationBroker: McpElicitationBroker
  private progressSeq = 0

  constructor(options: McpSessionPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
    this.maxConnectionsPerSession = options.maxConnectionsPerSession ?? DEFAULT_MAX_CONNECTIONS_PER_SESSION
    this.toolsChangedDebounceMs = options.toolsChangedDebounceMs ?? DEFAULT_TOOLS_CHANGED_DEBOUNCE_MS
    this.progressThrottleMs = options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS
    this.logThrottleMs = options.logThrottleMs ?? DEFAULT_LOG_THROTTLE_MS
    this.elicitationBroker = options.elicitationBroker ?? mcpElicitationBroker
  }

  get size(): number {
    return this.entries.size
  }

  /** Register a read-only global listener for MCP server events across all sessions. */
  onGlobalServerEvent(listener: (event: McpGlobalServerEvent) => void): () => void {
    this.globalEventListeners.add(listener)
    return () => {
      this.globalEventListeners.delete(listener)
    }
  }

  get(tenantId: string, sessionId: string, serverId: string): PooledMcpConnection | undefined {
    const entry = this.entries.get(poolKey(tenantId, sessionId, serverId))
    if (!entry || entry.closed) return undefined
    return entry
  }

  listSessionConnections(tenantId: string, sessionId: string): PooledMcpConnection[] {
    const list: PooledMcpConnection[] = []
    for (const entry of this.entries.values()) {
      if (!entry.closed && entry.tenantId === tenantId && entry.sessionId === sessionId) {
        list.push(entry)
      }
    }
    return list
  }

  bindSessionEventSink(
    tenantId: string,
    sessionId: string,
    sink: ((event: McpServerWireEvent) => void) | undefined,
  ): void {
    const sKey = sessionKey(tenantId, sessionId)
    if (sink) this.sessionEventSinks.set(sKey, sink)
    else this.sessionEventSinks.delete(sKey)
    for (const entry of this.entries.values()) {
      if (entry.tenantId === tenantId && entry.sessionId === sessionId) {
        entry.eventSink = sink
      }
    }
  }

  async acquire(params: AcquireMcpConnectionParams): Promise<PooledMcpConnection> {
    throwIfAborted(params.signal)
    const serverId = params.config.id ?? params.config.name
    const serverName = params.config.name || serverId
    const supportsElicitation = params.supportsElicitation ?? true
    const key = poolKey(params.tenantId, params.sessionId, serverId)
    const fingerprint = fingerprintConfig(params.config, supportsElicitation)

    const existing = this.entries.get(key)
    const existingConnected = existing
      && !existing.closed
      && existing.configFingerprint === fingerprint
      && (typeof existing.client.isConnected !== 'function' || existing.client.isConnected())
    if (existingConnected) {
      if (params.eventSink) existing.eventSink = params.eventSink
      this.touch(existing)
      return existing
    }
    if (existing) {
      await this.disconnectEntry(key)
    }

    await this.enforceSessionLimit(params.tenantId, params.sessionId)

    const client = new HTTPMCPClient(
      params.config,
      { tenantId: params.tenantId, sessionId: params.sessionId },
      { supportsElicitation, keepAlive: true },
    )

    const entry: PooledMcpConnection = {
      key,
      tenantId: params.tenantId,
      sessionId: params.sessionId,
      serverId,
      serverName,
      config: params.config,
      configFingerprint: fingerprint,
      client,
      lastUsedAt: Date.now(),
      inFlight: 0,
      progressTimers: new Map(),
      pendingProgress: new Map(),
      progressTokens: new Map(),
      activeContexts: [],
      eventSink: params.eventSink ?? this.sessionEventSinks.get(sessionKey(params.tenantId, params.sessionId)),
      closed: false,
    }

    if (typeof client.onNotification === 'function') {
      entry.unsubscribeNotification = client.onNotification((notification) => {
        this.handleNotification(entry, notification)
      })
    }

    if (typeof client.setRequestHandler === 'function') {
      client.setRequestHandler(async (method, reqParams) => {
        if (method === 'elicitation/create') {
          const activeCtx = entry.activeContexts[entry.activeContexts.length - 1]
          return this.elicitationBroker.request({
            serverId: entry.serverId,
            serverName: entry.serverName,
            params: reqParams,
            ctx: activeCtx,
          })
        }
        throw new MCPJsonRpcError(-32601, `Method not found: ${method}`)
      })
    }

    if (typeof client.connect === 'function') {
      try {
        await client.connect(params.signal)
      } catch (err) {
        entry.closed = true
        entry.unsubscribeNotification?.()
        if (typeof client.disconnect === 'function') {
          await client.disconnect().catch(() => undefined)
        }
        throw err
      }
    }

    this.entries.set(key, entry)
    this.armIdleTimer(entry)
    return entry
  }

  bindRegistry(
    entry: PooledMcpConnection,
    options: McpRegistryBindingOptions,
    initialDefinitions?: MCPToolDefinition[],
  ): string[] {
    entry.registryBinding = {
      ...options,
      registeredTools: new Map(),
    }
    if (!initialDefinitions || typeof entry.client.createToolAdapters !== 'function') return []
    return this.reconcileTools(entry, initialDefinitions)
  }

  async executeTool(
    entry: PooledMcpConnection,
    toolName: string,
    args: Record<string, unknown>,
    ctx: AgentContext,
  ): Promise<ToolResult> {
    this.touch(entry)
    entry.inFlight++
    entry.activeContexts.push(ctx)
    if (ctx.emitMcpEvent) entry.eventSink = ctx.emitMcpEvent

    const progressToken = `mcp-prog-${++this.progressSeq}`
    const tokenKey = String(progressToken)
    entry.progressTokens.set(progressToken, {
      toolCallId: ctx.currentToolCallId,
      emit: ctx.emitMcpEvent,
    })

    try {
      const output = await entry.client.callTool(toolName, args, ctx.signal, ctx, { progressToken })
      return { success: true, output }
    } catch (err) {
      throwIfAborted(ctx.signal)
      return {
        success: false,
        output: `MCP tool error: ${err instanceof Error ? err.message : 'unknown error'}`,
      }
    } finally {
      this.flushProgressToken(entry, tokenKey)
      entry.progressTokens.delete(progressToken)
      const idx = entry.activeContexts.lastIndexOf(ctx)
      if (idx >= 0) entry.activeContexts.splice(idx, 1)
      entry.inFlight = Math.max(0, entry.inFlight - 1)
      this.touch(entry)
    }
  }

  reconcileTools(entry: PooledMcpConnection, definitions: MCPToolDefinition[]): string[] {
    const adapterTools = entry.client.createToolAdapters(
      definitions,
      (def, rawArgs, ctx) => this.executeTool(entry, def.name, rawArgs, ctx),
    )
    return this.reconcileAdapterTools(entry, adapterTools)
  }

  reconcileAdapterTools(entry: PooledMcpConnection, adapterTools: Tool[]): string[] {
    const binding = entry.registryBinding
    if (!binding) return []

    const prefix = `mcp_${entry.serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}_`
    const available = adapterTools.filter(tool => {
      const definitionName = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name
      return !binding.disabledTools?.includes(definitionName)
        && (!binding.toolFilter || binding.toolFilter(tool.name))
    })

    const deferred = available.length > binding.eagerLimit
    const nextByName = new Map<string, { tool: Tool; fp: string }>()
    for (const tool of available) {
      nextByName.set(tool.name, { tool, fp: fingerprintTool(tool, deferred) })
    }

    // 1. Unregister removed or modified tools
    for (const [oldName, oldFp] of Array.from(binding.registeredTools.entries())) {
      const next = nextByName.get(oldName)
      if (!next || next.fp !== oldFp) {
        if (typeof binding.registry.unregister === 'function') {
          binding.registry.unregister(oldName)
        }
        binding.registeredTools.delete(oldName)
      }
    }

    // 2. Register added or updated tools
    const registeredNames: string[] = []
    for (const [name, { tool, fp }] of nextByName.entries()) {
      if (binding.registeredTools.has(name)) {
        registeredNames.push(name)
        continue
      }
      try {
        if (deferred && binding.registry instanceof ToolRegistry) {
          binding.registry.register(tool, { description: tool.description, parameters: tool.parameters })
        } else {
          binding.registry.register(tool)
        }
        binding.registeredTools.set(name, fp)
        registeredNames.push(name)
      } catch {
        // Tool name collision with another source; skip safely.
      }
    }

    return registeredNames
  }

  private emitEvent(entry: PooledMcpConnection, event: McpServerWireEvent, preferredEmit?: (e: McpServerWireEvent) => void): void {
    if (this.globalEventListeners.size > 0) {
      const payload: McpGlobalServerEvent = {
        serverId: entry.serverId,
        serverName: entry.serverName,
        sessionId: entry.sessionId,
        event,
        timestamp: Date.now(),
      }
      for (const listener of [...this.globalEventListeners]) {
        try {
          listener(payload)
        } catch {
          // Never allow read-only observer errors to disrupt MCP transport.
        }
      }
    }
    const activeCtx = entry.activeContexts[entry.activeContexts.length - 1]
    const sink = preferredEmit ?? activeCtx?.emitMcpEvent ?? entry.eventSink
    if (!sink) return
    try {
      sink(event)
    } catch {
      // Never allow stream sink errors to disrupt MCP transport.
    }
  }

  private handleNotification(entry: PooledMcpConnection, notification: MCPServerNotification): void {
    if (entry.closed) return
    this.touch(entry)
    const { method, params } = notification

    if (method === 'notifications/tools/list_changed') {
      this.scheduleToolsRefresh(entry)
      return
    }

    if (method === 'notifications/resources/list_changed') {
      this.emitEvent(entry, {
        kind: 'resources_changed',
        serverId: entry.serverId,
        serverName: entry.serverName,
      })
      return
    }

    if (method === 'notifications/prompts/list_changed') {
      this.emitEvent(entry, {
        kind: 'prompts_changed',
        serverId: entry.serverId,
        serverName: entry.serverName,
      })
      return
    }

    if (method === 'notifications/resources/updated') {
      const uri = typeof params?.uri === 'string' ? params.uri : undefined
      this.emitEvent(entry, {
        kind: 'resource_updated',
        serverId: entry.serverId,
        serverName: entry.serverName,
        ...(uri ? { uri } : {}),
      })
      return
    }

    if (method === 'notifications/progress') {
      const progressToken = typeof params?.progressToken === 'string' || typeof params?.progressToken === 'number'
        ? params.progressToken
        : undefined
      const progress = typeof params?.progress === 'number' ? params.progress : undefined
      const total = typeof params?.total === 'number' ? params.total : undefined
      const message = typeof params?.message === 'string' ? params.message : undefined
      const bound = progressToken !== undefined ? entry.progressTokens.get(progressToken) : undefined
      const activeCtx = entry.activeContexts[entry.activeContexts.length - 1]
      const toolCallId = bound?.toolCallId ?? activeCtx?.currentToolCallId
      const tokenKey = progressToken !== undefined ? String(progressToken) : '__default__'

      const event: McpServerWireEvent = {
        kind: 'progress',
        serverId: entry.serverId,
        serverName: entry.serverName,
        ...(toolCallId ? { toolCallId } : {}),
        ...(progressToken !== undefined ? { progressToken } : {}),
        ...(progress !== undefined ? { progress } : {}),
        ...(total !== undefined ? { total } : {}),
        ...(message !== undefined ? { message } : {}),
      }

      entry.pendingProgress.set(tokenKey, event)
      if (!entry.progressTimers.has(tokenKey)) {
        const timer = setTimeout(() => {
          this.flushProgressToken(entry, tokenKey, bound?.emit)
        }, this.progressThrottleMs)
        timer.unref?.()
        entry.progressTimers.set(tokenKey, timer)
      }
      return
    }

    if (method === 'notifications/message') {
      const level = typeof params?.level === 'string' ? params.level.toLowerCase() : 'info'
      const loggerName = typeof params?.logger === 'string' ? params.logger : undefined
      const message = formatLogData(params?.data)

      const logFields = {
        serverId: entry.serverId,
        serverName: entry.serverName,
        mcpLevel: level,
        ...(loggerName ? { mcpLogger: loggerName } : {}),
      }
      if (level === 'debug') logger.debug(logFields, message || 'MCP server log')
      else if (level === 'warning' || level === 'warn') logger.warn(logFields, message || 'MCP server warning')
      else if (level === 'error' || level === 'critical' || level === 'alert' || level === 'emergency') {
        logger.error(logFields, message || 'MCP server error')
      } else {
        logger.info(logFields, message || 'MCP server log')
      }

      if (WARNING_AND_ABOVE_LEVELS.has(level)) {
        const activeCtx = entry.activeContexts[entry.activeContexts.length - 1]
        entry.pendingLog = {
          kind: 'log',
          serverId: entry.serverId,
          serverName: entry.serverName,
          ...(activeCtx?.currentToolCallId ? { toolCallId: activeCtx.currentToolCallId } : {}),
          level,
          ...(loggerName ? { logger: loggerName } : {}),
          ...(message ? { message } : {}),
        }
        if (!entry.logTimer) {
          entry.logTimer = setTimeout(() => {
            entry.logTimer = undefined
            if (entry.closed || !entry.pendingLog) return
            const nextEvent = entry.pendingLog
            entry.pendingLog = undefined
            this.emitEvent(entry, nextEvent)
          }, this.logThrottleMs)
          entry.logTimer.unref?.()
        }
      }
    }
  }

  private flushProgressToken(
    entry: PooledMcpConnection,
    tokenKey: string,
    preferredEmit?: (event: McpServerWireEvent) => void,
  ): void {
    const timer = entry.progressTimers.get(tokenKey)
    if (timer) {
      clearTimeout(timer)
      entry.progressTimers.delete(tokenKey)
    }
    const event = entry.pendingProgress.get(tokenKey)
    entry.pendingProgress.delete(tokenKey)
    if (entry.closed || !event) return
    this.emitEvent(entry, event, preferredEmit)
  }

  private scheduleToolsRefresh(entry: PooledMcpConnection): void {
    if (entry.toolsChangedTimer) clearTimeout(entry.toolsChangedTimer)
    entry.toolsChangedTimer = setTimeout(() => {
      entry.toolsChangedTimer = undefined
      if (entry.closed) return
      void this.refreshTools(entry)
    }, this.toolsChangedDebounceMs)
    entry.toolsChangedTimer.unref?.()
  }

  private async refreshTools(entry: PooledMcpConnection): Promise<void> {
    if (entry.closed || !entry.client.isConnected()) return
    try {
      const freshDefinitions = await entry.client.listTools(undefined, { forceRefresh: true })
      if (entry.closed) return
      if (entry.registryBinding) {
        this.reconcileTools(entry, freshDefinitions)
      }
      this.emitEvent(entry, {
        kind: 'tools_changed',
        serverId: entry.serverId,
        serverName: entry.serverName,
      })
    } catch (err) {
      logger.warn({ serverId: entry.serverId, err }, 'Failed to refresh MCP tools after tools/list_changed')
    }
  }

  private touch(entry: PooledMcpConnection): void {
    entry.lastUsedAt = Date.now()
    this.armIdleTimer(entry)
  }

  private armIdleTimer(entry: PooledMcpConnection): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    if (this.idleTtlMs <= 0 || entry.closed) return
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined
      if (entry.closed) return
      if (entry.inFlight > 0) {
        this.armIdleTimer(entry)
        return
      }
      void this.disconnectEntry(entry.key)
    }, this.idleTtlMs)
    entry.idleTimer.unref?.()
  }

  private async enforceSessionLimit(tenantId: string, sessionId: string): Promise<void> {
    if (this.maxConnectionsPerSession <= 0) return
    const sessionEntries = this.listSessionConnections(tenantId, sessionId)
    if (sessionEntries.length < this.maxConnectionsPerSession) return

    // Prefer evicting idle connections oldest-first; fallback to oldest active if all busy.
    const sorted = sessionEntries.sort((a, b) => {
      if ((a.inFlight === 0) !== (b.inFlight === 0)) return a.inFlight === 0 ? -1 : 1
      return a.lastUsedAt - b.lastUsedAt
    })
    const toEvict = sorted.slice(0, sessionEntries.length - this.maxConnectionsPerSession + 1)
    await Promise.all(toEvict.map(item => this.disconnectEntry(item.key)))
  }

  private clearEntryTimers(entry: PooledMcpConnection): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
    if (entry.toolsChangedTimer) {
      clearTimeout(entry.toolsChangedTimer)
      entry.toolsChangedTimer = undefined
    }
    if (entry.logTimer) {
      clearTimeout(entry.logTimer)
      entry.logTimer = undefined
    }
    for (const timer of entry.progressTimers.values()) clearTimeout(timer)
    entry.progressTimers.clear()
    entry.pendingProgress.clear()
    entry.pendingLog = undefined
  }

  async disconnectEntry(key: string): Promise<void> {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    if (entry.closed) return
    entry.closed = true
    this.clearEntryTimers(entry)
    entry.unsubscribeNotification?.()
    entry.unsubscribeNotification = undefined
    if (typeof entry.client.disconnect === 'function') {
      await entry.client.disconnect().catch(() => undefined)
    }
  }

  async disconnectSession(tenantId: string, sessionId: string): Promise<void> {
    this.sessionEventSinks.delete(sessionKey(tenantId, sessionId))
    this.elicitationBroker.cancelSession(tenantId, sessionId)
    const keys: string[] = []
    for (const [key, entry] of this.entries.entries()) {
      if (entry.tenantId === tenantId && entry.sessionId === sessionId) {
        keys.push(key)
      }
    }
    await Promise.all(keys.map(key => this.disconnectEntry(key)))
  }

  async disconnectAll(): Promise<void> {
    this.sessionEventSinks.clear()
    this.elicitationBroker.cancelAll()
    const keys = Array.from(this.entries.keys())
    await Promise.all(keys.map(key => this.disconnectEntry(key)))
  }
}

export const mcpSessionPool = new McpSessionPool()
