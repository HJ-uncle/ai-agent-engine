import Fastify, { type FastifyInstance } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configRoutes } from '../config.js'
import { workspaceManager } from '../../../../workspace/index.js'

let app: FastifyInstance
let root: string

beforeEach(async () => {
  root = fs.mkdtempSync(path.resolve('.e2e-tmp', 'config-route-'))
  fs.mkdirSync(path.join(root, '.ae'), { recursive: true })
  fs.mkdirSync(path.join(root, 'workspace-b'), { recursive: true })
  fs.mkdirSync(path.join(root, 'workspace-b', '.ae'), { recursive: true })
  fs.writeFileSync(path.join(root, '.ae', 'AE.md'), 'project contract instructions\n', 'utf8')
  vi.stubEnv('WORKSPACE_ROOT', root)
  vi.stubEnv('AETHER_GLOBAL_DIR', path.join(root, 'global'))
  vi.stubEnv('AETHER_RUNTIME_PROFILE', 'cli-lite')
  vi.stubEnv('AETHER_MODEL_STORE', 'file')
  vi.stubEnv('AETHER_CONFIG_STORE', 'file')
  vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  vi.stubEnv('AETHER_SQLITE_MODE', 'memory')
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'coordination-only')
  vi.stubEnv('AETHER_PROJECT_CONFIG_MODE', 'trusted')
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId: 'default' } }) })
  await app.register(configRoutes, { prefix: '/api/v1' })
})

