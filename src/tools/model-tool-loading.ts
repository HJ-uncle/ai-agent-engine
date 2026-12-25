import type { IToolRegistry, Message, Tool } from '../core/agent-context/types.js'
import { SKILL_MANAGEMENT_TOOLS, KNOWLEDGE_MANAGEMENT_TOOLS, KNOWLEDGE_READ_TOOLS, AUTOMATION_TOOLS, MCP_MANAGEMENT_TOOLS } from './toolkits.js'
import { MCP_CAPABILITY_TOOL_NAMES } from './mcp/capability-tools.js'

type Definition = ReturnType<IToolRegistry['list']>[number]
/** Exposure only, never execution permission. All other trusted builtins remain discoverable. */
export const CORE_MODEL_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'write_file', 'edit_file', 'list_files', 'glob', 'grep',
  'execute_cmd', 'command_output', 'wait_command', 'wait_commands', 'cancel_command', 'plan_update',
  'list_skills', 'get_skill', 'ask_user', 'load_tools',
  // Keep one creation affordance visible to the parent from its first request.
  // Scope filters still remove it from children and restricted agents; lifecycle
  // controls unlock automatically after a successful start/followup, while
  // subagent_directory remains on-demand via load_tools.
  'subagent_start',
])

const groups: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['Files', ['read_file', 'write_file', 'edit_file', 'list_files', 'glob', 'grep', 'delete_file', 'create_dir']],
  ['Office', ['office_document', 'office_inspect', 'office_environment']],
  ['Commands', ['execute_cmd', 'command_output', 'wait_command', 'wait_commands', 'cancel_command']],
  ['Planning/questions', ['plan_update', 'ask_user', 'todo_list', 'todo_create', 'todo_update', 'todo_delete']],
  ['Skills', ['list_skills', 'get_skill', 'run_skill_script']],
  ['Memory', ['remember', 'recall', 'list_memories', 'forget', 'link_memories', 'search_memory']],
  ['Automation', AUTOMATION_TOOLS],
  ['Skill management', SKILL_MANAGEMENT_TOOLS],
  ['Knowledge', KNOWLEDGE_READ_TOOLS],
  ['Knowledge management', KNOWLEDGE_MANAGEMENT_TOOLS],
  ['MCP management', MCP_MANAGEMENT_TOOLS],
  ['MCP capabilities', MCP_CAPABILITY_TOOL_NAMES],
  ['Subagents', ['subagent', 'subagent_start', 'subagent_directory', 'subagent_followup', 'subagent_send', 'subagent_wait', 'subagent_cancel', 'subagent_participants', 'subagent_inbox', 'subagent_request_input', 'subagent_read_result']],
  ['Web/history', ['web_fetch', 'http_request', 'search_history']],
  ['Code', ['code_diagnose', 'codegraph']],
  ['Browser', ['browser_tabs', 'browser_open', 'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_save_screenshot', 'browser_click', 'browser_fill', 'browser_scroll', 'browser_press_key', 'browser_wait', 'browser_console', 'browser_network', 'browser_network_request', 'browser_set_viewport', 'browser_close']],
  ['Desktop', ['desktop_list_windows', 'desktop_screenshot', 'desktop_ui_tree', 'desktop_focus_window', 'desktop_click', 'desktop_type', 'desktop_hotkey', 'desktop_scroll']],
  ['Workbench/results', ['workbench_context', 'workbench_open', 'workbench_render', 'deliver_files', 'report_artifacts']],
  ['Media', ['generate_image', 'generate_video', 'generate_audio', 'transcribe_audio', 'generate_music']],
  ['Agent configuration', ['agent_list', 'agent_get', 'agent_create', 'agent_update', 'agent_delete']],
  ['Legacy jobs', ['task_list', 'task_status', 'task_cancel']],
]

const MAX_MCP_CATALOGUE_TOOLS_PER_SERVER = 12
const MAX_PLUGIN_CATALOGUE_TOOLS_PER_PLUGIN = 12
const MAX_SELECTOR_COUNT = 128
const MAX_EXPANDED_TOOLS = 256
const compareLex = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function isMcpServerSource(source: string | undefined): source is `mcp:${string}` {
  return typeof source === 'string' && source.startsWith('mcp:') && source.length > 4
}

