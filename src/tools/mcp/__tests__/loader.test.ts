import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Tool } from '../../../core/agent-context/index.js'
import { logger } from '../../../observability/index.js'
import { ToolRegistry } from '../../../core/tool-registry/registry.js'
import { loadToolsTool } from '../../model-tool-loading.js'
import { registerMCPTools, resolveMcpEagerLimit } from '../loader.js'
import { McpSessionPool } from '../session-pool.js'

const { listServers, toTools } = vi.hoisted(() => ({ listServers: vi.fn(), toTools: vi.fn() }))
vi.mock('../../../storage/mcp/mcp-config.js', () => ({ listServers }))
vi.mock('../client.js', () => ({
  HTTPMCPClient: class {
    constructor(private readonly config: { id: string }) {}
    toTools() { return toTools(this.config.id) }
    async disconnect() {}
  },
}))

const server = { id: 'fixture', name: 'Fixture', enabled: true, transportType: 'http', url: 'http://fixture.invalid' } as const

function makeTools(count: number, serverId = 'fixture'): Tool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `mcp_${serverId}_tool_${index}`,
    description: `Fixture tool ${index}`,
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    source: `mcp:${serverId}`,
    execute: vi.fn(async () => ({ success: true, output: 'fixture' })),
  }))
}

describe('MCP model tool loading', () => {
  let pool: McpSessionPool

  beforeEach(() => {
    pool = new McpSessionPool()
    listServers.mockReset().mockReturnValue([])
    toTools.mockReset()
  })

  afterEach(async () => {
    await pool.disconnectAll()
    vi.unstubAllEnvs()
  })

  it('resolves eager limit with priority server.toolLoading > AETHER_MCP_TOOL_LOADING > on-demand', () => {
    vi.stubEnv('AETHER_MCP_TOOL_LOADING', '')
    expect(resolveMcpEagerLimit()).toBe(0)
    expect(resolveMcpEagerLimit('on-demand')).toBe(0)
    expect(resolveMcpEagerLimit('eager')).toBe(Number.POSITIVE_INFINITY)

    vi.stubEnv('AETHER_MCP_TOOL_LOADING', 'auto')
    expect(resolveMcpEagerLimit()).toBe(8)
    expect(resolveMcpEagerLimit('on-demand')).toBe(0)
    expect(resolveMcpEagerLimit('eager')).toBe(Number.POSITIVE_INFINITY)

    vi.stubEnv('AETHER_MCP_TOOL_LOADING', 'eager')
    expect(resolveMcpEagerLimit()).toBe(Number.POSITIVE_INFINITY)
    expect(resolveMcpEagerLimit('on-demand')).toBe(0)

    vi.stubEnv('AETHER_MCP_TOOL_LOADING', 'invalid-value')
    expect(resolveMcpEagerLimit()).toBe(0)
  })

  it('defers all tools from multiple small MCP servers by default (on-demand, zero first-turn schema leak)', async () => {
    const servers = [
      { ...server, id: 'alpha', name: 'Alpha' },
      { ...server, id: 'beta', name: 'Beta' },
      { ...server, id: 'gamma', name: 'Gamma' },
    ]
    const toolsByServer: Record<string, Tool[]> = {
      alpha: makeTools(2, 'alpha'),
      beta: makeTools(3, 'beta'),
      gamma: makeTools(1, 'gamma'),
    }
    const registry = new ToolRegistry()
    registry.register(loadToolsTool)
    listServers.mockReturnValue(servers)
    toTools.mockImplementation((id: string) => Promise.resolve(toolsByServer[id] ?? []))

    const registered = await registerMCPTools(registry, undefined, undefined, undefined, undefined, undefined, undefined, { pool })
    expect(registered).toHaveLength(6)
    expect(registry.modelToolLoadingCandidates().sort()).toEqual(registered.slice().sort())

    const firstTurn = registry.listForRequest()
    expect(firstTurn.map(tool => tool.name)).toEqual(['load_tools'])
    const desc = firstTurn[0].description
    expect(desc).toContain('MCP [alpha] (load all: "mcp:alpha"): mcp_alpha_tool_0, mcp_alpha_tool_1')
    expect(desc).toContain('MCP [beta] (load all: "mcp:beta"): mcp_beta_tool_0, mcp_beta_tool_1, mcp_beta_tool_2')
    expect(desc).toContain('MCP [gamma] (load all: "mcp:gamma"): mcp_gamma_tool_0')
  })

  it('exposes explicit eager servers on the first turn while honoring per-server overrides', async () => {
    vi.stubEnv('AETHER_MCP_TOOL_LOADING', 'on-demand')
    const eagerTools = makeTools(10, 'eager_srv')
    const lazyTools = makeTools(2, 'lazy_srv')
    const registry = new ToolRegistry()
    registry.register(loadToolsTool)
    listServers.mockReturnValue([
      { ...server, id: 'eager_srv', name: 'Eager', toolLoading: 'eager' as const },
      { ...server, id: 'lazy_srv', name: 'Lazy' },
    ])
    toTools.mockImplementation((id: string) => Promise.resolve(id === 'eager_srv' ? eagerTools : lazyTools))

    await registerMCPTools(registry, undefined, undefined, undefined, undefined, undefined, undefined, { pool })
    expect(registry.modelToolLoadingCandidates().sort()).toEqual(lazyTools.map(t => t.name).sort())

    const firstTurn = registry.listForRequest()
    expect(firstTurn.map(t => t.name)).toEqual(['load_tools', ...eagerTools.map(t => t.name)])
    expect(firstTurn[0].description).toContain('MCP [eager_srv]:')
    expect(firstTurn[0].description).not.toContain('load all: "mcp:eager_srv"')
    expect(firstTurn[0].description).toContain('MCP [lazy_srv] (load all: "mcp:lazy_srv"):')
  })

  it.each(['local', 'inline'] as const)('defers a larger %s service and loads only the requested schema', async (origin) => {
    const tools = makeTools(9)
    const names = tools.map(tool => tool.name)
    const registry = new ToolRegistry()
    if (origin === 'local') listServers.mockReturnValue([server])
    toTools.mockResolvedValue(tools)

    expect(await registerMCPTools(registry, undefined, origin === 'inline' ? [server] : undefined, undefined, undefined, undefined, undefined, { pool })).toEqual(names)
    expect(registry.list().map(tool => tool.name)).toEqual(names)
    expect(registry.modelToolLoadingCandidates()).toEqual(names)
    registry.register(loadToolsTool)

    const [loader, ...otherTools] = registry.listForRequest()
    expect(loader.name).toBe('load_tools')
    expect(otherTools).toEqual([])
    for (const name of names) expect(loader.description).toContain(name)

    const ctx: AgentContext = {
      tools: registry,
      tenantId: 'test',
      sessionId: 'mcp-loader',
      workspaceDir: '.',
      logger,
      history: {
        append: vi.fn(), getHistory: vi.fn(), getFullHistory: vi.fn(), clear: vi.fn(), summarize: vi.fn(),
        deleteMessage: vi.fn(), updateMessageContent: vi.fn(), deleteMessagesAfterId: vi.fn(),
        deleteByConversationId: vi.fn(), getMessageById: vi.fn(), getByConversationId: vi.fn(),
        listSessions: vi.fn(), getSessionUsage: vi.fn(), getTokenCount: vi.fn(), getRawTokenCount: vi.fn(),
        compress: vi.fn(), microCompactToolResults: vi.fn(),
      },
    }
    const receipt = await loadToolsTool.execute({ names: [names[0]] }, ctx)
    expect(receipt.success).toBe(true)
    expect(JSON.parse(receipt.output as string)).toMatchObject({ loaded: [names[0]] })
    const exposed = registry.listForRequest().filter(tool => tool.name !== 'load_tools')
    expect(exposed).toEqual([expect.objectContaining({ name: names[0], description: tools[0].description, parameters: tools[0].parameters })])
    expect(tools[0].execute).not.toHaveBeenCalled()
  })

  it('keeps a service eager under AETHER_MCP_TOOL_LOADING=auto when disabled and out-of-scope tools bring it down to the threshold', async () => {
    vi.stubEnv('AETHER_MCP_TOOL_LOADING', 'auto')
    const tools = makeTools(10)
    const registry = new ToolRegistry()
    listServers.mockReturnValue([{ ...server, disabledTools: ['tool_8'] }])
    toTools.mockResolvedValue(tools)
    registry.register(loadToolsTool)

    const eagerNames = tools.slice(0, 8).map(tool => tool.name)
    expect(await registerMCPTools(registry, name => name !== tools[9].name, undefined, undefined, undefined, undefined, undefined, { pool })).toEqual(eagerNames)
    expect(registry.modelToolLoadingCandidates()).toEqual([])
    expect(registry.listForRequest().map(tool => tool.name)).toEqual(['load_tools', ...eagerNames])
    for (const tool of tools.slice(8)) {
      expect(registry.has(tool.name)).toBe(false)
      expect(registry.listForRequest()[0].description).not.toContain(tool.name)
    }
  })

  it('keeps all schemas visible if no trusted loader is installed', async () => {
    const tools = makeTools(9)
    const registry = new ToolRegistry()
    toTools.mockResolvedValue(tools)

    await registerMCPTools(registry, undefined, [server], undefined, undefined, undefined, undefined, { pool })
    expect(registry.listForRequest().map(tool => tool.name)).toEqual(tools.map(tool => tool.name))
  })
})
