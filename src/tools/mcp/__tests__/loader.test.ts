import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Tool } from '../../../core/agent-context/index.js'
import { logger } from '../../../observability/index.js'
import { ToolRegistry } from '../../../core/tool-registry/registry.js'
import { loadToolsTool } from '../../model-tool-loading.js'
import { registerMCPTools } from '../loader.js'

const { listServers, toTools } = vi.hoisted(() => ({ listServers: vi.fn(), toTools: vi.fn() }))
vi.mock('../../../storage/mcp/mcp-config.js', () => ({ listServers }))
vi.mock('../client.js', () => ({
  HTTPMCPClient: class {
    constructor(private readonly config: { id: string }) {}
    toTools() { return toTools(this.config.id) }
  },
}))

const server = { id: 'fixture', name: 'Fixture', enabled: true, transportType: 'http', url: 'http://fixture.invalid' } as const

function makeTools(count: number): Tool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `mcp_fixture_tool_${index}`,
    description: `Fixture tool ${index}`,
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    source: 'mcp',
    execute: vi.fn(async () => ({ success: true, output: 'fixture' })),
  }))
}

describe('MCP model tool loading', () => {
  beforeEach(() => {
    listServers.mockReset().mockReturnValue([])
    toTools.mockReset()
  })

  it.each(['local', 'inline'] as const)('defers a larger %s service and loads only the requested schema', async (origin) => {
    const tools = makeTools(9)
    const names = tools.map(tool => tool.name)
    const registry = new ToolRegistry()
    if (origin === 'local') listServers.mockReturnValue([server])
    toTools.mockResolvedValue(tools)

    expect(await registerMCPTools(registry, undefined, origin === 'inline' ? [server] : undefined)).toEqual(names)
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

  it('keeps a service eager when disabled and out-of-scope tools bring it down to the threshold', async () => {
    const tools = makeTools(10)
    const registry = new ToolRegistry()
    listServers.mockReturnValue([{ ...server, disabledTools: ['tool_8'] }])
    toTools.mockResolvedValue(tools)
    registry.register(loadToolsTool)

    const eagerNames = tools.slice(0, 8).map(tool => tool.name)
    expect(await registerMCPTools(registry, name => name !== tools[9].name)).toEqual(eagerNames)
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

    await registerMCPTools(registry, undefined, [server])
    expect(registry.listForRequest().map(tool => tool.name)).toEqual(tools.map(tool => tool.name))
  })
})
