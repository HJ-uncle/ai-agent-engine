import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfiguredAgent, loadConfiguredAgents, loadProjectAgent, loadProjectAgents } from '../project-agents.js'

let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.resolve('.e2e-tmp', 'project-agents-'))
  fs.mkdirSync(path.join(root, '.ae', 'agents'), { recursive: true })
  vi.stubEnv('AETHER_PROJECT_CONFIG_MODE', 'trusted')
})
afterEach(() => {
  vi.unstubAllEnvs()
  const relative = path.relative(path.resolve('.e2e-tmp'), root)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Unsafe fixture: ${root}`)
  fs.rmSync(root, { recursive: true, force: true })
})

describe('project agent templates', () => {
  it('loads read-only project templates with stable project IDs', () => {
    const file = path.join(root, '.ae', 'agents', 'researcher.json')
    fs.writeFileSync(file, JSON.stringify({ name: '项目调研', description: 'Read only', systemPrompt: 'Read carefully', developerInstructions: 'Use evidence.', reasoningEffort: 'medium', allowedTools: ['read_file'] }), 'utf8')
    const result = loadProjectAgents({ workspaceRoot: root })
    expect(result.agents).toMatchObject([{ id: 'project:researcher', tenantId: 'project', name: '项目调研', readOnly: true, developerInstructions: 'Use evidence.', reasoningEffort: 'medium', allowedTools: ['read_file'] }])
    expect(result.sources).toEqual([{ file, scope: 'project', id: 'project:researcher', valid: true }])
    expect(loadProjectAgent(root, 'project:researcher')?.systemPrompt).toBe('Read carefully')

    fs.writeFileSync(path.join(root, '.ae', 'agents', 'executor.json'), JSON.stringify({ name: 'Executor', readOnly: false, allowedTools: ['write_file'] }), 'utf8')
    expect(loadProjectAgent(root, 'project:executor')?.readOnly).toBe(false)
  })

  it('layers user templates before trusted project templates and preserves the source IDs', () => {
    const globalDir = path.join(root, 'global')
    fs.mkdirSync(path.join(globalDir, 'agents'), { recursive: true })
    fs.writeFileSync(path.join(globalDir, 'agents', 'writer.json'), JSON.stringify({ name: 'User writer', model: 'user-model' }), 'utf8')
    fs.writeFileSync(path.join(root, '.ae', 'agents', 'reviewer.json'), JSON.stringify({ name: 'Project reviewer', readOnly: true }), 'utf8')
    const result = loadConfiguredAgents({ workspaceRoot: root, globalDir })
    expect(result.userDirectory).toBe(path.join(globalDir, 'agents'))
    expect(result.agents.map(agent => agent.id)).toEqual(['user:writer', 'project:reviewer'])
    expect(result.sources.map(source => source.scope)).toEqual(['user', 'project'])
    expect(loadConfiguredAgent(root, 'user:writer', { globalDir })?.model).toBe('user-model')
  })

  it('does not load project templates when project config is not trusted', () => {
    fs.writeFileSync(path.join(root, '.ae', 'agents', 'executor.json'), JSON.stringify({ name: 'Executor' }), 'utf8')
    expect(loadProjectAgents({ workspaceRoot: root, projectConfigMode: 'instructions-only' }).agents).toEqual([])
    expect(loadProjectAgent(root, 'project:executor', 'disabled')).toBeUndefined()
  })
})
