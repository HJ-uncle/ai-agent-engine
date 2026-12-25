// Real Fastify routes and header parsing; factory/agent storage are isolated to avoid MCP discovery or database writes.
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RegistryFactoryOptions } from '../../../../tools/registry-factory.js'
import { toolRoutes } from '../tools.js'
import { getRequestToolProfile } from '../../tool-profile.js'

const fixtures = vi.hoisted(() => ({ factory: vi.fn(), getAgent: vi.fn(), projectDirectory: vi.fn() }))
vi.mock('../../../../workspace/index.js', () => ({ workspaceManager: { resolveProjectDirectory: fixtures.projectDirectory } }))
vi.mock('../../../../tools/registry-factory.js', () => ({ createToolRegistry: fixtures.factory }))
vi.mock('../../../../core/agent-management.js', () => ({ recommendedAgentTools: async () => ['read_file', 'list_skills'] }))
vi.mock('../../../../skills/index.js', () => ({ skillsRegistry: { getSkills: () => [] } }))
vi.mock('../../../../plugins/catalogue.js', () => ({ pluginCatalogue: async () => [], pluginToolDefinitions: async () => [] }))
vi.mock('../../../../storage/agent/index.js', () => ({
  SQLiteAgentStore: class { getById(...args: unknown[]) { return fixtures.getAgent(...args) } },
}))

let app: FastifyInstance
beforeEach(async () => {
  fixtures.factory.mockReset()
  fixtures.projectDirectory.mockReset().mockImplementation((_tenantId: string, root: string) => root)
  fixtures.getAgent.mockReset().mockResolvedValue(null)
  fixtures.factory.mockImplementation(async (options: RegistryFactoryOptions) => {
    const names = ['read_file', 'agent_list', 'list_skills'].filter(name => !options.allowedTools || options.allowedTools.includes(name))
    return { registry: { list: () => names.map((name) => ({ name, description: name, parameters: { type: 'object' }, source: name === 'list_skills' ? 'skill' : undefined })) }, externalSkills: [], toolCategories: {} }
  })
  app = Fastify()
  await app.register(toolRoutes)
})
afterEach(async () => { await app.close() })

