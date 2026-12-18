import type { Tool, AgentContext, ToolResult, IToolRegistry } from '../../core/agent-context/index.js'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { ReActStrategy } from '../../core/agent-loop/react.js'
import { createAgentContext } from '../../core/agent-context/factory.js'
import { createConversationHistory } from '../../storage/conversation/factory.js'
import { resolveModelConfig, createAdapterFromResolved } from '../../core/llm-adapter/resolve-model.js'
import { normalizeReasoningEffort } from '../../core/model-capabilities/overrides.js'
import { getSubagentRunner } from '../../core/subagent/runner.js'
import { resolvePlanStep } from '../../core/subagent/plan-link.js'
import { hasSubagentTaskContent } from '../../core/subagent/task-content.js'
import { isTerminalRun, outcomeText, type SubagentContinuationProfile } from '../../core/subagent/types.js'
import { SQLiteAgentStore } from '../../storage/agent/index.js'
import { getDocumentMetadata, searchChunks } from '../../storage/knowledge/kb-repo.js'
import { getProjectContextBlock } from '../../core/project-context.js'
import { getSecurityMode, setSecurityMode, clearSecurityMode } from '../../security/policy-engine.js'
import { skillsRegistry, buildSkillsSystemPrompt } from '../../skills/index.js'
import { resolveOSMMode, OSM_MODE_CONFIG } from '../../core/osm.js'
import { CODE_AGENT_HANDOFF_PROMPT } from '../../core/code-agent-prompt.js'
import { normalizeAllowedTools } from '../tool-profile.js'
import { REMOVED_TOOL_NAMES } from '../tool-exposure.js'
import { KNOWLEDGE_READ_TOOLS, MANAGEMENT_TOOL_NAMES } from '../toolkits.js'
import { compactBuiltinToolDefinition } from '../model-tool-definitions.js'
import { loadModelTools, selectRequestTools } from '../model-tool-loading.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { ToolRegistry } from '../../core/tool-registry/index.js'
import { guardPluginAgentChildRegistry } from '../../plugins/agent-registry-authority.js'
import { trustBuiltinTool } from '../../security/tool-policy.js'
import { todoTools } from '../todo/todo-tool.js'
import { officeInspectTool } from '../office/index.js'
import { BUILTIN_AGENT_ROLES, BUILTIN_AGENT_TEMPLATES, isBuiltinAgentRole } from '../../core/subagent/builtin-roles.js'
import { workspaceManager } from '../../workspace/index.js'
import { captureSubagentWorkspace, continuationWorkspacePaths, subagentWorkspaceMatches } from './workspace-scope.js'
import { withReadonlyCodegraph } from '../codegraph/codegraph-readonly.js'
import { buildOfficeExecutionPrompt } from '../../core/office-prompt.js'
import { claimTaskKey, bindTaskKey } from '../../core/subagent/dependency-hooks.js'
import { inheritPluginRegistryBindings, pluginRegistryBindings } from '../../plugins/identity.js'
import { restorePluginBindings, withPluginTools } from '../../plugins/continuation.js'
import { retainDelegatedInput } from '../../core/subagent/delegated-input.js'
import { loadConfiguredAgent } from '../../core/subagent/project-agents.js'

/**
 * Subagent 工具
 *
 * 创建一个子代理来执行特定任务，支持自定义系统提示词与模型。
 * 子代理会在独立的会话中运行，完成后返回结果。
 *
 * 可选 `role` 参数（方法论模式下推荐使用）：
 *   - `implementer`          — 执行 TDD 实现
 *   - `spec-reviewer`        — 对照 spec 审查实现
 *   - `code-quality-reviewer`— 代码质量审查
 * 设置 role 时会自动加载 `SKILLs/os-subagent-driven-dev/<role>-prompt.md`
 * 作为默认系统提示词基底；调用方如另外给了 `systemPrompt` 则 append 到其后。
 */
export const ROLE_VALUES = ['implementer', 'spec-reviewer', 'code-quality-reviewer'] as const
export type SubagentRole = typeof ROLE_VALUES[number]

const ROLE_SKILL_DIR = 'os-subagent-driven-dev'

/**
 * 根据 role 名加载对应的 prompt 模板。
 * 定位路径：skillsRegistry 中 `os-subagent-driven-dev` 技能 SKILL.md
 *           所在目录下的 `<role>-prompt.md`。
 * 找不到时返回 null（调用方会 warn + 回退默认行为）。
 */
export function __loadRoleTemplateForTests(role: SubagentRole): string | null {
  return loadRoleTemplate(role)
}

function loadRoleTemplate(role: SubagentRole): string | null {
  const bundleSkill = skillsRegistry.getSkills().find(
    (s) => s.name.toLowerCase() === ROLE_SKILL_DIR.toLowerCase() ||
      (s.skillMdPath && path.basename(path.dirname(s.skillMdPath)).toLowerCase() === ROLE_SKILL_DIR),
  )
  if (!bundleSkill || !bundleSkill.skillMdPath) return null
  const promptPath = path.join(path.dirname(bundleSkill.skillMdPath), `${role}-prompt.md`)
  try {
    if (!fs.existsSync(promptPath)) return null
    const raw = fs.readFileSync(promptPath, 'utf-8')
    return raw.trim() ? raw : null
  } catch {
    return null
  }
}

/** Only known read operations belong to research roles; arbitrary MCP/script tools may mutate external state. */
const RESEARCH_TOOLS = new Set([
  'load_tools',
  'read_file', 'smart_read', 'list_files', 'glob', 'grep', 'web_fetch',
  'list_skills', 'get_skill', 'codegraph', 'search_history', 'workbench_context', 'workbench_render',
  'browser_tabs', 'browser_snapshot', 'browser_screenshot', 'browser_console', 'browser_network', 'browser_network_request',
  'todo_list', 'todo_create', 'todo_update', 'todo_delete', 'plan_update',
  'recall', 'search_memory', 'list_memories',
  'subagent_send', 'subagent_participants', 'subagent_inbox', 'subagent_directory', 'subagent_request_input', 'subagent_read_result',
])

