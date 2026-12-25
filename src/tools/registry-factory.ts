import { isDelegatedImageTool } from '../core/image-generation/delegated-tool.js'
import {
  isDelegatedVideoTool,
  isDelegatedAudioTtsTool,
  isDelegatedAudioTranscriptionTool,
  isDelegatedAudioMusicTool,
} from '../core/media-generation/delegated-tools.js'
import { effectiveMemoryScopes } from '../middleware/memory/policy.js'
/**
 * 统一工具注册工厂
 *
 * 所有路由（chat / messages / tools）都通过此函数创建一致的 ToolRegistry。
 * 新增或移除工具只需修改这一处。
 */
import { ToolRegistry } from '../core/tool-registry/index.js'
import type { Tool, AgentContext } from '../core/agent-context/index.js'
import { trustBuiltinTool } from '../security/tool-policy.js'
import { normalizeAllowedTools, normalizeToolName, RESERVED_SERVICE_TOOL_NAMES, type ToolProfile } from './tool-profile.js'
import { isDefaultTool, REMOVED_TOOL_NAMES } from './tool-exposure.js'
import { compactBuiltinToolDefinition } from './model-tool-definitions.js'
import { loadToolsTool } from './model-tool-loading.js'
import { assertToolkitPermissions, normalizeToolkits, toolkitToolNames, MANAGEMENT_TOOL_NAMES } from './toolkits.js'
import { createSkillManagementTools } from './skill/management-tools.js'
import { createKnowledgeManagementTools, createKnowledgeReadTools } from './knowledge/management-tools.js'
import { createMcpManagementTools } from './mcp/management-tools.js'
import { createPluginManagementTools } from '../plugins/management-tools.js'
import { createAutoDiscoverablePluginTools, createSelectedPluginTools } from '../plugins/catalogue.js'
import { bindPluginRegistry } from '../plugins/identity.js'
import { skillsRegistry } from '../skills/index.js'
import {
  listFilesTool,
  deleteFileTool,
  createDirTool,
  readFileTool,
  writeFileTool,
  editFileTool,
} from './file/index.js'
import { officeDocumentTool, officeInspectTool } from './office/index.js'
import { officeEnvironmentTool } from './office/environment.js'
import { cmdTool, commandJobTools, commandWaitTools } from './cmd/index.js'
import { askUserTool } from './ask-user/index.js'
import { createMemoryTools } from './memory/index.js'
import { registerMCPTools } from './mcp/loader.js'
import { createMcpCapabilityTools } from './mcp/capability-tools.js'
import { mcpSessionPool } from './mcp/session-pool.js'
import { createSkillTools, runSkillScriptTool } from './skill/index.js'
import { createBoundSkillScriptTool } from './skill/bound-skill-script.js'
import { globTool } from './search/glob-tool.js'
import { grepTool } from './search/grep-tool.js'
import { todoTools } from './todo/todo-tool.js'
import { cronTools } from './cron/cron-tool.js'
import { taskControlTools } from './task/task-tool.js'
import { subagentTools, readonlySubagentTools, ownedCollaborationTools } from './subagent/index.js'
import { isCollaboratorDispatch } from '../core/subagent/collaborator-dispatch-identity.js'
import { webFetchTool } from './web-fetch/index.js'
import { httpRequestTool } from './http-request/index.js'
import { searchHistoryTool } from './get-context/search-history-tool.js'
import { createAgentTools } from './agent/index.js'
import type { InlineAgent } from './agent/index.js'
import { lspDiagnoseTool } from './lsp/index.js'
import { codegraphTool } from './codegraph/index.js'
import { browserTools, BROWSER_READONLY_TOOLS } from './browser/browser-tools.js'
import { desktopTools, DESKTOP_READONLY_TOOLS, DESKTOP_TOOL_NAMES, isDesktopCuaEnabled } from './desktop/index.js'
import { isManagedChildTenant } from '../auth/account-scope.js'
import { workbenchTools } from './workbench/index.js'
import { deliverFilesTool, reportArtifactsTool } from './results/index.js'
import type { ExternalSkill } from '../skills/external-loader.js'
import { loadBuiltinOfficeSkills } from '../skills/builtin-office.js'
import {
  resolveDefaultAllowedTools,
  runOSMSelfCheck,
  logOSMSelfCheck,
} from '../core/osm.js'
import { logger } from '../observability/index.js'
import { throwIfAborted } from '../core/utils/abort.js'