function isPluginSelector(selector: string | undefined): selector is `plugin:${string}` {
  return typeof selector === 'string' && selector.startsWith('plugin:') && selector.length > 7
}

function pluginSelectorOf(tool: Pick<Definition, 'source' | 'pluginId'>): `plugin:${string}` | undefined {
  if (tool.source === 'plugin' && typeof tool.pluginId === 'string' && tool.pluginId.trim()) {
    return `plugin:${tool.pluginId.trim()}`
  }
  return undefined
}

function catalogue(definitions: readonly Definition[], candidates?: ReadonlySet<string>): string {
  const names = new Set<string>()
  const sourceByName = new Map<string, string | undefined>()
  const pluginByName = new Map<string, string>()
  for (const tool of definitions) {
    if (tool.name === 'load_tools') continue
    names.add(tool.name)
    sourceByName.set(tool.name, tool.source)
    const pluginSel = pluginSelectorOf(tool)
    if (pluginSel) pluginByName.set(tool.name, pluginSel.slice(7))
  }

  const lines: string[] = []
  for (const [label, entries] of groups) {
    const present = entries.filter(name => names.delete(name))
    if (present.length) lines.push(`${label}: ${present.join(', ')}`)
  }

  const mcpGroups = new Map<string, string[]>()
  const pluginGroups = new Map<string, string[]>()
  for (const name of [...names]) {
    const source = sourceByName.get(name)
    if (isMcpServerSource(source)) {
      const serverId = source.slice(4)
      let bucket = mcpGroups.get(serverId)
      if (!bucket) {
        bucket = []
        mcpGroups.set(serverId, bucket)
      }
      bucket.push(name)
      names.delete(name)
      continue
    }
    const pluginId = pluginByName.get(name)
    if (pluginId) {
      let bucket = pluginGroups.get(pluginId)
      if (!bucket) {
        bucket = []
        pluginGroups.set(pluginId, bucket)
      }
      bucket.push(name)
      names.delete(name)
    }
  }

  for (const serverId of [...mcpGroups.keys()].sort(compareLex)) {
    const serverTools = mcpGroups.get(serverId)!.sort(compareLex)
    const listed = serverTools.length > MAX_MCP_CATALOGUE_TOOLS_PER_SERVER
      ? `${serverTools.slice(0, MAX_MCP_CATALOGUE_TOOLS_PER_SERVER).join(', ')}, ... (+${serverTools.length - MAX_MCP_CATALOGUE_TOOLS_PER_SERVER} more)`
      : serverTools.join(', ')
    const hasDeferred = candidates ? serverTools.some(name => candidates.has(name)) : true
    const header = hasDeferred
      ? `MCP [${serverId}] (load all: "mcp:${serverId}")`
      : `MCP [${serverId}]`
    lines.push(`${header}: ${listed}`)
  }

  for (const pluginId of [...pluginGroups.keys()].sort(compareLex)) {
    const pluginTools = pluginGroups.get(pluginId)!.sort(compareLex)
    const listed = pluginTools.length > MAX_PLUGIN_CATALOGUE_TOOLS_PER_PLUGIN
      ? `${pluginTools.slice(0, MAX_PLUGIN_CATALOGUE_TOOLS_PER_PLUGIN).join(', ')}, ... (+${pluginTools.length - MAX_PLUGIN_CATALOGUE_TOOLS_PER_PLUGIN} more)`
      : pluginTools.join(', ')
    const hasDeferred = candidates ? pluginTools.some(name => candidates.has(name)) : true
    const header = hasDeferred
      ? `Plugin [${pluginId}] (load all: "plugin:${pluginId}")`
      : `Plugin [${pluginId}]`
    lines.push(`${header}: ${listed}`)
  }

  if (names.size) lines.push(`Other: ${[...names].sort(compareLex).join(', ')}`)
  return lines.join('\n')
}

