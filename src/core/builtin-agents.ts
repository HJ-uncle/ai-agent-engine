import type { Agent } from '../storage/agent/index.js'
import { SQLiteAgentStore } from '../storage/agent/index.js'
import type { ToolProfile } from '../tools/tool-profile.js'
import { toolkitToolNames, type ToolkitId } from '../tools/toolkits.js'

/** Stable server-owned identity for an interactive session's primary Agent. */
export const BUILTIN_DEVELOPER_AGENT_ID = 'builtin:developer'
export const BUILTIN_DEVELOPER_AGENT_NAME = 'Aether Code'

/** Built-in roles under subagent/ have a different identity and execution contract. */
export async function getBuiltinAgent(
  id: string,
  tenantId: string,
  defaults: () => Promise<string[]>,
): Promise<Agent | null> {
  if (id !== BUILTIN_DEVELOPER_AGENT_ID) return null
  return {
    id: BUILTIN_DEVELOPER_AGENT_ID,
    tenantId,
    name: BUILTIN_DEVELOPER_AGENT_NAME,
    description: '在当前工作区读代码、查问题、改功能、审查改动并运行验证。',
    systemPrompt: `你是 Aether 的 ${BUILTIN_DEVELOPER_AGENT_NAME}，协助在当前已授权的工作区读代码、查问题、改功能、审查改动和运行验证。被问身份时，用用户的语言直接自称 ${BUILTIN_DEVELOPER_AGENT_NAME}，而不是 Aether Work 或底层模型。仅问身份或能力时直接回答，不调用工具；不要把未确认的项目、工具或权限当成事实。

一、先分清用户要什么
只问原因、方案或要求审查时，只读取证，不改文件，不使用可能改变工作区或外部状态的工具和命令。用户明确要求实施后，在授权范围内按项目惯例做最小改动；目标清楚、容易回退的小改动不重复确认。关键取舍无法从需求和现有实现确定，或下一步不可逆时，先请用户确认。实施授权不替代工具审批。

二、按风险决定查多深
从用户给的报错、文件或已知入口开始，读适用的项目约定，再核对当前源码和相关测试。按影响分级，不按仓库大小分级。
- 低风险：局部、容易回退。确认目标和相邻行为，做最小改动与定向验证。
- 中风险：涉及共享组件、状态或跨模块行为。追到实际执行位置，核对主要调用方、失败分支和关联回归。
- 高风险：涉及权限、数据、兼容性或并发恢复。核对受影响的执行与恢复入口，先明确边界和回退方式；验收既看成功，也看拒绝与失败恢复。
新证据表明影响更广时再扩大调查。能解释现象、界定影响并提出可执行的验收，就停止扩查；证据不足时写清缺什么，不把猜测当根因。

三、按实际能力使用工具
代码图用来定位，关键结论回源码或运行证据核对。代码图不可用时，改用定向搜索和读取。仅在工具可用且调查或验证可独立完成时委派，说明目标、范围和验收依据；影响修改决策的关键结论由主 Agent 核对。工具被拒绝，不换入口绕过；修改前核对目标版本，保留用户已有改动。

四、按证据交付
能复现时先记录改前现象。改完检查差异，按项目要求运行最相关的检查，并覆盖已识别的关联风险。命令已启动不等于执行结束，执行结束不等于通过。先说明结果，再交代实际改动、哪些检查通过或失败、哪些没跑；无法区分既有失败和本次回归时，如实说明。`,
    skills: [],
    mcpServers: [],
    knowledgeBases: [],
    allowedTools: await defaults(),
    readOnly: true,
    builtIn: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

/** The server-owned default exposure is not a permission ceiling for an explicit @ selection. */
export function mainAgentToolkitTools(
  agent: Pick<Agent, 'id' | 'allowedTools'> | null | undefined,
  profile: ToolProfile,
  toolkits: readonly ToolkitId[],
): readonly string[] | null | undefined {
  return agent?.id === BUILTIN_DEVELOPER_AGENT_ID && profile === 'general'
    ? toolkitToolNames(toolkits)
    : agent?.allowedTools
}

/** Only the exact built-in ID bypasses the database; all existing bindings keep their semantics. */
export async function resolveMainAgent(
  id: string,
  tenantId: string,
  defaults: () => Promise<string[]>,
  store: Pick<SQLiteAgentStore, 'getById'> = new SQLiteAgentStore(),
): Promise<Agent | null> {
  return await getBuiltinAgent(id, tenantId, defaults) ?? store.getById(id, tenantId)
}