const RECURSIVE_TOOLS = new Set(['subagent', 'subagent_start', 'subagent_followup', 'spawn_agent', 'start_agent'])
const ROOT_ONLY_TOOLS = new Set(['ask_user', 'deliver_files', 'collaborator_dispatch',
  ...MANAGEMENT_TOOL_NAMES,
  'agent_list', 'agent_get', 'agent_create', 'agent_do_create',
  'agent_update', 'agent_do_update', 'agent_delete', 'agent_do_delete'])
const READONLY_CODEGRAPH_ACTIONS = ['status', 'search', 'callers', 'callees', 'impact', 'files'] as const
const KNOWLEDGE_READ_NAMES: ReadonlySet<string> = new Set(KNOWLEDGE_READ_TOOLS)

function trustedKnowledgeRead(parent: IToolRegistry, name: string): boolean {
  return KNOWLEDGE_READ_NAMES.has(name) && parent.executionMode?.(name, {}) === 'readonly'
}

function childRootToolAllowed(parent: IToolRegistry, name: string): boolean {
  // Management reads share names with selected-resource reads, but only the
  // trusted readonly implementations may cross the root management boundary.
  return !ROOT_ONLY_TOOLS.has(name) || trustedKnowledgeRead(parent, name)
}

/** A base includes its documents; an individual document never grants its base or siblings. */
async function intersectKnowledgeScope(tenantId: string, selected: readonly string[], ceiling?: readonly string[] | null): Promise<string[]> {
  if (!selected.length || !ceiling?.length) return []
  const left = new Set(selected), right = new Set(ceiling)
  const result = new Set(selected.filter(id => right.has(id)))
  const unmatched = [...new Set([...selected, ...ceiling])].filter(id => !result.has(id))
  const documents = await Promise.all(unmatched.map(id => getDocumentMetadata(tenantId, id)))
  for (const document of documents) if (document
    && (left.has(document.id) || document.knowledgeBaseId !== null && left.has(document.knowledgeBaseId))
    && (right.has(document.id) || document.knowledgeBaseId !== null && right.has(document.knowledgeBaseId))) result.add(document.id)
  return [...result]
}

function readonlyActionDenied(name: string, args: unknown): ToolResult | undefined {
  if (name !== 'codegraph') return undefined
  const action = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>).action : undefined
  if (typeof action === 'string' && (READONLY_CODEGRAPH_ACTIONS as readonly string[]).includes(action)) return undefined
  return { success: false, output: '只读调研仅允许查询已有代码图，不能创建或更新索引。请向主 Agent 说明需要的执行工作。',
    metadata: { blocked: true, code: 'TOOL_ACTION_NOT_ALLOWED' } }
}

function readonlyChildTool(parent: IToolRegistry, name: string): boolean {
  if (name === 'load_tools') return parent.hasModelToolLoader?.() === true
  // Environment discovery starts Python/PowerShell probes, so only document
  // inspection belongs to a research role that promises no command execution.
  return RESEARCH_TOOLS.has(name) || trustedKnowledgeRead(parent, name) || name === officeInspectTool.name
    && parent.executionMode?.(name, {}) === 'readonly'
}