function restoreSelection(
  history: readonly Message[],
  available: ReadonlySet<string>,
  sourceByName: ReadonlyMap<string, string | undefined>,
  pluginSelectorByName: ReadonlyMap<string, `plugin:${string}`>,
  loaded: Set<string>,
): void {
  const dispatches = new Map<string, Message['toolCall']>()
  for (const message of history) {
    if (message.id?.startsWith('subagent-result:') && available.has('subagent_read_result')) loaded.add('subagent_read_result')
    if (message.role === 'assistant' && message.toolCall) {
      dispatches.set(message.toolCall.id, message.toolCall)
    }
    if (message.role !== 'tool' || !message.toolCallId) continue
    const call = dispatches.get(message.toolCallId)
    // An unoffered/failed call must not silently load itself on the next turn.
    // Legacy rows without a successful execution receipt can use load_tools.
    if (!call || message.metadata?.success === false || message.metadata?.success !== true && message.metadata?.status !== 'succeeded') continue
    if (available.has(call.name)) loaded.add(call.name)
    // A real delegation or directory observation unlocks the authorized
    // lifecycle controls next, avoiding a separate load-only model turn.
    if (['subagent', 'subagent_directory', 'subagent_start', 'subagent_followup'].includes(call.name)) {
      for (const name of ['subagent_start', 'subagent_followup', 'subagent_wait', 'subagent_cancel', 'subagent_send', 'subagent_read_result']) {
        if (available.has(name)) loaded.add(name)
      }
    }
    if (call?.name !== 'load_tools') continue
    if (typeof message.content !== 'string') continue
    try {
      const receipt = JSON.parse(message.content) as { loaded?: unknown }
      const requestedNames = new Set<string>()
      const requestedMcpSources = new Set<string>()
      const requestedPluginSelectors = new Set<string>()
      if (Array.isArray(call.args?.names)) {
        for (const selector of call.args.names) {
          if (typeof selector !== 'string') continue
          if (isMcpServerSource(selector)) requestedMcpSources.add(selector)
          else if (isPluginSelector(selector)) requestedPluginSelectors.add(selector)
          else requestedNames.add(selector)
        }
      }
      if (Array.isArray(receipt.loaded)) for (const name of receipt.loaded) {
        if (typeof name !== 'string' || !available.has(name)) continue
        const source = sourceByName.get(name)
        const pluginSel = pluginSelectorByName.get(name)
        if (
          requestedNames.has(name) ||
          (isMcpServerSource(source) && requestedMcpSources.has(source)) ||
          (pluginSel && requestedPluginSelectors.has(pluginSel))
        ) {
          loaded.add(name)
        }
      }
    } catch { /* Missing/failed/legacy receipts never manufacture a selection. */ }
  }
}

export function expandModelToolSelectors(definitions: readonly Definition[], names: readonly string[]): string[] {
  if (!Array.isArray(names) || !names.length || names.length > MAX_SELECTOR_COUNT || names.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error(`names must contain 1..${MAX_SELECTOR_COUNT} exact nonempty tool names, mcp:<serverId>, or plugin:<pluginId> selectors`)
  }
  const available = new Set(definitions.map(tool => tool.name))
  const byGroup = new Map<string, string[]>()
  const addToGroup = (groupKey: string, toolName: string): void => {
    let bucket = byGroup.get(groupKey)
    if (!bucket) {
      bucket = []
      byGroup.set(groupKey, bucket)
    }
    bucket.push(toolName)
  }
  for (const tool of definitions) {
    if (tool.name === 'load_tools') continue
    if (isMcpServerSource(tool.source)) {
      addToGroup(tool.source, tool.name)
      continue
    }
    const pluginSel = pluginSelectorOf(tool)
    if (pluginSel) addToGroup(pluginSel, tool.name)
  }
  for (const bucket of byGroup.values()) bucket.sort(compareLex)

  const missing: string[] = []
  const seen = new Set<string>()
  const expanded: string[] = []

  for (const selector of names) {
    if (selector.startsWith('mcp:') || selector.startsWith('plugin:')) {
      const matched = (isMcpServerSource(selector) || isPluginSelector(selector)) ? byGroup.get(selector) : undefined
      if (!matched || matched.length === 0) {
        missing.push(selector)
        continue
      }
      for (const toolName of matched) {
        if (!seen.has(toolName)) {
          seen.add(toolName)
          expanded.push(toolName)
        }
      }
    } else {
      if (!available.has(selector)) {
        missing.push(selector)
        continue
      }
      if (!seen.has(selector)) {
        seen.add(selector)
        expanded.push(selector)
      }
    }
  }

  if (missing.length) {
    throw new Error(`Tools unavailable in this agent scope: ${[...new Set(missing)].join(', ')}`)
  }
  if (!expanded.length) {
    throw new Error('names must resolve to at least 1 available tool')
  }
  if (expanded.length > MAX_EXPANDED_TOOLS) {
    throw new Error(`Expanded tool selection (${expanded.length}) exceeds limit (${MAX_EXPANDED_TOOLS}); load specific tool names instead`)
  }
  return expanded
}

