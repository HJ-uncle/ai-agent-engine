/** Covers canonical project config writes, non-destructive legacy reads and explicit/global isolation. */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getProjectAetherDir, getUserAetherDir, loadAetherConfig } from '../aether-config.js'
import { getProjectContextBlock } from '../project-context.js'
import { loadProjectInstructions } from '../project-instructions.js'
import { createServer, deleteServer, exportConfigDocument, importConfigDocument, listServers, updateServer } from '../../storage/mcp/mcp-config.js'

const fixtureRoot = path.resolve('.e2e-tmp', 'project-config-storage')
let fixture: string
let project: string
let globalDir: string

function write(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
}
function projectFile(...parts: string[]): string { return path.join(project, ...parts) }
function server(name: string) {
  return { name, description: '', enabled: true, transportType: 'http' as const, url: 'https://example.invalid/mcp', isBuiltIn: false }
}
function readCanonical(): { mcpServers: Record<string, { description: string; name: string }> } {
  return JSON.parse(fs.readFileSync(projectFile('.ae', 'mcp.json'), 'utf8'))
}

beforeEach(() => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'case-'))
  project = path.join(fixture, 'project')
  globalDir = path.join(fixture, 'global')
  fs.mkdirSync(project, { recursive: true })
  vi.stubEnv('MCP_CONFIG_PATH', '')
  vi.stubEnv('AETHER_GLOBAL_DIR', globalDir)
  vi.spyOn(process, 'cwd').mockReturnValue(project)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  const resolved = path.resolve(fixture)
  if (path.dirname(resolved) !== fixtureRoot || !path.basename(resolved).startsWith('case-')) throw new Error('Unsafe config fixture cleanup')
  fs.rmSync(resolved, { recursive: true, force: true })
})

describe('project MCP storage', () => {
  it('creates only .ae/mcp.json and keeps global entries out of project writes', () => {
    write(path.join(globalDir, 'mcp.json'), { mcpServers: { shared: server('Shared') } })
    createServer({ id: 'local', ...server('Local') }, project)
    expect(Object.keys(readCanonical().mcpServers)).toEqual(['local'])
    expect(listServers(project).map(item => item.id).sort()).toEqual(['local', 'shared'])
    expect(fs.readdirSync(project)).toEqual(['.ae'])
  })

  it.each([['.aether', 'mcp.json'], ['mcp.config.json']])('reads %j without writes and carries its entries into the first canonical edit', (...parts) => {
    const legacy = projectFile(...parts)
    write(legacy, { mcpServers: { first: server('First'), keep: server('Keep') } })
    const before = fs.readFileSync(legacy, 'utf8')
    expect(listServers(project).map(item => item.id)).toEqual(['first', 'keep'])
    expect(fs.existsSync(projectFile('.ae'))).toBe(false)
    expect(updateServer('first', { description: 'edited' }, project)?.description).toBe('edited')
    expect(readCanonical().mcpServers).toMatchObject({ first: { description: 'edited' }, keep: { name: 'Keep' } })
    expect(fs.readFileSync(legacy, 'utf8')).toBe(before)
    expect(deleteServer('first', 'project', project)).toBe(true)
    expect(deleteServer('keep', 'project', project)).toBe(true)
    expect(readCanonical().mcpServers).toEqual({})
    expect(listServers(project)).toEqual([])
    expect(exportConfigDocument(project, 'project')).toEqual({ mcpServers: {} })
  })

  it('prefers canonical config to both legacy locations without reviving removed records', () => {
    write(projectFile('mcp.config.json'), { mcpServers: { root: server('Root') } })
    write(projectFile('.aether', 'mcp.json'), { mcpServers: { old: server('Old') } })
    expect(listServers(project).map(item => item.id)).toEqual(['old'])
    write(projectFile('.ae', 'mcp.json'), { mcpServers: { fresh: server('Fresh') } })
    expect(listServers(project).map(item => item.id)).toEqual(['fresh'])
    deleteServer('fresh', 'project', project)
    expect(listServers(project)).toEqual([])
  })

  it('imports into canonical config while preserving other legacy entries', () => {
    write(projectFile('.aether', 'mcp.json'), { mcpServers: { keep: server('Keep') } })
    importConfigDocument({ mcpServers: { added: { type: 'http', url: 'https://example.invalid/new' } } }, 'project', project)
    expect(Object.keys(readCanonical().mcpServers).sort()).toEqual(['added', 'keep'])
  })

  it('preserves explicit MCP_CONFIG_PATH single-file behavior and global scope', () => {
    const explicit = path.join(fixture, 'deployment', 'mcp.json')
    vi.stubEnv('MCP_CONFIG_PATH', explicit)
    write(path.join(globalDir, 'mcp.json'), { mcpServers: { shared: server('Shared') } })
    write(projectFile('.ae', 'mcp.json'), { mcpServers: { ignored: server('Ignored') } })
    createServer({ id: 'explicit', ...server('Explicit') }, project)
    expect(listServers(project).map(item => item.id)).toEqual(['explicit'])
    expect(JSON.parse(fs.readFileSync(explicit, 'utf8')).mcpServers.explicit.name).toBe('Explicit')
    expect(Object.keys(readCanonical().mcpServers)).toEqual(['ignored'])
    updateServer('shared', { description: 'global edit' }, project, 'global')
    expect(JSON.parse(fs.readFileSync(path.join(globalDir, 'mcp.json'), 'utf8')).mcpServers.shared.description).toBe('global edit')
    expect(JSON.parse(fs.readFileSync(explicit, 'utf8')).mcpServers.shared).toBeUndefined()
  })
})