export interface RegistryFactoryOptions {
  /** Cancels request-owned discovery before an Agent has been admitted. */
  signal?: AbortSignal
  securityContext?: Pick<AgentContext, 'tenantId' | 'sessionId' | 'toolProfile'>
  /** Admits only the engine-owned image tool into this root registry, still subject to both explicit tool ceilings. */
  delegatedImageRequested?: boolean
  /** Admits only the engine-owned delegated video/audio tools into this root registry. */
  delegatedVideoRequested?: boolean
  delegatedAudioTtsRequested?: boolean
  delegatedAudioTranscriptionRequested?: boolean
  delegatedAudioMusicRequested?: boolean
  /** Project root used to resolve project-scoped MCP configuration. */
  workspaceRoot?: string
  /** New runs use general; historical records may still carry the old profile. */
  toolProfile?: ToolProfile
  /** Explicit root-session capability selections; never inherited by child registries. */
  toolkits?: readonly string[]
  /** Server-resolved bound Agent ceiling, before legacy request-level overrides. */
  toolkitAllowedTools?: readonly string[] | null
  /** Server-resolved data selection. Grants only trusted readers for these resources, like attached content. */
  knowledgeReadScope?: readonly string[] | null
  /** Configuration screens need selectable tools; execution defaults stay lean. Never accept this from chat input. */
  toolExposure?: 'runtime' | 'catalogue'
  /** Server-only: verified explicit collaborators require controls for their existing owned executions. */
  ownedCollaboration?: boolean
  /** Explicit memory extension for a conversation, independent of the programming profile. */
  memoryScope?: import('../storage/memory/settings.js').MemoryMode
  memoryScopes?: readonly import('../storage/memory/types.js').MemoryScope[]
  /** 允许的 skill 列表，undefined = 全部，[] = 全部，传入列表则过滤 */
  allowedSkills?: string[] | null
  /** Custom-Agent bindings are exact: [] exposes no external skills, rather than the legacy all-skills default. */
  strictSkillBindings?: boolean
  /** undefined/null 使用精简默认集；列表显式选择 profile 支持的能力；[] 仅保留 session 内建计划。 */
  allowedTools?: string[] | null
  /** undefined/null discovers all configured MCP servers; [] disables MCP; IDs narrow both local and inline servers. */
  allowedMcpServers?: string[] | null
  /**
   * 客户端透传的内联 Skill 列表（请求级；典型场景：桌面客户端把
   * 本地安装的 skill 在 chat 请求时一同下发）
   *
   * 行为：
   *   - 转换为 ExternalSkill 后追加到 externalSkills 列表
   *   - 与 SKILLS_ROOT 已有的 skill 按 name 去重（已有的优先，避免覆盖文件实现）
   *   - inlineSkill 没有真实 skillMdPath，调用 run_skill_script 会失败
   *     （Phase B 仅做"能力可见"，工具实际执行待 Phase C 实现）
   */
  inlineSkills?: Array<{
    id: string
    name: string
    description?: string
    promptContent?: string
    version?: string
  }>
  /**
   * 客户端透传的内联 MCP server 配置（请求级临时挂载）
   *
   * 行为：
   *   - 支持 stdio / http / sse / streamableHttp；stdio 子进程由引擎
   *     按本次请求临时启动，不写入配置文件。
   *   - 在 mcp loader 已注册的 server 之外追加这些 inline server
   *   - 连接失败的 inline server 仅 warn，不阻断 chat 流程
   */
  inlineMcpServers?: Array<{
    id: string
    name: string
    transportType: 'stdio' | 'sse' | 'http' | 'streamableHttp'
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    disabledTools?: string[]
    timeoutMs?: number
  }>
  /**
   * 客户端透传的内联 Agent 列表（请求级；用户端把用户 agent 列表随请求下发）。
   *
   * 行为：
   *   - agent_list / agent_get 工具合并本地 DB agents 与 inlineAgents 一起返回
   *   - 本地 DB agent 优先（按 id 去重）
   *   - inline agents 为只读，不参与写操作（agent_create 等仍写本地 DB）
   */
  inlineAgents?: InlineAgent[]
}