export function loadModelTools(definitions: readonly Definition[], loaded: Set<string>, names: readonly string[]): string[] {
  const selected = expandModelToolSelectors(definitions, names)
  for (const name of selected) loaded.add(name)
  return selected
}

export function selectRequestTools(definitions: readonly Definition[], candidates: ReadonlySet<string>, loaded: Set<string>, history: readonly Message[] = [], trustedLoader = false, invalidatedHistory: ReadonlySet<string> = new Set()): Definition[] {
  // Legacy registries and core-only allowlists remain fully usable without a loader.
  if (!trustedLoader || !definitions.some(tool => tool.name === 'load_tools')) return [...definitions]
  const available = new Set(definitions.map(tool => tool.name))
  for (const name of loaded) if (!available.has(name)) loaded.delete(name)
  const sourceByName = new Map(definitions.map(tool => [tool.name, tool.source]))
  const pluginSelectorByName = new Map<string, `plugin:${string}`>()
  for (const tool of definitions) {
    const sel = pluginSelectorOf(tool)
    if (sel) pluginSelectorByName.set(tool.name, sel)
  }
  restoreSelection(history, new Set([...available].filter(name => !invalidatedHistory.has(name))), sourceByName, pluginSelectorByName, loaded)
  const byName = new Map(definitions.map(tool => [tool.name, tool]))
  const baseTools = definitions.filter(tool => !candidates.has(tool.name))
  const loadedTools: Definition[] = []
  for (const name of loaded) {
    if (!candidates.has(name)) continue
    const tool = byName.get(name)
    if (tool) loadedTools.push(tool)
  }
  return [...baseTools, ...loadedTools].map(tool => tool.name === 'load_tools' ? {
    ...tool,
    description: `${loadToolsTool.description}\nAvailable in this agent scope:\n${catalogue(definitions, candidates)}`,
  } : tool)
}

/** No parent registry closure: a child executes this with its own scoped ctx.tools. */
export const loadToolsTool: Tool = {
  name: 'load_tools', displayName: '加载工具定义',
  description: 'Load exact tool names (or "mcp:<serverId>" / "plugin:<pluginId>" to load all tools from an MCP server or plugin) from the available catalogue before calling tools whose typed schemas are absent. Batch related names. Their full schemas appear in the next model request; loading does not execute them or grant permissions. Already visible tools need no load.',
  parameters: { type: 'object', additionalProperties: false, required: ['names'], properties: {
    names: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string', minLength: 1 } },
  } },
  async execute(raw, ctx) {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => key !== 'names')) throw new Error('Provide only names')
      if (!ctx.tools.loadForModel || ctx.tools.hasModelToolLoader?.() !== true) throw new Error('This agent has no trusted scoped tool loader')
      const names = (raw as { names: string[] }).names
      const loaded = ctx.tools.loadForModel(names)
      return { success: true, output: JSON.stringify({ loaded, note: 'Use the typed schemas in the next request; no tools were executed.' }) }
    } catch (error) {
      return { success: false, output: error instanceof Error ? error.message : String(error), metadata: { code: 'TOOL_LOAD_FAILED' } }
    }
  },
}