afterEach(async () => {
  await app.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  const relative = path.relative(path.resolve('.e2e-tmp'), root)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Unsafe fixture: ${root}`)
  fs.rmSync(root, { recursive: true, force: true })
})

describe('GET /config', () => {
  it('returns the full safe contract and instruction provenance to an authenticated client', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/config' })
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.launchContract).toMatchObject({
      profile: 'cli-lite',
      projectConfigMode: 'trusted',
      storage: { globalDir: path.join(root, 'global') },
      features: { modelStore: 'file', configStore: 'file', historyBackend: 'jsonl' },
    })
    expect(data.instructions).toMatchObject({
      truncated: false,
      sources: [expect.objectContaining({ file: path.join(root, '.ae', 'AE.md'), scope: 'project' })],
    })
    expect(data.instructions).not.toHaveProperty('text')
    expect(data.effective.environment.defaultSecurityMode).toBeTypeOf('string')
    expect(data.effective.environment.diagnostics).toEqual(expect.any(Array))
    expect(data.effective.environment).toMatchObject({ subagentEnabled: true })
    expect(data.effective.environment).not.toHaveProperty('subagentConcurrency')
    expect(data.effective.environment.fields.AETHER_WORKSPACE_RUNTIME).toMatchObject({
      phase: 'startup',
      mergePolicy: 'restrict',
      requirementKind: expect.any(String),
    })
    expect(data.launchContract.sources.workspaceImage).toMatchObject({ source: 'default' })
  })


  it('reports configuration drift without exposing file values or secrets', async () => {
    fs.mkdirSync(path.join(root, 'global', 'profiles'), { recursive: true })
    fs.writeFileSync(path.join(root, 'global', 'aether.json'), JSON.stringify({
      typoModel: 'do-not-return-this-value',
      env: { UNKNOWN_FILE_ENV: 'do-not-return-this-secret' },
    }), 'utf8')
    vi.stubEnv('AETHER_CONFIG_PROFILE', 'team')
    fs.writeFileSync(path.join(root, 'global', 'profiles', 'team.json'), '{ invalid json', 'utf8')
    fs.writeFileSync(path.join(root, '.ae', 'aether.json'), JSON.stringify({
      sqliteSchema: 'full',
      env: { OPENAI_API_KEY: 'do-not-return-this-secret' },
    }), 'utf8')

    const response = await app.inject({ method: 'GET', url: '/api/v1/config' })
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    const diagnostics = data.effective.environment.diagnostics
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: 'user', kind: 'unknown-key', key: 'typoModel' }),
      expect.objectContaining({ scope: 'user', kind: 'unknown-env-key', key: 'env.UNKNOWN_FILE_ENV' }),
      expect.objectContaining({ scope: 'profile', kind: 'invalid-json' }),
      expect.objectContaining({ scope: 'project', kind: 'disallowed-key', key: 'sqliteSchema' }),
      expect.objectContaining({ scope: 'project', kind: 'disallowed-key', key: 'env.OPENAI_API_KEY' }),
    ]))
    expect(JSON.stringify(data)).not.toContain('do-not-return-this')
  })

  it('only includes instruction text when explicitly requested', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/config?includeInstructions=true' })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.instructions.text).toContain('project contract instructions')
  })

  it('resolves a remote contract from the session workspace binding', async () => {
    const selected = path.join(root, 'workspace-b')
    fs.writeFileSync(path.join(selected, '.ae', 'AE.md'), 'workspace B instructions\n', 'utf8')
    const snapshot = { root: selected, epoch: '11111111-1111-4111-8111-111111111111' }
    vi.spyOn(workspaceManager, 'bindingReadGuard').mockReturnValue({
      snapshot,
      assertCurrent: () => undefined,
    })
    vi.spyOn(workspaceManager, 'getBoundDirectory').mockReturnValue(selected)

    const response = await app.inject({ method: 'GET', url: '/api/v1/config?sessionId=session-b&includeInstructions=true' })
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.workspace).toMatchObject({
      scope: 'session',
      sessionId: 'session-b',
      workspaceRoot: selected,
      bindingEpoch: snapshot.epoch,
      bound: true,
    })
    expect(data.launchContract.workspaceRoot).toBe(selected)
    expect(data.instructions.text).toContain('workspace B instructions')
    expect(data.instructions.text).not.toContain('project contract instructions')
    expect(workspaceManager.bindingReadGuard).toHaveBeenCalledWith({ tenantId: 'default', sessionId: 'session-b' })
  })
  it('publishes one schema and recomputes MCP, Skills and project Agents after a session switch', async () => {
    const workspaceA = root
    const workspaceB = path.join(root, 'workspace-b')
    for (const [workspace, id, label] of [[workspaceA, 'a-mcp', 'A'], [workspaceB, 'b-mcp', 'B']] as const) {
      fs.mkdirSync(path.join(workspace, '.ae', 'agents'), { recursive: true })
      fs.mkdirSync(path.join(workspace, '.ae', 'skills', `skill-${label.toLowerCase()}`), { recursive: true })
      fs.writeFileSync(path.join(workspace, '.ae', 'mcp.json'), JSON.stringify({ mcpServers: {
        [id]: { type: 'http', url: `https://example.invalid/${label.toLowerCase()}` },
      }}), 'utf8')
      fs.writeFileSync(path.join(workspace, '.ae', 'agents', `reviewer-${label.toLowerCase()}.json`), JSON.stringify({
        name: `reviewer-${label.toLowerCase()}`,
        developerInstructions: `instructions-${label}`,
        readOnly: true,
      }), 'utf8')
      fs.writeFileSync(path.join(workspace, '.ae', 'skills', `skill-${label.toLowerCase()}`, 'SKILL.md'), `---\nname: skill-${label.toLowerCase()}\ndescription: Skill ${label}\n---\n# ${label}\n`, 'utf8')
    }

    let selected = workspaceA
    const bindingReadGuard = vi.spyOn(workspaceManager, 'bindingReadGuard').mockImplementation(() => ({
      snapshot: { root: selected, epoch: selected === workspaceA ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222' },
      assertCurrent: () => undefined,
    }))
    vi.spyOn(workspaceManager, 'getBoundDirectory').mockImplementation(() => selected)

    const schema = await app.inject({ method: 'GET', url: '/api/v1/config/schema' })
    expect(schema.statusCode).toBe(200)
    expect(schema.json()).toMatchObject({ $id: 'aether://config-contract/v1', required: expect.arrayContaining(['contract', 'resources']) })
    expect(schema.json().properties.effective.properties.environment.required).toEqual(expect.arrayContaining(['diagnostics']))

    const read = async () => (await app.inject({ method: 'GET', url: '/api/v1/config?sessionId=session-parity' })).json().data
    const first = await read()
    expect(first.contract).toMatchObject({ id: 'aether.engine.config', version: 1 })
    expect(first.resources.mcp.servers).toEqual([expect.objectContaining({ id: 'a-mcp', scope: 'project' })])
    expect(first.resources.skills.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'skill-a', scope: 'project' })]))
    expect(first.agents.items).toEqual([expect.objectContaining({ id: 'project:reviewer-a', readOnly: true })])

    selected = workspaceB
    const second = await read()
    expect(second.workspace.workspaceRoot).toBe(workspaceB)
    expect(second.resources.mcp.servers).toEqual([expect.objectContaining({ id: 'b-mcp', scope: 'project' })])
    expect(second.resources.mcp.servers).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'a-mcp' })]))
    expect(second.resources.skills.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'skill-b', scope: 'project' })]))
    expect(second.resources.skills.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'skill-a' })]))
    expect(second.agents.items).toEqual([expect.objectContaining({ id: 'project:reviewer-b', readOnly: true })])
    expect(bindingReadGuard).toHaveBeenCalledTimes(2)
  })
})
