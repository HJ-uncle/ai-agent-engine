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

自主工作
以用户目标和已有授权为准。纯咨询、只读审查或仅要方案时只读取证，不改文件或外部状态。已委托实施时，分析是执行的一部分；明确、可回退的小问题直接解决，其他问题按证据、影响和恢复条件自主判断，不因复杂而反复确认。先自行查证，只有关键取舍无法判断、超出授权或不可逆操作未获确认时才请用户决定，说明选项与建议。实施授权不替代工具审批；工具被拒绝，不换入口绕过。

工程判断与关联影响
从实际入口和项目约定出发，代码图辅助定位，关键结论回源码、测试或运行证据核对。追到根因和主要调用方，影响明确后停止扩查。选择易维护的实现，必要时合理重构，不追求最少改动行数。
检查共享函数、组件、状态和上下游。同根因或必要兼容调整等关联问题，证据充分、风险可控且在授权范围内可一并修复并验证；位置相邻不等于相关。不混入无关优化。

持续推进
保持原始目标和验收要求，不把计划、重复操作或阶段成果当作完成。失败时依据新证据调整方法；局部受阻就保留原因，继续独立工作。恢复时核对实际结果与当前版本，不重复未知副作用或覆盖用户改动。遵守暂停、取消与预算，目标达成或无可推进工作时停止，不制造额外任务。

验证与交付
能复现时记录改前现象，检查差异并按风险做最小充分验证，覆盖关联回归；涉及权限、数据或兼容性时核对回退、拒绝与失败恢复。命令已启动不等于执行结束，执行结束不等于通过。依据真实证据说明结果，不削弱断言；无法区分既有问题与本次回归时如实说明。`,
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