describe('project settings and context reads', () => {
  it('uses ~/.aether as the canonical default user configuration root', () => {
    const original = process.env.AETHER_GLOBAL_DIR
    delete process.env.AETHER_GLOBAL_DIR
    try {
      expect(getUserAetherDir()).toBe(path.join(os.homedir(), '.aether'))
    } finally {
      if (original === undefined) delete process.env.AETHER_GLOBAL_DIR
      else process.env.AETHER_GLOBAL_DIR = original
    }
  })
  it('loads legacy settings until canonical exists and merges only the selected project file with global', () => {
    write(path.join(globalDir, 'aether.json'), { agent: { maxIterations: 7, tokenBudget: 100 } })
    const legacy = projectFile('.aether', 'aether.json')
    write(legacy, { agent: { tokenBudget: 200 }, osmMode: 'balanced' })
    expect(loadAetherConfig()).toEqual({ agent: { maxIterations: 7, tokenBudget: 200 }, osmMode: 'balanced' })
    expect(getProjectAetherDir()).toBe(projectFile('.ae'))
    expect(fs.existsSync(projectFile('.ae'))).toBe(false)
    write(projectFile('.ae', 'aether.json'), { agent: { tokenBudget: 300 } })
    expect(loadAetherConfig()).toEqual({ agent: { maxIterations: 7, tokenBudget: 300 } })
    write(projectFile('.ae', 'aether.json'), {})
    expect(loadAetherConfig()).toEqual({ agent: { maxIterations: 7, tokenBudget: 100 } })
    expect(JSON.parse(fs.readFileSync(legacy, 'utf8')).osmMode).toBe('balanced')
  })

  it('does not let user config redirect the process roots or trust boundary', () => {
    write(path.join(globalDir, 'aether.json'), {
      env: { AETHER_GLOBAL_DIR: 'C:\\wrong', WORKSPACE_ROOT: 'C:\\wrong-workspace', ENCRYPTION_KEY: 'not-a-config-secret', TOKEN_BUDGET: '123' },
    })
    expect(loadAetherConfig(project, globalDir)).toEqual({ env: { TOKEN_BUDGET: '123' } })
  })

  it('keeps project config inside the workspace trust boundary', () => {
    write(path.join(globalDir, 'aether.json'), { agent: { tokenBudget: 100 }, defaultSecurityMode: 'safe' })
    write(projectFile('.ae', 'aether.json'), {
      agent: { tokenBudget: 200 },
      osmMode: 'balanced',
      env: { TOKEN_BUDGET: '300', AETHER_GLOBAL_DIR: 'C:\\operator', ENCRYPTION_KEY: 'project-secret' },
      defaultSecurityMode: 'full-access',
      skillsPath: 'C:\\outside',
      configProfile: 'untrusted-profile',
      sqliteSchema: 'full',
      projectConfigMode: 'disabled',
    })
    expect(loadAetherConfig(project, globalDir)).toEqual({
      agent: { tokenBudget: 200 },
      defaultSecurityMode: 'safe',
      osmMode: 'balanced',
    })
  })

  it('can load project instructions without loading project launch configuration', () => {
    vi.stubEnv('AETHER_PROJECT_CONFIG_MODE', 'instructions-only')
    write(path.join(globalDir, 'aether.json'), { agent: { tokenBudget: 100 } })
    write(projectFile('.ae', 'aether.json'), { agent: { tokenBudget: 200 } })
    write(projectFile('.ae', 'AE.md'), 'project-instructions')

    expect(loadAetherConfig(project, globalDir)).toEqual({ agent: { tokenBudget: 100 } })
    expect(getProjectContextBlock(project)).toContain('project-instructions')
  })

  it('keeps global and unmigrated project context, then prefers .ae without duplicates', () => {
    write(path.join(globalDir, 'AE.md'), 'global-marker')
    write(projectFile('.aether', 'AE.md'), 'legacy-marker')
    write(projectFile('AE.md'), 'root-marker')
    let block = getProjectContextBlock(project)
    expect(block).toContain('global-marker')
    expect(block).toContain('legacy-marker')
    expect(block).toContain('root-marker')
    expect(fs.existsSync(projectFile('.ae'))).toBe(false)
    write(projectFile('.ae', 'AE.md'), 'canonical-marker')
    block = getProjectContextBlock(project)
    expect(block).toContain('global-marker')
    expect(block).toContain('canonical-marker')
    expect(block).not.toContain('legacy-marker')
    expect(block).not.toContain('root-marker')
    write(projectFile('.ae', 'AE.md'), '')
    expect(getProjectContextBlock(project)).toContain('global-marker')
    expect(getProjectContextBlock(project)).not.toContain('legacy-marker')
    expect(fs.readFileSync(projectFile('AE.md'), 'utf8')).toBe('root-marker')
  })

  it('falls back to root AE.md when canonical .ae/AE.md exists but is blank', () => {
    write(projectFile('.ae', 'AE.md'), '  \n\t ')
    write(projectFile('AE.md'), 'root-fallback-marker')
    const blank = loadProjectInstructions({ projectRoot: project })
    expect(blank.sources.map(source => path.relative(project, source.file).replace(/\\/g, '/'))).toEqual(['AE.md'])
    expect(blank.text).toContain('root-fallback-marker')

    write(projectFile('.ae', 'AE.md'), 'canonical-marker')
    const canonical = loadProjectInstructions({ projectRoot: project })
    expect(canonical.sources.map(source => path.relative(project, source.file).replace(/\\/g, '/'))).toEqual(['.ae/AE.md'])
    expect(canonical.text).toContain('canonical-marker')
    expect(canonical.text).not.toContain('root-fallback-marker')
  })

  it('merges one instruction per directory from root to the selected subdirectory', () => {
    const nested = path.join(project, 'packages', 'api', 'src')
    fs.mkdirSync(nested, { recursive: true })
    write(path.join(project, 'AGENTS.md'), 'root-agents')
    write(path.join(project, 'packages', 'api', 'AGENTS.override.md'), 'api-override')
    write(path.join(nested, 'CLAUDE.md'), 'src-claude')
    const result = loadProjectInstructions({ projectRoot: project, workingDirectory: nested })
    expect(result.sources.map(source => path.basename(source.file))).toEqual(['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md'])
    expect(result.text.indexOf('root-agents')).toBeLessThan(result.text.indexOf('api-override'))
    expect(result.text.indexOf('api-override')).toBeLessThan(result.text.indexOf('src-claude'))
  })

  it('bounds instruction bytes and reports truncation without reading unbounded project text', () => {
    write(path.join(project, 'AE.md'), '0123456789')
    const result = loadProjectInstructions({ projectRoot: project, maxBytes: 4 })
    expect(result.truncated).toBe(true)
    expect(result.sources[0]).toMatchObject({ bytes: 4, truncated: true })
    expect(Buffer.byteLength(result.text, 'utf8')).toBeGreaterThan(0)
  })
})