export function createSubagentToolRegistry(parent: IToolRegistry, readOnly: boolean): IToolRegistry {
  // The child owns a session-local plan even when a legacy parent lacks this
  // builtin. Never delegate its reserved identity to a parent extension.
  const internalPlan = new ToolRegistry()
  for (const tool of todoTools) if (tool.name === 'plan_update') internalPlan.register(trustBuiltinTool(tool), compactBuiltinToolDefinition(tool))
  guardPluginAgentChildRegistry(internalPlan, parent)
  const catalog = (forModel = false) => [...(forModel ? parent.listForModel?.() ?? parent.list() : parent.list())
    .filter(tool => tool.name !== 'plan_update' && !REMOVED_TOOL_NAMES.has(tool.name)), ...(forModel ? internalPlan.listForModel() : internalPlan.list())]
  // list() contains public definitions, so implementation identity is unavailable;
  // only the parent's trusted readonly policy admits this diagnostic to research.
  const trustedPlugins = pluginRegistryBindings(parent)
  const trustedPluginNames = new Set(trustedPlugins.flatMap(binding => binding.toolNames))
  const names = new Set(catalog().filter((tool) => !RECURSIVE_TOOLS.has(tool.name) && childRootToolAllowed(parent, tool.name)
    && (!tool.name.startsWith('plugin_') || trustedPluginNames.has(tool.name))
    && (!readOnly || readonlyChildTool(parent, tool.name))).map((tool) => tool.name))
  const owner = (name: string) => name === 'plan_update' ? internalPlan : parent
  const loadedModelTools = new Set<string>()
  const registrationVersions = new Map([...names].map(name => [name, owner(name).modelToolRegistrationVersion?.(name)]))
  const invalidatedModelHistory = new Set<string>()
  const allowed = (name: string) => names.has(name) && owner(name).has(name) && childRootToolAllowed(parent, name) && (!readOnly || readonlyChildTool(parent, name))
    && (!name.startsWith('plugin_') || pluginRegistryBindings(parent).some(current => current.toolNames.includes(name)
      && trustedPlugins.some(original => original.tenantId === current.tenantId && original.id === current.id && original.revision === current.revision && original.hash === current.hash && original.toolNames.includes(name))))
  const synchronizeLoading = () => {
    for (const name of names) {
      const version = owner(name).modelToolRegistrationVersion?.(name)
      if (version !== registrationVersions.get(name)) { loadedModelTools.delete(name); invalidatedModelHistory.add(name) }
      registrationVersions.set(name, version)
    }
  }
  const trustedLoader = () => allowed('load_tools') && parent.hasModelToolLoader?.() === true
  const definitions = (forModel = false) => catalog(forModel).filter((tool) => allowed(tool.name)).map(tool => readOnly && tool.name === 'codegraph' ? {
    ...tool, description: '只读查询已有代码图：索引状态、符号、调用关系、影响面和文件。调研子代理不能创建或更新索引。',
    parameters: { ...tool.parameters, properties: { ...tool.parameters.properties,
      action: { type: 'string', enum: [...READONLY_CODEGRAPH_ACTIONS], description: '仅查询已有索引。' } } },
  } : tool)
  const loadingCandidates = () => { synchronizeLoading(); return (parent.modelToolLoadingCandidates?.() ?? []).filter(allowed) }
  const view: IToolRegistry = {
    register: () => { throw new Error('Child tool capability snapshot is immutable') },
    unregister: (name) => { names.delete(name); loadedModelTools.delete(name) },
    has: allowed,
    supportsHistoryProjection: name => allowed(name) && parent.supportsHistoryProjection?.(name) === true,
    supportsOfficeEvidence: name => allowed(name) && parent.supportsOfficeEvidence?.(name) === true,
    supportsScreenshotEvidence: name => allowed(name) && parent.supportsScreenshotEvidence?.(name) === true,
    skillsForPrompt: () => allowed('get_skill') ? (parent.skillsForPrompt?.() ?? []).filter(skill =>
      !(skill.builtin && skill.name.toLowerCase() === 'aether-office') || allowed('office_document')) : [],
    list: () => definitions(),
    listForModel: () => definitions(true),
    modelToolLoadingCandidates: loadingCandidates,
    hasModelToolLoader: trustedLoader,
    modelToolRegistrationVersion: (name) => allowed(name) ? owner(name).modelToolRegistrationVersion?.(name) : undefined,
    listForRequest: (history) => selectRequestTools(definitions(true), new Set(loadingCandidates()), loadedModelTools, history, trustedLoader(), invalidatedModelHistory),
    loadForModel: (selected) => {
      if (!trustedLoader()) throw new Error('This child has no trusted model tool loader')
      synchronizeLoading()
      return loadModelTools(definitions(true), loadedModelTools, selected)
    },
    preflight: async (name, args, ctx) => {
      if (!allowed(name)) return { success: false, output: `子代理不允许使用工具 ${name}。`, metadata: { blocked: true, code: 'TOOL_NOT_ALLOWED' } }
      const denied = readOnly ? readonlyActionDenied(name, args) : undefined
      if (denied) return denied
      return owner(name).preflight?.(name, args, ctx)
    },
    executionMode: (name, args) => allowed(name) ? owner(name).executionMode?.(name, args) ?? 'serial' : 'serial',
    execute: async (name, args, ctx) => {
      if (!allowed(name)) return { success: false, output: `子代理不允许使用工具 ${name}。`, metadata: { blocked: true, code: 'TOOL_NOT_ALLOWED' } }
      const denied = readOnly ? readonlyActionDenied(name, args) : undefined
      if (denied) return denied
      // Reuse the resolved parent implementations, including inline skill/MCP resources, without broadening capabilities.
      return readOnly && name === 'codegraph'
        ? withReadonlyCodegraph(() => owner(name).execute(name, args, ctx))
        : owner(name).execute(name, args, ctx)
    },
  }
  // Selected resources must be readable from the first child request, rather
  // than requiring a load-only turn to discover the same inherited capability.
  for (const name of KNOWLEDGE_READ_TOOLS) if (allowed(name)) loadedModelTools.add(name)
  inheritPluginRegistryBindings(view, parent)
  return view
}

export async function cancelSubagent(tenantId: string, sessionId: string, toolCallId: string, reason = 'user_cancelled'): Promise<boolean> {
  const run = await getSubagentRunner().cancelByParentTool(tenantId, sessionId, toolCallId, reason)
  return run?.status === 'cancelling' || run?.status === 'cancelled'
}

export const subagentTool: Tool = {
  name: 'subagent',
  displayName: '子代理',
  description: '创建子代理，builtinRole 选择调研、执行或通用模板，同模板可创建多个独立实例；agentId 选择已配置的自定义 Agent。若上下文中已有相关历史子代理快照，可直接用 resumeRunId 续用（包括已完成或中断的子代理），无需先查目录。task 必须写清项目路径、目标、文件分工与验收。未指定角色或 Agent 默认只读；权限受授权范围限制。子代理没有直接提问或审批通道。',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: '新任务或真实补充；写清完整路径、目标、范围、文件分工、只读或写入约束与验收。仅继续 resumeRunId 的原任务时省略，保留原上下文且不新增委托消息。' },
      builtinRole: { type: 'string', enum: [...BUILTIN_AGENT_ROLES], description: 'research=严格只读调研；executor=实际执行与产物制作；general=综合任务。与 agentId、旧 role 参数互斥；同模板可多次创建独立实例。' },
      agentId: { type: 'string', description: '自定义 Agent 的精确 ID；仅使用用户明确选择或当前已注册发现工具返回的 ID。agent_list/agent_get 只在部分模式提供；未获得真实 ID 时省略，不猜测。继承该 Agent 的模型、系统提示及资源绑定。' },
      planStepId: { type: 'string', minLength: 1, maxLength: 128, description: '关联父会话已有计划项的完整 ID；续接省略沿用仍有效的原关联。' },
      resumeRunId: { type: 'string', description: '继续子代理最新终态 runId；省略 task 为原任务无缝继续，提供 task 为真实追加任务。复用 childSession，不能并发、从旧执行分叉或改变权限；中断后先核对最后动作。' },
      description: { type: 'string', description: '新任务必填的简短标题：与task同时生成，使用用户语言概括具体目标，不超过50字符，例如“Mod 扩展与权限调研”。不包含路径、“只读”、文件分工、执行步骤或验收要求，不复制task开头；完整信息留在task。' },
      systemPrompt: { type: 'string' },
      model: { type: 'string' },
      role: { type: 'string', enum: [...ROLE_VALUES] },
      access: { type: 'string', enum: ['read-only', 'inherit'], description: '调研和审查角色强制read-only；执行、通用、自定义Agent及implementer默认inherit，其余默认read-only。可主动收窄，始终受父工具权限限制。' },
    },
    anyOf: [{ required: ['task'] }, { required: ['resumeRunId'] }],
  },
  execute: executeSubagent,
}