/**
 * 创建并返回一个已注册所有内置工具的 ToolRegistry。
 * 同时返回 skillsPrompt（供 system prompt 使用）和实际注册的 skills 列表。
 */
export interface ToolCategories {
  builtinTools: string[]
  mcpTools: string[]
  skillTools: string[]
}

export async function createToolRegistry(opts: RegistryFactoryOptions = {}): Promise<{
  registry: ToolRegistry
  externalSkills: ExternalSkill[]
  toolCategories: ToolCategories
}> {
  throwIfAborted(opts.signal)
  const profile = opts.toolProfile ?? 'general'
  const explicitAllowedTools = normalizeAllowedTools(opts.allowedTools)
  const managementCeiling = normalizeAllowedTools(opts.toolkitAllowedTools)
  const toolkits = normalizeToolkits(opts.toolkits, profile) ?? []
  assertToolkitPermissions(toolkits, opts.toolkitAllowedTools, explicitAllowedTools)
  const toolkitNames = new Set(toolkitToolNames(toolkits))
  const tenantId = opts.securityContext?.tenantId ?? 'default'
  const selectedPluginTools = await createSelectedPluginTools(tenantId, toolkits, [opts.toolkitAllowedTools, explicitAllowedTools], undefined, { followLatest: true })
  const selectedPluginIds = new Set(selectedPluginTools.flatMap(tool => tool.pluginId ? [tool.pluginId] : []))
  const autoPluginTools = await createAutoDiscoverablePluginTools(tenantId, selectedPluginIds, [opts.toolkitAllowedTools, explicitAllowedTools])
  const allPluginTools = [...selectedPluginTools, ...autoPluginTools]
  for (const tool of selectedPluginTools) toolkitNames.add(tool.name)
  const agentTools = createAgentTools(opts.inlineAgents ?? [])
  const skillManagementTools = createSkillManagementTools()
  const knowledgeManagementTools = createKnowledgeManagementTools()
  const knowledgeReadTools = profile === 'general' && opts.knowledgeReadScope?.length ? createKnowledgeReadTools(opts.knowledgeReadScope) : []
  const knowledgeReaders = new Set(knowledgeReadTools)
  const knowledgeReaderNames = new Set(knowledgeReadTools.map(tool => tool.name))
  const pluginManagementTools = createPluginManagementTools()
  const mcpManagementTools = createMcpManagementTools()
  const managementImplementations = new Set([...agentTools, ...skillManagementTools, ...knowledgeManagementTools, ...knowledgeReadTools, ...pluginManagementTools, ...mcpManagementTools, ...cronTools])
  const pluginImplementations = new Set(allPluginTools)
  const defaultExposure = opts.toolExposure !== 'catalogue' && explicitAllowedTools === undefined
  const memoryTools = createMemoryTools()
  const memoryEnabled = effectiveMemoryScopes({ ...opts, toolProfile: profile }).length > 0
  const serviceImplementations = new Set([...memoryTools, officeDocumentTool, officeEnvironmentTool])
  const internalPlanTools = new Set(todoTools.filter(tool => tool.name === 'plan_update'))
  const ownedControls = new Set(opts.ownedCollaboration ? ownedCollaborationTools : [])
  const ownedControlNames = new Set([...ownedControls].map(tool => tool.name))
  const desktopImplementations = new Set(desktopTools)
  const desktopCuaAdmitted =
    process.platform === 'win32'
    && isDesktopCuaEnabled()
    && !isManagedChildTenant(opts.securityContext?.tenantId ?? '')
  const registry = new ToolRegistry(tool => {
    // Normalize aliases in saved selections only. An extension cannot claim a reserved
    // name just because its trusted implementation is disabled or not registered yet.
    if (normalizeToolName(tool.name) !== tool.name) return false
    if (RESERVED_SERVICE_TOOL_NAMES.has(tool.name) && !serviceImplementations.has(tool)) return false
    if (tool.name === 'generate_image') return opts.delegatedImageRequested === true && isDelegatedImageTool(tool)
      && (!managementCeiling || managementCeiling.includes(tool.name)) && (!explicitAllowedTools || explicitAllowedTools.includes(tool.name))
    if (tool.name === 'generate_video') return opts.delegatedVideoRequested === true && isDelegatedVideoTool(tool)
      && (!managementCeiling || managementCeiling.includes(tool.name)) && (!explicitAllowedTools || explicitAllowedTools.includes(tool.name))
    if (tool.name === 'generate_audio') return opts.delegatedAudioTtsRequested === true && isDelegatedAudioTtsTool(tool)
      && (!managementCeiling || managementCeiling.includes(tool.name)) && (!explicitAllowedTools || explicitAllowedTools.includes(tool.name))
    if (tool.name === 'transcribe_audio') return opts.delegatedAudioTranscriptionRequested === true && isDelegatedAudioTranscriptionTool(tool)
      && (!managementCeiling || managementCeiling.includes(tool.name)) && (!explicitAllowedTools || explicitAllowedTools.includes(tool.name))
    if (tool.name === 'generate_music') return opts.delegatedAudioMusicRequested === true && isDelegatedAudioMusicTool(tool)
      && (!managementCeiling || managementCeiling.includes(tool.name)) && (!explicitAllowedTools || explicitAllowedTools.includes(tool.name))
    if ((tool.source === 'plugin' || tool.name.startsWith('plugin_')) && !pluginImplementations.has(tool) && !managementImplementations.has(tool)) return false
    if (MANAGEMENT_TOOL_NAMES.has(tool.name) && !managementImplementations.has(tool)) return false
    // A structured resource selection grants data access, independently of the
    // configuration-management package. Never grant a same-named extension.
    if (knowledgeReaders.has(tool)) return true
    if (MANAGEMENT_TOOL_NAMES.has(tool.name) && managementCeiling && !managementCeiling.includes(tool.name)) return false
    if (REMOVED_TOOL_NAMES.has(tool.name)) return false
    if (tool.name === 'collaborator_dispatch') return !!opts.ownedCollaboration && isCollaboratorDispatch(tool)
    // Planning changes only the current session's durable state. Trust its builtin
    // implementation, rather than a matching extension name, outside business allowlists.
    if (tool.name === 'plan_update') return internalPlanTools.has(tool)
    // Definition loading reveals only this registry's existing capabilities.
    if (tool.name === 'load_tools') return tool === loadToolsTool
    // Only these exact builtin implementations can cross the business allowlist.
    if (ownedControlNames.has(tool.name)) return ownedControls.has(tool)
    // Controlled Windows Desktop CUA tools: only admitted for builtin implementations when explicitly enabled on win32 for non-managed root contexts.
    if (DESKTOP_TOOL_NAMES.has(tool.name)) {
      if (!desktopCuaAdmitted || !desktopImplementations.has(tool) || tool.source === 'plugin') return false
      if (managementCeiling && !managementCeiling.includes(tool.name)) return false
      return explicitAllowedTools === undefined || explicitAllowedTools.includes(normalizeToolName(tool.name))
    }
    // Apply this at insertion so built-in skills and late registrations cannot
    // accidentally restore optional legacy/service tools to ordinary runs.
    if (defaultExposure && !isDefaultTool(tool.name) && !toolkitNames.has(tool.name) && !pluginImplementations.has(tool)) return false
    return explicitAllowedTools === undefined || explicitAllowedTools.includes(normalizeToolName(tool.name))
  })

  // ── Tool category tracking ────────────────────────────────────────────
  const builtinTools: string[] = []
  const skillTools: string[] = []

  /** Helper: register a tool into the registry and track it as builtin */
  const registerBuiltin = (tool: Tool) => {
    const readOnly = [readFileTool, listFilesTool, globTool, grepTool, searchHistoryTool, officeEnvironmentTool, officeInspectTool, loadToolsTool,
      ...commandJobTools.filter(candidate => candidate.name === 'command_output'), ...commandWaitTools].includes(tool)
    const browserReadOnly = browserTools.includes(tool) && BROWSER_READONLY_TOOLS.has(tool.name)
    const desktopReadOnly = desktopTools.includes(tool) && DESKTOP_READONLY_TOOLS.has(tool.name)
    const workbenchReadOnly = workbenchTools.includes(tool) && tool.name === 'workbench_context'
    const mode = tool.name === 'subagent' && subagentTools.includes(tool) ? 'subagent'
      : readOnly || browserReadOnly || desktopReadOnly || workbenchReadOnly || knowledgeReaders.has(tool) || readonlySubagentTools.includes(tool)
        || pluginManagementTools.includes(tool) && tool.name === 'plugin_get_template' ? 'readonly' : 'serial'
    // Observation keeps its readonly batch semantics, while trusted joins and
    // cancellation never hold the ordinary slot needed by child execution.
    const orchestration = subagentTools.includes(tool) && (tool.name === 'subagent_wait' || tool.name === 'subagent_cancel')
    registry.register(trustBuiltinTool(tool, mode, { orchestration }), compactBuiltinToolDefinition(tool))
    if (registry.has(tool.name)) builtinTools.push(tool.name)
  }

  // 技能工具名称（需要随自定义技能自动添加）
  const skillToolNames = ['list_skills', 'get_skill', 'run_skill_script']
  // 获取所有自定义技能名称/ID（含本地 SKILLS_ROOT 与客户端透传的 inlineSkills）
  // 注意：allowedSkills 白名单里可能是 skill 目录名/ID，也可能是显示名。
  // 为支持两种匹配方式，这里同时收集 name 和 id。
  const externalSkillNames = skillsRegistry.getSkills(opts.workspaceRoot).map(s => s.name)
  const inlineSkillNamesAndIds = Array.isArray(opts.inlineSkills)
    ? opts.inlineSkills.filter(s => s && s.name).flatMap(s => s.id ? [s.name, s.id] : [s.name])
    : []
  const allSkillNames = [...externalSkillNames, ...inlineSkillNamesAndIds]
  // 检查是否选择了自定义技能（本地或客户端 inline）
  // allowedSkills 元素可能是 skill name 或 skill id，两者都需要匹配
  const hasExternalSkill = opts.allowedSkills && opts.allowedSkills.length > 0 &&
    opts.allowedSkills.some(s => allSkillNames.includes(s))

  // ── Superpower 默认工具过滤（优先于技能合并）────────────────────────────
  // 当调用方没有显式指定 allowedTools 时，根据 superpower 开关决定默认工具集：
  //   ON  → 全量工具（undefined，走现有全注册逻辑）
  //   OFF → 仅核心工具（安全省 token）
  let effectiveAllowedTools = opts.toolExposure === 'catalogue'
    ? explicitAllowedTools
    : normalizeAllowedTools(resolveDefaultAllowedTools(opts.allowedTools))

  // 计算 effectiveAllowedTools：如果选择了自定义技能，自动添加技能工具
  //
  // ⚠️ 修复一个隐藏已久的 bug：以前当 effectiveAllowedTools === undefined 时
  //   会被错误地赋值为 `[...skillToolNames]`，导致"全量工具"被收窄为"仅 skill 三件套"。
  //   实际含义：undefined = 全量（shouldRegister 对所有工具返回 true），
  //   skill 工具本身已经在全量集合内，无需显式列出。继续保持 undefined 即可。
  //   这一 bug 在 superpower ON + 选了外部 skill 的场景下最明显：
  //   承诺"全量工具可用"但 Agent 突然失去了 run_command / web_fetch 等能力。
  if (profile === 'general' && hasExternalSkill) {
    if (effectiveAllowedTools === undefined || effectiveAllowedTools === null) {
      // 保持 undefined：全量工具已经包含 skill 工具，无需窄化
      // (prev bug: effectiveAllowedTools = [...skillToolNames])
    } else if (effectiveAllowedTools.length > 0) {
      effectiveAllowedTools = [...new Set([...effectiveAllowedTools, ...skillToolNames])]
    }
    // effectiveAllowedTools.length === 0 → 调用方显式要求"无工具"，保持空数组
  }

  const shouldRegister = (toolName: string): boolean => {
    // OSM is a default tool selection, not an explicit toolkit opt-in.
    // The registry insertion gate still enforces profile and Agent/request ceilings.
    if (toolkitNames.has(toolName)) return true
    if (toolName === 'plan_update') return true
    if (ownedControlNames.has(toolName)) return true
    // undefined / null = 未配置，加载全部工具
    if (effectiveAllowedTools === undefined || effectiveAllowedTools === null) return true
    // 空数组 = Agent 明确禁用业务工具；内建计划不属于业务权限
    if (effectiveAllowedTools.length === 0) return false
    return effectiveAllowedTools.includes(normalizeToolName(toolName))
  }

  // 2. 文件工具（read_file / write_file / edit_file / list_files / delete_file / create_dir）
  // 支持格式：JSON, CSV, XLSX, XLS, PDF, DOC, DOCX, 代码, 文本
  const fileTools = [
    readFileTool,
    writeFileTool,
    editFileTool,
    listFilesTool,
    deleteFileTool,
    createDirTool,
  ]
  fileTools.forEach(t => {
    if (shouldRegister(t.name)) registerBuiltin(t)
  })

  // Office mutation stays general-only; reading product handoffs is shared by both profiles.
  if (profile === 'general' && shouldRegister(officeDocumentTool.name)) registerBuiltin(officeDocumentTool)
  if (shouldRegister(officeInspectTool.name)) registerBuiltin(officeInspectTool)
  if (profile === 'general' && shouldRegister(officeEnvironmentTool.name)) registerBuiltin(officeEnvironmentTool)

  // 3. 命令行工具
  if (shouldRegister(cmdTool.name)) registerBuiltin(cmdTool)
  commandJobTools.forEach(tool => { if (shouldRegister(tool.name)) registerBuiltin(tool) })
  commandWaitTools.forEach(tool => { if (shouldRegister(tool.name)) registerBuiltin(tool) })

  // 4. Explicit capability selection also applies to interactive tools in unattended runs.
  if (shouldRegister(askUserTool.name)) registerBuiltin(askUserTool)

  // Memory requires an authorized scope in addition to the tool selection.
  if (memoryEnabled) memoryTools.forEach(t => {
    if (shouldRegister(t.name)) registerBuiltin(t)
  })

  // 6. 外部 Skill 工具（按 allowedSkills 过滤；合并 inlineSkills）
  let externalSkills = skillsRegistry.getSkills(opts.workspaceRoot)

  // ── 合并客户端透传的 inline skill ────────────────────────────────────────
  // 策略：本地 SKILLS_ROOT 已有的 name 优先（保留 .skill 包的真实文件实现），
  // 仅当本地没有同名 skill 时才把 inline 版本追加进去（虚拟 skill，仅做能力可见）。
  if (Array.isArray(opts.inlineSkills) && opts.inlineSkills.length > 0) {
    const existingNames = new Set(externalSkills.map(s => s.name.toLowerCase()))
    const inlineSkillsAsExternal: ExternalSkill[] = opts.inlineSkills
      .filter(s => s && s.name && !existingNames.has(s.name.toLowerCase()))
      .map((s, i) => ({
        id: s.id,  // 保留客户端 ID，供 allowedSkills 按 ID 匹配
        name: s.name,
        description: s.description ?? `Skill: ${s.name}${s.version ? ` (v${s.version})` : ''}`,
        skillMdPath: '', // 无本地文件，依赖 inlineContent
        order: 1000 + i, // 排在本地 skill 之后
        enabled: true,
        inlineContent: s.promptContent
      }))
    if (inlineSkillsAsExternal.length > 0) {
      externalSkills = [...externalSkills, ...inlineSkillsAsExternal]
    }
  }
  if (opts.allowedSkills && (opts.allowedSkills.length > 0 || opts.strictSkillBindings)) {
    // allowedSkills 可能是 skill name 或 skill id（客户端传的是目录名/ID），两者都接受
    externalSkills = externalSkills.filter((s) =>
      opts.allowedSkills!.includes(s.name) || (s.id != null && opts.allowedSkills!.includes(s.id))
    )
  }

  // Native Office's packaged usage guide is part of the admitted tool contract,
  // not an external skill grant. This point precedes extension registration, so
  // a matching extension name cannot opt into the bundled guide. Never restore
  // a project/global override excluded by the explicit skill bindings.
  const nativeOfficeVersion = registry.modelToolRegistrationVersion('office_document')
  if (nativeOfficeVersion !== undefined && !externalSkills.some(skill => skill.name.toLowerCase() === 'aether-office')) {
    externalSkills.push(...loadBuiltinOfficeSkills().filter(skill => skill.enabled && skill.name.toLowerCase() === 'aether-office'))
  }

  // A bundled Office workflow must not advertise APIs excluded by this profile.
  // External/user skills remain visible: they may have independent implementations.
  if (!registry.has('office_document')) externalSkills = externalSkills.filter(skill => !(skill.builtin && skill.name === 'aether-office'))

  createSkillTools(externalSkills).forEach((tool) => {
    registry.register(trustBuiltinTool(tool, 'readonly'), compactBuiltinToolDefinition(tool))
    if (registry.has(tool.name)) skillTools.push(tool.name)
  })
  if (shouldRegister('run_skill_script')) {
    const scriptTool = opts.strictSkillBindings ? createBoundSkillScriptTool(externalSkills) : runSkillScriptTool
    registry.register(scriptTool, compactBuiltinToolDefinition(scriptTool))
    if (registry.has(runSkillScriptTool.name)) skillTools.push(runSkillScriptTool.name)
  }

  // 7. 搜索工具（glob / grep）
  if (shouldRegister(globTool.name)) registerBuiltin(globTool)
  if (shouldRegister(grepTool.name)) registerBuiltin(grepTool)

  // 8. 内建 session 计划始终注册；兼容待办工具仍按业务权限过滤。
  todoTools.forEach(t => {
    if (shouldRegister(t.name)) registerBuiltin(t)
  })

  // 9. 定时任务工具（cron_list / cron_create / cron_update / cron_delete）
  cronTools.forEach(t => {
    if (shouldRegister(t.name)) registerBuiltin(t)
  })

  // 10. 后台任务控制工具（task_list / task_cancel / task_status）
  taskControlTools.forEach(t => {
    if (shouldRegister(t.name)) registerBuiltin(t)
  })

  // 11. Subagent 工具
  subagentTools.forEach(tool => { if (shouldRegister(tool.name)) registerBuiltin(tool) })

  // 12. Web 获取工具
  if (shouldRegister('web_fetch')) registerBuiltin(webFetchTool)

  // 13. HTTP 请求工具
  if (shouldRegister('http_request')) registerBuiltin(httpRequestTool)

  // 压缩后的原始历史查询；基础环境由每次模型请求自动注入。
  if (shouldRegister('search_history')) registerBuiltin(searchHistoryTool)

  // 16. MCP 工具（动态加载）- 按名称过滤；合并 inlineMcpServers
  const mcpTools = await registerMCPTools(
    registry,
    (name: string) => explicitAllowedTools === undefined || explicitAllowedTools.includes(name),
    opts.inlineMcpServers,
    opts.securityContext,
    opts.workspaceRoot,
    opts.signal,
    opts.allowedMcpServers
  )
  throwIfAborted(opts.signal)

  // Register MCP capability tools (resources/prompts) lazily via load_tools ONLY when
  // at least one MCP server is bound to this session/registry.
  const boundMcpConnections = mcpSessionPool.listSessionConnections(
    opts.securityContext?.tenantId ?? 'default',
    opts.securityContext?.sessionId ?? '',
  )
  if (mcpTools.length > 0 || boundMcpConnections.length > 0) {
    for (const tool of createMcpCapabilityTools()) {
      if (explicitAllowedTools === undefined || explicitAllowedTools.includes(tool.name)) {
        try {
          registry.register(tool, { description: tool.description, parameters: tool.parameters })
        } catch { /* skip on name collision */ }
      }
    }
  }

  // 17. Agent 系统工具 - 按 allowedTools 过滤；注入 inlineAgents 供查询
  agentTools.forEach(t => {
    if (shouldRegister(t.name)) registerBuiltin(t)
  })
  for (const tool of [...skillManagementTools, ...knowledgeManagementTools.filter(tool => !knowledgeReaderNames.has(tool.name)), ...pluginManagementTools, ...mcpManagementTools]) {
    if (shouldRegister(tool.name)) registerBuiltin(tool)
  }
  knowledgeReadTools.forEach(registerBuiltin)
  for (const tool of allPluginTools) registry.register(tool, { description: tool.description, parameters: tool.parameters })

  // 18. 代码诊断工具（LSP：tsc + eslint），用于 AI 自动检查/修复代码
  if (shouldRegister('code_diagnose')) registerBuiltin(lspDiagnoseTool)

  // 19. 代码图查询工具（codegraph：只读查询符号/调用关系/影响面；索引缺失仅提示）
  if (shouldRegister('codegraph')) registerBuiltin(codegraphTool)

  // Browser actions share the session-owned transport and respect the tool selection.
  browserTools.forEach(tool => { if (shouldRegister(tool.name)) registerBuiltin(tool) })
  if (desktopCuaAdmitted) {
    desktopTools.forEach(tool => { if (shouldRegister(tool.name)) registerBuiltin(tool) })
  }
  workbenchTools.forEach(tool => { if (shouldRegister(tool.name)) registerBuiltin(tool) })
  if (shouldRegister(deliverFilesTool.name)) registerBuiltin(deliverFilesTool)
  if (shouldRegister(reportArtifactsTool.name)) registerBuiltin(reportArtifactsTool)

  if (registry.modelToolLoadingCandidates().length) registerBuiltin(loadToolsTool)
  if (toolkitNames.size) registry.loadForModel([...toolkitNames])
  if (knowledgeReaderNames.size) registry.loadForModel([...knowledgeReaderNames])

  // ── Superpower 自检 ────────────────────────────────────────────────────
  // 验证 CORE 工具名与 registry 实际注册保持一致，避免 OFF 模式下 Agent
  // 因工具名变更而"静默失去能力"。只在注册最多的完整场景（allowedTools
  // 为 undefined，即本次 registry 理论上应包含所有内置工具）触发。
  if (profile === 'general' && effectiveAllowedTools === undefined) {
    const result = runOSMSelfCheck(registry, { memoryEnabled })
    logOSMSelfCheck(logger, result)
  }

  // Classify the actual registry, including skipped dynamic registrations and name collisions.
  const registeredNames = registry.list().map(tool => tool.name)
  const skillNames = new Set(skillTools)
  const builtinNames = new Set(builtinTools)
  const mcpNames = new Set(mcpTools.filter(name => !skillNames.has(name) && !builtinNames.has(name)))
  const toolCategories: ToolCategories = {
    builtinTools: registeredNames.filter(name => !skillNames.has(name) && !mcpNames.has(name)),
    mcpTools: registeredNames.filter(name => mcpNames.has(name)),
    skillTools: registeredNames.filter(name => skillNames.has(name)),
  }
  const registryWithSkills = Object.assign(registry, {
    skillsForPrompt: (): readonly ExternalSkill[] => registry.has('get_skill') ? externalSkills.filter(skill => skill.enabled
      && (!(skill.builtin && skill.name === 'aether-office') || nativeOfficeVersion !== undefined
        && registry.modelToolRegistrationVersion('office_document') === nativeOfficeVersion)) : [],
  })
  bindPluginRegistry(registryWithSkills, allPluginTools)
  return { registry: registryWithSkills, externalSkills, toolCategories }
}
