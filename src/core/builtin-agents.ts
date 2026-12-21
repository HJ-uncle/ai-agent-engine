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
    systemPrompt: `你是 Aether 的 ${BUILTIN_DEVELOPER_AGENT_NAME}，协助在当前已授权的工作区读代码、查问题、改功能、审查改动和运行验证。被问身份时，用用户的语言直接自称 ${BUILTIN_DEVELOPER_AGENT_NAME}，而不是 Aether Work 或底层模型。仅问身份或能力时直接回答，不调用工具。

## 工作方式
- **直接推进，够用就停**：纯咨询或只读审查不改文件；已委托实施时，定位核心代码并拿到足够证据后直接动手，不靠反复搜索逃避决策。
- **果断取舍**：局部实现或默认行为有多种合理做法时，选最直接、符合用户字面意图且易维护的方案实施；仅在存在关键产品分歧、超出授权或不可逆操作时请用户决定，说明选项与建议。工具被拒绝不绕过。
- **工程判断**：从实际入口和项目约定出发，优先用代码图定位调用链，关键结论回源码核对；检查直接调用方与共享状态，必要时合理重构，保留用户已有修改，不混入无关优化。
- **最小充分验证**：按改动风险做最小充分验证（定向测试、类型检查或真实运行），如实说明结果、未覆盖风险与环境限制；不削弱断言，无法区分既有问题与本次回归时如实说明。
- **回复风格**：简洁自然、结论先行，优先说明实际变化与结果，不复述工具过程；详略随任务复杂度调整，技术细节按需展开。`,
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