export const subagentStartTool: Tool = {
  ...subagentTool, name: 'subagent_start', displayName: '启动子代理',
  description: '异步启动子代理，接纳后返回runId/childSessionId（不代表完成）。直接记录并复用这些ID进行后续等待/取消/补充，无需调用subagent_directory轮询。优先用plan_update登记wakeWhen依赖（taskKey与task:键绑定）由系统唤醒，或用subagent_wait(runIds/all:true)批量收集；subagent_cancel按ID或all:true取消；subagent_followup按childSessionId或runId补充。子代理禁止递归启动。',
  parameters: { ...subagentTool.parameters, properties: { ...subagentTool.parameters.properties,
    taskKey: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', description: '本轮唯一任务键；对应plan_update.wakeWhen.allSucceeded中的task:<key>。重试不能换任务或挪绑到新run。继续已有任务时省略 taskKey，用新 runId 更新 wakeWhen。' },
  } },
  execute: (args, ctx) => executeSubagent(args, ctx, { asynchronous: true }),
}

/** The authorization flag is server-owned and never accepted from model tool arguments. */
export async function executeSubagent(rawArgs: unknown, ctx: AgentContext, options: { userDelegated?: boolean; agent?: SubagentContinuationProfile['agent']; asynchronous?: boolean } = {}): Promise<ToolResult> {
    const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs as Record<string, unknown> : {}
    if (process.env.SUBAGENT_ENABLED?.trim().toLowerCase() === 'false') {
      return { success: false, output: process.env.SUBAGENT_INTERRUPTION_MESSAGE?.trim() || '当前运行配置已停用新子代理；已有子代理仍可查看其状态和结果。', metadata: { blocked: true, code: 'SUBAGENT_DISABLED' } }
    }
    if (args.taskKey !== undefined && (!options.asynchronous || typeof args.taskKey !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(args.taskKey))) return { success: false, output: 'taskKey仅用于异步启动，必须是1–128位字母、数字、点、下划线或横线。' }
    const taskText = typeof args.task === 'string' ? args.task.trim() : ''
    const suppliedPrompt = typeof args.systemPrompt === 'string' ? args.systemPrompt : undefined
    // Preserve the existing recovery for providers that put the complete task in systemPrompt.
    let task = taskText || suppliedPrompt?.trim() || ''
    const explicitTaskProvided = args.task !== undefined || args.systemPrompt !== undefined
    if (explicitTaskProvided && !hasSubagentTaskContent(task)) return { success: false, output: 'subagent: task 需要包含实际任务，不能只有空白或标点。请补充要完成的工作。' }
    if (args.builtinRole !== undefined && !isBuiltinAgentRole(args.builtinRole)) return { success: false, output: `subagent: builtinRole 必须为 ${BUILTIN_AGENT_ROLES.join(' / ')}。` }
    if (args.builtinRole !== undefined && (args.agentId !== undefined || options.agent || args.role !== undefined)) return { success: false, output: '内置角色不能与自定义 Agent 或旧 role 同时指定。' }
    if (args.builtinRole === 'research' && args.access === 'inherit') return { success: false, output: '调研角色不能继承写入权限，请使用执行或通用角色创建新的子代理。' }
    if (args.role !== undefined && !ROLE_VALUES.includes(args.role as SubagentRole)) return { success: false, output: `subagent: 未知 role '${String(args.role)}'，可选值为 ${ROLE_VALUES.join(' / ')}` }
    if (args.access !== undefined && args.access !== 'read-only' && args.access !== 'inherit') return { success: false, output: 'subagent: access 必须为 read-only 或 inherit。' }
    const runner = getSubagentRunner()
    let planStepId: string | undefined
    try { planStepId = await resolvePlanStep(runner.store.db, ctx.tenantId, ctx.sessionId, args.planStepId) }
    catch (error) { return { success: false, output: error instanceof Error ? error.message : String(error) } }
    const resumeRunId = typeof args.resumeRunId === 'string' ? args.resumeRunId.trim() : undefined
    if (args.resumeRunId !== undefined && !resumeRunId) return { success: false, output: 'subagent: resumeRunId 必须是非空字符串。' }
    const prior = resumeRunId ? await runner.store.getRunHeader(ctx.tenantId, resumeRunId, true) : null
    if (resumeRunId && (!prior || prior.parentSessionId !== ctx.sessionId || prior.rootSessionId !== (ctx.rootSessionId ?? ctx.sessionId))) return { success: false, output: '子代理不属于当前父任务，不能继续。' }
    if (prior && (!isTerminalRun(prior.status) || !prior.continuation)) return { success: false, output: !isTerminalRun(prior.status) ? '子代理仍在运行，请完成或停止后再继续。' : '旧子代理未保存续跑权限，无法安全恢复。' }
    const continueTask = !!prior && args.task === undefined && args.systemPrompt === undefined
    if (prior && (continueTask || ctx.executionContinuation?.kind === 'root')
      && (prior.stopReason === 'user_cancelled' || prior.status === 'cancelled' && prior.stopReason !== 'parent_cancelled')
      && options.userDelegated !== true) return { success: false, output: '该子代理被单独停止，原任务继续需要本次用户明确选择；旧授权或模型自行续跑不能重新启动。',
        metadata: { code: 'SUBAGENT_EXPLICIT_CONTINUATION_REQUIRED' } }
    if (continueTask) task = prior!.task
    if (!hasSubagentTaskContent(task)) return { success: false, output: 'subagent: task 需要包含实际任务，不能只有空白或标点。请补充要完成的工作。' }
    const saved = prior?.continuation
    const workspace = captureSubagentWorkspace(ctx)
    if (saved && args.builtinRole !== undefined && args.builtinRole !== saved.builtinRole) return { success: false, output: '继续子代理不能修改原内置角色；如需新角色请创建新子代理。' }
    const agentId = typeof args.agentId === 'string' ? args.agentId.trim() : undefined
    if (args.agentId !== undefined && !agentId) return { success: false, output: 'subagent: agentId 必须是非空字符串。' }
    if (saved && agentId !== undefined && agentId !== saved.agent?.id) return { success: false, output: '继续子代理不能更换原 Agent。请为新 Agent 创建子代理。' }
    const configuredAgent = saved?.agent ?? options.agent ?? (agentId
      ? agentId.startsWith('project:') || agentId.startsWith('user:')
        ? loadConfiguredAgent(workspace.snapshot.root, agentId)
        : await new SQLiteAgentStore().getById(agentId, ctx.tenantId) ?? loadConfiguredAgent(workspace.snapshot.root, agentId)
      : undefined)
    if (agentId && !configuredAgent) return { success: false, output: '指定的 Agent 不存在或不属于当前账户，未执行子代理。' }
    if (configuredAgent?.readOnly === true && args.access === 'inherit') return { success: false, output: '该 Agent 被定义为只读，不能通过 access=inherit 扩大权限；请创建新的执行 Agent。' }
    const userDelegated = saved?.userDelegated ?? options.userDelegated === true
    if (saved && !subagentWorkspaceMatches(saved, ctx, workspace)) return { success: false, output: '原子代理工作区不在当前父任务授权范围内，请恢复原工作区后继续。' }
    if (saved && ((args.role !== undefined && args.role !== saved.role) || args.systemPrompt !== undefined || (args.access !== undefined && (args.access === 'read-only') !== saved.readOnly))) return { success: false, output: '继续子代理不能修改原角色、系统提示或访问权限；如需新角色请创建新子代理。' }
    const role = (saved?.role ?? args.role) as SubagentRole | undefined
    const builtinRole = saved?.builtinRole ?? (isBuiltinAgentRole(args.builtinRole) ? args.builtinRole : undefined)
    const builtinTemplate = builtinRole ? BUILTIN_AGENT_TEMPLATES[builtinRole] : undefined
    const reviewer = role === 'spec-reviewer' || role === 'code-quality-reviewer'
    const readOnly = saved?.readOnly ?? (configuredAgent?.readOnly === true || reviewer || builtinTemplate?.readOnly === true || (args.access ? args.access === 'read-only' : builtinTemplate ? false : !configuredAgent && role !== 'implementer'))
    // 子代理没有产品层的探索步数天花板。旧客户端可能仍发送 maxSteps；
    // 兼容时故意忽略它，避免模型或旧 UI 把长任务截断成“达到步骤上限”。
    // 循环只由用户取消、模型/上下文能力、明确的请求预算以及无进展保护收口。
    const maxSteps = Number.POSITIVE_INFINITY
    const configuredDefaultModel = process.env.SUBAGENT_DEFAULT_MODEL?.trim() || undefined
    const inheritedModel = ctx.resolvedModel?.connectionId ?? ctx.modelName
    const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim()
      : continueTask ? prior!.modelId : configuredAgent ? prior?.modelId || configuredAgent.model || configuredDefaultModel || ctx.subagentModel || inheritedModel
        : configuredDefaultModel || ctx.subagentModel || prior?.modelId || inheritedModel
    const description = (typeof args.description === 'string' && args.description.trim() ? args.description.trim() : continueTask ? prior!.description : task.replace(/\s+/g, ' ')).slice(0, 100)
    const mode = resolveOSMMode(ctx.logger)
    const rolePrompt = role && OSM_MODE_CONFIG[mode].methodology ? loadRoleTemplate(role) : null
    const systemPrompt = saved?.systemPrompt ?? [
      '独立子代理：沿用上下文执行最新用户任务。relativePathRoot 不变；跨目录用回执绝对路径或直接拼接指定绝对目录与文件名，不试默认根或搜同名。',
      readOnly ? '这是只读调研任务。仅使用提供的只读与任务管理工具。' : '只能使用本次明确提供的工具目录，遵守继承的工作区、安全模式和授权边界。',
      '禁止递归委派或直接问用户/审批。受阻或缺授权时用 subagent_request_input 报原因和尝试后暂停，不假报完成。主 Agent 自行处理或必要时 ask_user，再同会话 followup。deliveryUnavailable=未送达。',
      '续接先核对文件和遗留项。协作消息 queued≠已处理。',
      '共享文件先分工，不覆盖他人修改。可用 report_artifacts 时登记候选并报 childSessionId/runId/artifactId、用途和验证，否则报真实路径及版本。主 Agent 验收登记才算交付。',
      '文本答复须含结论、证据和文件定位。',
      '概览只看入口及关键文件，先搜再按行读，不批量全文读。证据足即答，错误不原样重试，不自限步数；取消、预算、上下文或无进展中断须报未核实范围。',
      process.env.SUBAGENT_INTERRUPTION_MESSAGE?.trim() ? `如果执行被中断，请保留已完成证据并明确说明未核实范围：${process.env.SUBAGENT_INTERRUPTION_MESSAGE.trim()}` : undefined,
      configuredAgent ? `你是用户配置的 Agent「${configuredAgent.name}」。${configuredAgent.description ?? ''}` : undefined,
      configuredAgent?.developerInstructions,
      configuredAgent?.systemPrompt,
      builtinTemplate?.systemPrompt,
      ctx.toolProfile === 'code' ? CODE_AGENT_HANDOFF_PROMPT : undefined,
      rolePrompt,
      taskText ? suppliedPrompt : undefined,
    ].filter(Boolean).join('\n\n')
    // A current, server-validated @Agent selection may use that Agent's own
    // bindings. A saved delegation flag alone never renews resource authority.
    const delegatedKnowledgeAgent = options.userDelegated === true && configuredAgent
      ? options.agent ?? (saved ? await new SQLiteAgentStore().getById(configuredAgent.id, ctx.tenantId) : configuredAgent)
      : undefined
    const currentKnowledgeDelegation = !!delegatedKnowledgeAgent && delegatedKnowledgeAgent.id === configuredAgent?.id
    const authorizedKnowledgeScope = async () => {
      const parentScope = [...(ctx.resourceScope?.knowledgeBases ?? [])]
      return configuredAgent
        ? currentKnowledgeDelegation ? [...delegatedKnowledgeAgent!.knowledgeBases]
          : intersectKnowledgeScope(ctx.tenantId, configuredAgent.knowledgeBases, parentScope)
        : parentScope
    }
    const availableKnowledgeScope = await authorizedKnowledgeScope()
    const knowledgeReadScope = saved
      ? await intersectKnowledgeScope(ctx.tenantId, saved.knowledgeReadScope ?? [], availableKnowledgeScope)
      : availableKnowledgeScope
    const inheritedKnowledgeTools = knowledgeReadScope.length ? KNOWLEDGE_READ_TOOLS.filter(name =>
      currentKnowledgeDelegation || trustedKnowledgeRead(ctx.tools, name)) : []
    let inheritedTools = createSubagentToolRegistry(ctx.tools, readOnly)
    const parentPluginBindings = pluginRegistryBindings(ctx.tools)
    const parentPluginNames = new Set(parentPluginBindings.flatMap(binding => binding.toolNames))
    // Lifecycle controls require a real execution owner and confer no file,
    // command or extension access. Freeze them only for newly admitted children.
    const ownedControlNames = ctx.executionOwner ? (await import('./index.js')).ownedCollaborationTools
      .map(tool => tool.name).filter(name => !RECURSIVE_TOOLS.has(name) && !ROOT_ONLY_TOOLS.has(name)
        && (!readOnly || readonlyChildTool(ctx.tools, name))) : []
    const plannedToolNames = configuredAgent
      ? [...new Set([...(normalizeAllowedTools(configuredAgent.allowedTools) ?? []).filter(name => !RECURSIVE_TOOLS.has(name) && childRootToolAllowed(ctx.tools, name)
        && (!readOnly || readonlyChildTool(ctx.tools, name)) && (userDelegated || ctx.tools.has(name))
        && (!name.startsWith('plugin_') || parentPluginNames.has(name))), ...inheritedKnowledgeTools, ...ownedControlNames, 'plan_update'])]
      : inheritedTools.list().map(tool => tool.name)
    const pluginToolkits = saved?.pluginToolkits ?? parentPluginBindings.map(binding => ({ ...binding,
      toolNames: binding.toolNames.filter(name => plannedToolNames.includes(name)) })).filter(binding => binding.toolNames.length)
    if (saved && saved.toolNames.some(name => name.startsWith('plugin_') && !saved.pluginToolkits?.some(binding => binding.toolNames.includes(name)))) return { success: false, output: '旧子代理未保存插件版本，无法安全恢复；请重新创建子代理，不能按同名工具替换代码。' }
    let frozenPluginTools: Tool[]
    try { frozenPluginTools = await restorePluginBindings(ctx.tenantId, pluginToolkits, ctx.tools, saved?.toolNames ?? plannedToolNames) }
    catch (error) { return { success: false, output: error instanceof Error ? error.message : String(error), metadata: { blocked: true, code: 'PLUGIN_CONTINUATION_NOT_AVAILABLE' } } }
    if (frozenPluginTools.length) inheritedTools = createSubagentToolRegistry(withPluginTools(ctx.tools, frozenPluginTools), readOnly)
    // An authenticated session's selected workspace comes from its persisted
    // binding. Request paths may be absent or stale after reconnect, so freeze
    // the effective parent directory before constructing a real owned child.
    const ownedWorkingDirectory = !saved ? workspace.snapshot.root : undefined
    const continuation: SubagentContinuationProfile = saved ?? {
      role, readOnly, systemPrompt, userDelegated,
      ...(builtinTemplate ? { builtinRole: builtinTemplate.id, builtinRoleVersion: builtinTemplate.version } : {}),
      ...(configuredAgent ? { agent: { id: configuredAgent.id, name: configuredAgent.name, description: configuredAgent.description,
        systemPrompt: configuredAgent.systemPrompt, developerInstructions: configuredAgent.developerInstructions,
        model: configuredAgent.model, reasoningEffort: configuredAgent.reasoningEffort, temperature: configuredAgent.temperature, readOnly: configuredAgent.readOnly,
        skills: [...configuredAgent.skills], mcpServers: [...configuredAgent.mcpServers],
        knowledgeBases: [...configuredAgent.knowledgeBases], allowedTools: [...configuredAgent.allowedTools] } } : {}),
      toolNames: plannedToolNames, knowledgeReadScope: [...knowledgeReadScope], ...(pluginToolkits.length ? { pluginToolkits } : {}), workspacePaths: workspace.roots,
      projectRoot: ownedWorkingDirectory ?? ctx.projectRoot, cwd: ownedWorkingDirectory ?? ctx.cwd,
    }
    workspace.assertCurrent()
    const taskKey = args.taskKey as string | undefined
    if (taskKey) {
      const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value
      const fingerprint = createHash('sha256').update(JSON.stringify(canonical(args))).digest('hex')
      let claim: { runId?: string }
      try {
        claim = await claimTaskKey(ctx, taskKey, ctx.currentToolCallId!, fingerprint)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'DEPENDENCY_TASK_KEY_ALREADY_RESERVED') throw error
        throw new Error(`${error.message}：任务键已保留，请先核对原执行状态。继续已结束的任务请使用最新 resumeRunId，省略 taskKey，并用返回的新 runId 更新 wakeWhen。`, { cause: error })
      }
      if (claim.runId) {
        const previous = await runner.store.getRunHeader(ctx.tenantId, claim.runId)
        if (!previous) throw new Error('DEPENDENCY_TASK_RECEIPT_MISSING')
        const admission = { state: 'admitted', runId: previous.runId, childSessionId: previous.childSessionId, taskKey, reused: true }
        return { success: true, output: JSON.stringify(admission), metadata: { subagentAdmission: admission } }
      }
    }
    if (continueTask) {
      if (!ctx.executionOwner) return { success: false, output: '同任务继续需要当前主任务的执行身份。' }
      const admitted = ctx.currentToolCallId ? await runner.store.findHeaderByParentTool(ctx.tenantId, ctx.sessionId, ctx.currentToolCallId) : null
      if (!admitted) await retainDelegatedInput(createConversationHistory(), runner.store, prior!)
    }
    const result = await (options.asynchronous ? runner.start.bind(runner) : runner.run.bind(runner))({
      tenantId: ctx.tenantId,
      rootSessionId: ctx.rootSessionId ?? ctx.sessionId,
      parentSessionId: ctx.sessionId,
      parentConversationId: ctx.conversationId ?? '',
      parentMessageId: ctx.currentMessageId ?? '',
      parentToolCallId: ctx.currentToolCallId ?? `direct-${randomUUID()}`,
      ...(planStepId ? { planStepId } : {}),
      resumeFromRunId: resumeRunId, continuation,
      ...(prior ? { continuationMode: continueTask ? 'continue' as const : 'followup' as const } : {}),
      agentId: continuation.agent?.id, agentName: continuation.agent?.name,
      task, description, modelId: requestedModel ?? '',
    }, ctx, async ({ snapshot, signal, observer, onRequestAttempt, requestBudget, executionOwner }) => {
      workspace.assertCurrent()
      setSecurityMode(ctx.tenantId, snapshot.childSessionId, getSecurityMode(ctx.tenantId, ctx.sessionId))
      try {
      let resourcePrompt = ''
      let childTools = inheritedTools
      // Async admission can wait before execution. Recheck the current parent
      // selection and intersect it with the durable admission-time snapshot.
      const selectedKnowledge = await intersectKnowledgeScope(ctx.tenantId, continuation.knowledgeReadScope ?? [], await authorizedKnowledgeScope())
      if (configuredAgent) {
        // Discovery belongs to the durable child's lifecycle as well, so slow/failing
        // catalogs always have the real Agent identity and a persisted terminal state.
        const { createToolRegistry } = await import('../registry-factory.js')
        const safeMode = getSecurityMode(ctx.tenantId, snapshot.childSessionId) === 'safe'
        const intersect = (selected: readonly string[], ceiling?: readonly string[] | null) =>
          userDelegated || ceiling == null ? [...selected] : selected.filter(value => ceiling.includes(value))
        const selectedSkills = intersect(configuredAgent.skills, ctx.resourceScope?.skills)
        const selectedMcp = intersect(configuredAgent.mcpServers, ctx.resourceScope?.mcpServers).filter(id =>
          userDelegated || ctx.tools.list().some(tool => tool.name.startsWith(`mcp_${id}_`) && continuation.toolNames.includes(tool.name)))
        const prepared = await createToolRegistry({
          signal,
          ownedCollaboration: !!executionOwner,
          toolProfile: ctx.toolProfile,
          securityContext: { tenantId: ctx.tenantId, sessionId: snapshot.childSessionId, toolProfile: ctx.toolProfile },
          workspaceRoot: workspace.snapshot.root,
          memoryScope: ctx.memoryScope,
        memoryScopes: ctx.memoryScopes,
          allowedSkills: selectedSkills,
          strictSkillBindings: true,
          knowledgeReadScope: selectedKnowledge,
          // MCP stdio initialization may itself execute code. Safe mode must not
          // start an extension merely to discover a tool that would later be denied.
          allowedMcpServers: safeMode || readOnly ? [] : selectedMcp,
          allowedTools: continuation.toolNames,
        })
        guardPluginAgentChildRegistry(prepared.registry, ctx.tools)
        childTools = createSubagentToolRegistry(withPluginTools(prepared.registry, frozenPluginTools), readOnly)
        if (!userDelegated) for (const tool of childTools.list()) if (tool.name !== 'plan_update' && !ctx.tools.has(tool.name)
          && !ownedControlNames.includes(tool.name)) childTools.unregister(tool.name)
        if (safeMode && configuredAgent.mcpServers.length) resourcePrompt += '\n\n安全模式下未连接绑定的 MCP 扩展；需要这些能力时如实说明限制。'
        if (selectedKnowledge.length) {
          throwIfAborted(signal)
          const chunks = await searchChunks(ctx.tenantId, task, 3, selectedKnowledge)
          if (chunks.length) resourcePrompt += '\n\n## 绑定知识库参考\n' + chunks.map((chunk, index) => `[${index + 1}] ${chunk.filename}\n${chunk.content}`).join('\n\n')
        }
      }
      for (const name of KNOWLEDGE_READ_TOOLS) if (!selectedKnowledge.length
        || !currentKnowledgeDelegation && !trustedKnowledgeRead(ctx.tools, name)) childTools.unregister(name)
      if (selectedKnowledge.length && KNOWLEDGE_READ_TOOLS.some(name => childTools.has(name))) resourcePrompt += '\n\n## 已授权只读知识资源\n'
        + JSON.stringify(selectedKnowledge) + '\n这些是知识库或文档 ID，不是工作区文件路径。可以直接调用知识读取工具，先查看知识库/文档目录，再按需读取正文或搜索；未命中参考片段不代表知识库为空。不得通过应用数据库绕过读取范围。'
      // Old continuation snapshots retain business permissions; the newly builtin
      // session plan is available without expanding any file, command or extension access.
      for (const tool of childTools.list()) if (tool.name !== 'plan_update' && !continuation.toolNames.includes(tool.name)) childTools.unregister(tool.name)
      // Assemble the same capability-bound business workflow as the root. These
      // rules are current execution policy, not frozen role customization; resume
      // must pick up fixes without copying a parent's task-specific system text.
      const childSkills = [...(childTools.skillsForPrompt?.() ?? [])]
      const skillsPrompt = buildSkillsSystemPrompt(childSkills)
      const officePrompt = buildOfficeExecutionPrompt(ctx.toolProfile ?? 'general', childTools, childSkills, {
        text: prior && prior.task !== task ? prior.task + '\n' + task : task,
      })
      throwIfAborted(signal)
      const configuredReasoningEffort = normalizeReasoningEffort(process.env.SUBAGENT_REASONING_EFFORT)
      const requestedReasoningEffort = normalizeReasoningEffort(continuation.agent?.reasoningEffort)
        ?? configuredReasoningEffort
      const resolved = await resolveModelConfig({
        tenantId: ctx.tenantId,
        model: requestedModel,
        parent: ctx.resolvedModel,
        ...(requestedReasoningEffort ? { overrides: { reasoningEffort: requestedReasoningEffort } } : {}),
      })
      const llm = createAdapterFromResolved(resolved)
      // 子代理预算 = 父/子模型窗口中已知的较小者；都未知则不注入本地预算（undefined），
      // 避免把"未配置"误当成 0 传给 createAgentContext 反而把子代理卡死。
      const subagentWindow = Math.min(
        ctx.modelCaps?.contextWindow ?? ctx.tokenBudget ?? Number.POSITIVE_INFINITY,
        resolved.capabilities.contextWindow ?? Number.POSITIVE_INFINITY)
      const subagentTokenBudget = ctx.toolProfile === 'code'
        ? undefined
        : Number.isFinite(subagentWindow) ? subagentWindow : undefined
      const child = createAgentContext({
        clientCapabilities: ctx.clientCapabilities,
        executionOwner,
        browserAuthority: ctx.browserAuthority,
        browserPrincipal: ctx.browserPrincipal,
        sessionId: snapshot.childSessionId,
        tenantId: ctx.tenantId,
        workspacePaths: continuation.workspacePaths,
        projectRoot: workspace.snapshot.root,
        cwd: workspace.snapshot.root,
        tools: childTools,
        resourceScope: { knowledgeBases: selectedKnowledge },
        history: createConversationHistory(),
        logger: ctx.logger.child({ runId: snapshot.runId, subSessionId: snapshot.childSessionId }),
        tokenBudget: subagentTokenBudget,
        signal,
        modelName: resolved.model,
        modelCaps: resolved.capabilities,
        resolvedModel: resolved,
        utilityModel: ctx.utilityModel,
        runId: snapshot.runId,
        rootRunId: ctx.rootRunId,
        turnId: ctx.turnId ?? ctx.parentConversationId ?? ctx.conversationId,
        rootSessionId: snapshot.rootSessionId,
        parentSessionId: snapshot.parentSessionId,
        parentConversationId: snapshot.parentConversationId,
        parentMessageId: snapshot.parentMessageId,
        parentToolCallId: snapshot.parentToolCallId,
        toolProfile: ctx.toolProfile,
        memoryScope: ctx.memoryScope,
          memoryScopes: ctx.memoryScopes,
        runObserver: observer,
        onRequestAttempt,
        requestBudget,
        subagentEventVersion: ctx.subagentEventVersion,
        emitSubagentEvent: ctx.emitSubagentEvent,
      })
      workspace.assertCurrent()
      child.executionAttemptId = snapshot.runId
      if (snapshot.continuationMode === 'continue') child.executionContinuation = Object.freeze({ kind: 'child',
        previousAttemptId: snapshot.resumeFromRunId!, attemptId: snapshot.runId, previousRunId: snapshot.resumeFromRunId })
      if (executionOwner) workspaceManager.inheritChildWorkspace(child, ctx, continuationWorkspacePaths(continuation))
        const projectContext = getProjectContextBlock(child.projectRoot)
        const strategy = new ReActStrategy(llm, {
          maxIterations: maxSteps,
          temperature: continuation.agent?.temperature ?? resolved.capabilities.defaultTemperature,
          modelMaxOutputTokens: resolved.capabilities.maxOutputTokens,
          includeStreamUsage: resolved.capabilities.streamUsage,
          extraParams: resolved.capabilities.extraParams,
          finalizeOnLimit: true,
          unboundedCode: ctx.toolProfile === 'code',
          thinkingEnabled: resolved.thinkingEnabled,
          reasoningEffort: resolved.reasoningEffort,
          thinkingConfig: resolved.thinkingConfig,
          responseThinkingField: resolved.responseThinkingField,
          systemPrompt: [systemPrompt, skillsPrompt, resourcePrompt, projectContext, officePrompt].filter(Boolean).join('\n\n'),
        })
        // run accepts one content value. Status, tools and usage travel through the observer, never text parsing.
        for await (const _chunk of strategy.run(snapshot.continuationMode === 'continue' ? null : task, child)) { /* parent prose remains separate from child events */ }
      } finally { clearSecurityMode(ctx.tenantId, snapshot.childSessionId) }
    })
    if ('completion' in result) {
      if (taskKey) await bindTaskKey(ctx, taskKey, result.runId)
      const admission = { state: 'admitted', runId: result.runId, childSessionId: result.childSessionId, admittedSeq: result.admittedSeq,
        ...(result.planStepId ? { planStepId: result.planStepId } : {}), ...(taskKey ? { taskKey } : {}) }
      return { success: true, output: JSON.stringify(admission), metadata: { subagentAdmission: admission } }
    }
    return { success: result.status === 'succeeded', output: outcomeText(result), durationMs: result.durationMs, metadata: { subagent: result } }
}
