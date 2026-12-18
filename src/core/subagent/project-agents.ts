import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Agent } from '../../storage/agent/index.js'
import type { ProjectConfigMode } from '../runtime-profile.js'
import { normalizeReasoningEffort } from '../model-capabilities/overrides.js'

const MAX_FILE_BYTES = 128 * 1024
const MAX_FILES = 64

export interface ProjectAgentSource {
  file: string
  scope?: 'user' | 'project'
  id?: string
  valid: boolean
  warning?: string
}

export interface ProjectAgentResult {
  directory: string
  agents: Agent[]
  sources: ProjectAgentSource[]
}

function trustedMode(value: unknown): boolean {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : 'trusted'
  return mode === 'trusted'
}

function strings(value: unknown, max = 128): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= max).map(item => item.trim()))]
}

function projectAgentDirectory(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), '.ae', 'agents')
}

function userAgentDirectory(globalDir?: string): string {
  const root = globalDir?.trim()
    ? path.resolve(globalDir)
    : process.env.AETHER_GLOBAL_DIR?.trim()
      ? path.resolve(process.env.AETHER_GLOBAL_DIR)
      : path.join(os.homedir(), '.aether')
  return path.join(root, 'agents')
}

function agentIdFromFile(file: string, scope: 'user' | 'project'): string | undefined {
  const stem = path.basename(file, path.extname(file)).trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stem) ? `${scope}:${stem}` : undefined
}

function parseAgent(file: string, tenantId: string, scope: 'user' | 'project'): Agent {
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  const id = agentIdFromFile(file, scope)
  if (!id || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agent file must be an object named with a safe file stem')
  const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim() : id.slice(`${scope}:`.length)
  const temperature = value.temperature === undefined ? undefined : Number(value.temperature)
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) throw new Error('temperature must be between 0 and 2')
  const reasoningEffort = normalizeReasoningEffort(value.reasoningEffort)
  return {
    id, tenantId, name: name.slice(0, 128),
    ...(typeof value.description === 'string' ? { description: value.description.slice(0, 1024) } : {}),
    ...(typeof value.systemPrompt === 'string' ? { systemPrompt: value.systemPrompt.slice(0, 64 * 1024) } : {}),
    ...(typeof value.developerInstructions === 'string' ? { developerInstructions: value.developerInstructions.slice(0, 64 * 1024) } : {}),
    ...(typeof value.model === 'string' && value.model.trim() ? { model: value.model.trim().slice(0, 256) } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(temperature === undefined ? {} : { temperature }),
    // Repository templates are safe-by-default. A project may explicitly opt
    // into an inheriting executor, but merely listing a write tool must not
    // silently turn a discovered template into a write-capable child.
    readOnly: value.readOnly === undefined ? scope === 'project' : value.readOnly === true,
    skills: strings(value.skills), mcpServers: strings(value.mcpServers), knowledgeBases: strings(value.knowledgeBases), allowedTools: strings(value.allowedTools),
    createdAt: 0, updatedAt: 0,
  }
}

export function loadProjectAgents(options: { workspaceRoot?: string; projectConfigMode?: ProjectConfigMode } = {}): ProjectAgentResult {
  const directory = projectAgentDirectory(options.workspaceRoot ?? process.cwd())
  if (!trustedMode(options.projectConfigMode ?? process.env.AETHER_PROJECT_CONFIG_MODE)) return { directory, agents: [], sources: [] }
  if (!fs.existsSync(directory)) return { directory, agents: [], sources: [] }
  try { if (fs.lstatSync(directory).isSymbolicLink()) return { directory, agents: [], sources: [{ file: directory, valid: false, warning: 'symbolic links are not allowed' }] } } catch { return { directory, agents: [], sources: [{ file: directory, valid: false, warning: 'agent directory is unreadable' }] } }
  const entries = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_FILES)
  const agents: Agent[] = [], sources: ProjectAgentSource[] = []
  for (const entry of entries) {
    const file = path.join(directory, entry.name)
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('symbolic links are not allowed')
      if (fs.statSync(file).size > MAX_FILE_BYTES) throw new Error(`file exceeds ${MAX_FILE_BYTES} bytes`)
      const agent = parseAgent(file, 'project', 'project')
      agents.push(agent); sources.push({ file, scope: 'project', id: agent.id, valid: true })
    } catch (error) { sources.push({ file, scope: 'project', valid: false, warning: error instanceof Error ? error.message : String(error) }) }
  }
  return { directory, agents, sources }
}

export function loadProjectAgent(workspaceRoot: string, id: string, projectConfigMode?: ProjectConfigMode): Agent | undefined {
  return loadProjectAgents({ workspaceRoot, projectConfigMode }).agents.find(agent => agent.id === id)
}

/** Load user-scoped templates from ~/.aether/agents without trusting the workspace. */
export function loadUserAgents(options: { globalDir?: string } = {}): ProjectAgentResult {
  const directory = userAgentDirectory(options.globalDir)
  if (!fs.existsSync(directory)) return { directory, agents: [], sources: [] }
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) return { directory, agents: [], sources: [{ file: directory, scope: 'user', valid: false, warning: 'symbolic links are not allowed' }] }
  } catch {
    return { directory, agents: [], sources: [{ file: directory, scope: 'user', valid: false, warning: 'agent directory is unreadable' }] }
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_FILES)
  const agents: Agent[] = [], sources: ProjectAgentSource[] = []
  for (const entry of entries) {
    const file = path.join(directory, entry.name)
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('symbolic links are not allowed')
      if (fs.statSync(file).size > MAX_FILE_BYTES) throw new Error(`file exceeds ${MAX_FILE_BYTES} bytes`)
      const agent = parseAgent(file, 'user', 'user')
      agents.push(agent); sources.push({ file, scope: 'user', id: agent.id, valid: true })
    } catch (error) { sources.push({ file, scope: 'user', valid: false, warning: error instanceof Error ? error.message : String(error) }) }
  }
  return { directory, agents, sources }
}

/** User templates are the baseline; trusted project templates are layered on top. */
export function loadConfiguredAgents(options: { workspaceRoot?: string; globalDir?: string; projectConfigMode?: ProjectConfigMode } = {}): ProjectAgentResult & { userDirectory: string } {
  const user = loadUserAgents({ globalDir: options.globalDir })
  const project = loadProjectAgents(options)
  return {
    directory: project.directory,
    userDirectory: user.directory,
    agents: [...user.agents, ...project.agents],
    sources: [...user.sources, ...project.sources],
  }
}

export function loadConfiguredAgent(workspaceRoot: string, id: string, options: { globalDir?: string; projectConfigMode?: ProjectConfigMode } = {}): Agent | undefined {
  return loadConfiguredAgents({ workspaceRoot, ...options }).agents.find(agent => agent.id === id)
}