describe.each(['/tools', '/system-tools'])('%s tool-profile routing', (endpoint) => {
  it('preserves MCP provenance and output schema instead of labeling it builtin', async () => {
    const outputSchema = { type: 'object', properties: { rows: { type: 'array', items: { type: 'string' } } } }
    fixtures.factory.mockResolvedValueOnce({ registry: { list: () => [{ name: 'mcp_docs_read', source: 'mcp', description: 'read rows', parameters: { type: 'object' }, outputSchema }] } })
    const response = await app.inject({ method: 'GET', url: endpoint })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toEqual([expect.objectContaining({ name: 'mcp_docs_read', source: 'mcp', outputSchema })])
  })

  it('keeps headerless clients in general even when the query asks for code', async () => {
    const response = await app.inject({ method: 'GET', url: `${endpoint}?toolProfile=code` })
    expect(response.statusCode).toBe(200)
    expect(fixtures.factory).toHaveBeenCalledWith({ toolProfile: 'general', allowedTools: null, allowedSkills: null, allowedMcpServers: null, workspaceRoot: undefined, toolExposure: 'catalogue' })
    expect(response.json().data.map((tool: { name: string }) => tool.name)).toContain('agent_list')
  })

  it.each(['general', 'code', 'unknown', 'CODE', 'code,general'])('ignores legacy header %s for catalogue discovery', async profile => {
    const response = await app.inject({ method: 'GET', url: endpoint, headers: { 'X-Aether-Tool-Profile': profile } })
    expect(response.statusCode).toBe(200)
    expect(fixtures.factory).toHaveBeenCalledWith({ toolProfile: 'general', allowedTools: null, allowedSkills: null, allowedMcpServers: null, workspaceRoot: undefined, toolExposure: 'catalogue' })
    expect(fixtures.getAgent).not.toHaveBeenCalled()
    expect(response.json().data.map((tool: { name: string }) => tool.name)).toEqual(
      endpoint === '/tools' ? ['read_file', 'agent_list', 'list_skills'] : ['read_file', 'agent_list'])
  })

  it('honors the stored Agent ceiling regardless of legacy header, query and stored profile fields', async () => {
    fixtures.getAgent.mockResolvedValue({ allowedTools: ['read_file'], skills: ['fixture-skill'], mcpServers: ['project-mcp'], toolProfile: 'code' })
    const response = await app.inject({ method: 'GET', url: `${endpoint}?agentId=fixture&toolProfile=code&profile=code`, headers: { 'x-aether-tool-profile': 'code' } })
    expect(response.statusCode).toBe(200)
    expect(fixtures.getAgent).toHaveBeenCalledWith('fixture', 'default')
    expect(fixtures.factory).toHaveBeenCalledWith({ toolProfile: 'general', allowedTools: ['read_file'], allowedSkills: ['fixture-skill'], allowedMcpServers: ['project-mcp'], workspaceRoot: undefined })
    expect(response.json().data.map((tool: { name: string }) => tool.name)).toEqual(['read_file'])
  })

  it('marks optional entries without removing them from the configuration catalogue', async () => {
    const response = await app.inject({ method: 'GET', url: endpoint })
    expect(response.json().data).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'read_file', defaultEnabled: true }),
      expect.objectContaining({ name: 'agent_list', defaultEnabled: false }),
    ]))
    expect(fixtures.factory).toHaveBeenLastCalledWith(expect.objectContaining({ toolExposure: 'catalogue' }))
  })

  it('uses execution selection for a stored Agent even when a query asks for catalogue exposure', async () => {
    fixtures.getAgent.mockResolvedValue({ allowedTools: ['agent_list'], skills: [], mcpServers: [] })
    await app.inject({ method: 'GET', url: `${endpoint}?agentId=fixture&toolExposure=catalogue` })
    expect(fixtures.factory).toHaveBeenLastCalledWith({ toolProfile: 'general', allowedTools: ['agent_list'], allowedSkills: [], allowedMcpServers: [], workspaceRoot: undefined })
  })
  it('authorizes the requested project directory and passes its canonical root without changing profile', async () => {
    fixtures.projectDirectory.mockReturnValue('/canonical/project')
    fixtures.getAgent.mockResolvedValue({ allowedTools: ['read_file'], skills: [], mcpServers: ['selected-server'] })
    const response = await app.inject({ method: 'GET', url: `${endpoint}?agentId=fixture&path=${encodeURIComponent('/selected/project')}`, headers: { 'x-aether-tool-profile': 'general' } })
    expect(response.statusCode).toBe(200)
    expect(fixtures.projectDirectory).toHaveBeenCalledWith('default', '/selected/project', false)
    expect(fixtures.factory).toHaveBeenCalledWith({ toolProfile: 'general', allowedTools: ['read_file'], allowedSkills: [], allowedMcpServers: ['selected-server'], workspaceRoot: '/canonical/project' })
    expect(fixtures.getAgent).toHaveBeenCalledWith('fixture', 'default')
  })

  it('rejects a disallowed directory before reading Agents or discovering MCP tools', async () => {
    fixtures.projectDirectory.mockImplementation(() => { throw new Error('workspaceRoot belongs to another tenant') })
    const response = await app.inject(`${endpoint}?agentId=fixture&path=${encodeURIComponent('/another/tenant')}`)
    expect(response.statusCode).toBe(403)
    expect(response.json().message).toContain('another tenant')
    expect(fixtures.getAgent).not.toHaveBeenCalled()
    expect(fixtures.factory).not.toHaveBeenCalled()
  })

  it('rejects malformed directory queries before authorization or discovery', async () => {
    const response = await app.inject(`${endpoint}?path=bad%00directory`)
    expect(response.statusCode).toBe(400)
    expect(fixtures.projectDirectory).not.toHaveBeenCalled()
    expect(fixtures.factory).not.toHaveBeenCalled()
  })

})

describe('unified request profile', () => {
  it('does not select tools from body, query or repeated header values', () => {
    const request = { body: { toolProfile: 'code', profile: 'code' }, query: { toolProfile: 'code' } }
    for (const headers of [{}, { 'x-aether-tool-profile': 'code' }, { 'x-aether-tool-profile': ['code', 'general'] }]) {
      expect(getRequestToolProfile({ ...request, headers })).toBe('general')
    }
  })
})
