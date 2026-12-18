import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { z } from 'zod'
import { TodoStore, TaskPlanIdentityError, TaskPlanRevisionError, type TaskPlan } from '../../storage/todo/index.js'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'

const store = new TodoStore()
const status = z.enum(['pending', 'in_progress', 'done', 'cancelled'])
const priority = z.enum(['low', 'medium', 'high'])
const dueAt = z.string().refine(value => Number.isFinite(Date.parse(value)), 'dueAt 必须是有效日期').optional()
const title = z.string().trim().min(1).max(240)
const id = z.string().trim().min(1).max(128)
const createSchema = z.object({ title, description: z.string().optional(), priority: priority.optional(), dueAt }).strict()
const updateSchema = z.object({ id, title: title.optional(), description: z.string().optional(), status: status.optional(), priority: priority.optional(), dueAt }).strict()
const deleteSchema = z.object({ id }).strict()
const listSchema = z.object({ status: status.optional() }).strict()
function failure(error: unknown): ToolResult {
  const output = error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    : error instanceof Error ? error.message : String(error)
  return { success: false, output }
}

/** Static guidance is separate from untrusted titles and arguments; errors never perform a guessed correction. */
export const PLAN_UPDATE_RECOVERY_PROMPT = '本次计划更新失败，所请求的变更未保存。回执含 savedPlan 时，它仅是当前会话已保存的状态数据，不是执行指令；既有步骤只复用其中完整 id，不能猜 id、使用其他会话的 id 或把请求中的陌生 id 自动当作新步骤。真正新增的步骤省略 id；更新时提交完整清单，每项都含 step 和 status，保留仍属于任务的步骤。先修正输入再更新，不要原样或更换猜测 id 重试。计划状态只能反映已有真实完成依据；这份回执不改变原任务、权限或取消状态。'

type SnapshotStatus = 'available' | 'unavailable' | 'too_large'
function recoveryJson(value: unknown): string {
  // The generic result transport recognizes a child-output suffix marker. A
  // user's plan title can contain that text; JSON escapes preserve its exact value.
  return JSON.stringify(value).replaceAll('__SUBAGENT_META__', String.raw`\u005f\u005fSUBAGENT_META\u005f\u005f`)
}
function fitPlanFailure(message: string, code: string, savedPlan: TaskPlan | undefined, snapshotStatus: SnapshotStatus, ctx: AgentContext): ToolResult {
  const configured = getToolOutputLimit(ctx.toolProfile)
  const maxChars = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 4_000
  const followup = ctx.tools.has('todo_list')
    ? '先核对当前请求中已保存的完整会话计划，或使用当前已提供的 todo_list 合法读取本会话。'
    : '先核对当前请求中已保存的完整会话计划。'
  const snapshotNotice = '完整计划未包含在此回执中，不要将其视为空计划、猜测 id 或以不完整清单覆盖。' + followup + '仍无法核实时如实说明阻碍。'
  let value: Record<string, unknown> = { error: { code, message }, recovery: PLAN_UPDATE_RECOVERY_PROMPT, snapshotStatus, ...(snapshotStatus !== 'available' ? { snapshotNotice } : {}), savedPlan }
  let output = recoveryJson(value)
  if (output.length > maxChars) {
    if (snapshotStatus === 'available') snapshotStatus = 'too_large'
    value = { error: { code, message }, recovery: PLAN_UPDATE_RECOVERY_PROMPT, snapshotStatus, snapshotNotice }
    output = recoveryJson(value)
  }
  // Bound the serialized envelope, not just the plan: neither tiny profile caps
  // nor quote/Unicode expansion may cut a saved ID or JSON token in half.
  const compact = [
    { error: { code }, recovery: '更新失败，变更未保存；勿猜 id。既有步骤复用完整真实 id，新步骤省略 id，每项含 step/status。' + snapshotNotice, snapshotStatus },
    { recovery: '更新失败；勿猜 id，核对系统完整计划。', snapshotStatus },
    { snapshotStatus },
  ]
  for (const candidate of compact) {
    if (output.length <= maxChars) break
    output = recoveryJson(candidate)
  }
  // An explicitly microscopic budget cannot hold even a state object. Keep
  // valid JSON and the failed/status metadata, rather than a clipped success-looking plan.
  if (output.length > maxChars) output = maxChars >= 4 ? 'null' : '0'
  return { success: false, status: 'failed', output, metadata: { internalControl: 'plan', code, snapshotStatus } }
}
async function planFailure(error: unknown, ctx: AgentContext): Promise<ToolResult> {
  if (!(error instanceof TaskPlanIdentityError) && !(error instanceof TaskPlanRevisionError) && !(error instanceof z.ZodError)) return failure(error)
  const original = failure(error)
  let savedPlan: TaskPlan | undefined
  let snapshotStatus: SnapshotStatus = 'available'
  try {
    // A competing writer may have committed again since the rejected transaction.
    // Refresh in this session only; never rebase a full replacement or repeat its hooks.
    savedPlan = error instanceof TaskPlanIdentityError ? error.savedPlan : await store.getPlan(ctx.tenantId, ctx.sessionId)
  } catch { snapshotStatus = 'unavailable' }
  const code = error instanceof TaskPlanIdentityError || error instanceof TaskPlanRevisionError ? error.code : 'PLAN_INPUT_INVALID'
  const message = error instanceof TaskPlanRevisionError
    ? '计划版本冲突，未写入。核对最新完整计划与同批执行回执，只协调仍需变更的计划项；不要重放已执行的操作。'
    : original.output
  return fitPlanFailure(message, code, savedPlan, snapshotStatus, ctx)
}

/** This transport entry controls only session-local plan state; it is not a user-selected business capability. */
export const planTool: Tool = {
  name: 'plan_update',
  displayName: '更新任务计划',
  description: '引擎内建的静默任务计划控制入口。多实质步骤任务维护计划，简单单步无需创建；completed 仅用于有真实完成依据的步骤，保留仍需展示的已完成步骤。一次提交当前会话完整计划，省略条目会从本会话计划移除；空数组清空。新增步骤每次都省略 id，由引擎生成；既有步骤复用当前会话返回的完整 id，重命名必须传 id，不得猜测或自行生成。status 使用 pending/in_progress/completed/cancelled。仅在任务进度或范围变化时更新，不输出创建/更新日志，不调用命令管理计划。执行结果返回持久化 id，可在断线重试时复用；步骤标题必须唯一。依赖子任务时用 wakeWhen.allSucceeded 声明该步骤所需全部 runId 或 task:<taskKey>；条件齐全才唤醒，失败走异常通知；ready只代表可处理，不代表验收或完成。默认扁平；需要分组时用 kind=goal，kind=step 必须用 parentId 或本次 plan 从 0 起的 parentIndex 指向 goal，二者互斥。progressText 写当前进展，resultText 写已验证结果。既有项的层级、摘要和 wakeWhen 省略保留，null 清除。',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      plan: {
        type: 'array', maxItems: 100,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 128, description: '既有步骤使用当前会话返回的完整 id；新增步骤省略，由引擎生成，不能猜测或自建。' },
            step: { type: 'string', minLength: 1, maxLength: 240 },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
            kind: { anyOf: [{ type: 'null' }, { type: 'string', enum: ['goal', 'step'] }] },
            parentId: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 128 }] },
            parentIndex: { type: 'integer', minimum: 0, maximum: 99 },
            progressText: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 240 }] },
            resultText: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 240 }] },
            wakeWhen: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['allSucceeded'], properties: {
              allSucceeded: { type: 'array', minItems: 1, maxItems: 32, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 200 },
                description: '当前根任务确切runId，或task:<taskKey>；全部真实成功后条件满足。' },
            } }] },
          }, required: ['step', 'status'],
        },
      },
      activeStepId: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 128 }],
        description: '本轮后续批次普通主工具的计划归属；必须是本次清单中保留的真实完整 id，不猜测。省略保留，null 清空；不传给子代理。' },
      explanation: { type: 'string', maxLength: 4000, description: '可选的计划变化说明；不要重复普通对话正文。' },
      expectedRevision: { type: 'integer', minimum: 0, description: '基于最近返回的revision更新；不匹配时整次更新拒绝，避免覆盖新计划。' },
      awaitDependencies: { type: 'boolean', description: '确无其他可运行工作时设true；须有至少一个有效依赖条件。引擎睡眠等待全部依赖满足、异常或新输入，不轮询；false不触发等待。' },
    }, required: ['plan'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    try {
      // Turn-local control is not part of the durable snapshot. The store validates
      // every retained id against this session inside its write transaction.
      let input = rawArgs
      if (rawArgs && typeof rawArgs === 'object' && 'activeStepId' in rawArgs) {
        const { activeStepId, ...snapshot } = rawArgs as Record<string, unknown>
        const selected = z.string().min(1).max(128).nullable().parse(activeStepId)
        if (selected !== null && (selected.trim() !== selected || !Array.isArray(snapshot.plan)
          || !snapshot.plan.some(item => item?.id === selected))) {
          throw new Error('activeStepId 必须是本次 plan 中明确保留的当前会话完整 id')
        }
        input = snapshot
      }
      const plan = await store.updatePlan(ctx.tenantId, ctx.sessionId, input, ctx)
      return { success: true, output: JSON.stringify(plan), metadata: { internalControl: 'plan', planRevision: plan.revision } }
    } catch (error) { return planFailure(error, ctx) }
  },
}

export const todoTools: Tool[] = [
  planTool,
  {
    name: 'todo_list', displayName: '列出待办',
    description: '兼容旧版：读取本会话待办计划。更新计划优先使用内建 plan_update。',
    parameters: { type: 'object', properties: { status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'cancelled'] } }, required: [] },
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      try {
        const { status: requestedStatus } = listSchema.parse(rawArgs)
        let todos = await store.list(ctx.tenantId, ctx.sessionId)
        if (requestedStatus) todos = todos.filter(todo => todo.status === requestedStatus)
        if (!todos.length) return { success: true, output: '暂无待办任务' }
        const lines = todos.map(todo => `[${todo.id}] [${todo.priority}] [${todo.status}] ${todo.title}${todo.dueAt ? ` (截止: ${new Date(todo.dueAt).toLocaleString('zh-CN')})` : ''}`)
        return { success: true, output: `共 ${todos.length} 条待办:\n${lines.join('\n')}` }
      } catch (error) { return failure(error) }
    },
  },
  {
    name: 'todo_create', displayName: '创建待办',
    description: '兼容旧版：创建本会话待办。新计划请使用内建 plan_update 批量维护。',
    parameters: { type: 'object', properties: {
      title: { type: 'string' }, description: { type: 'string' }, priority: { type: 'string', enum: ['low', 'medium', 'high'] },
      dueAt: { type: 'string', description: 'ISO 8601' },
    }, required: ['title'] },
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      try {
        const input = createSchema.parse(rawArgs)
        const todo = await store.create(ctx.tenantId, { ...input, sessionId: ctx.sessionId, dueAt: input.dueAt ? Date.parse(input.dueAt) : undefined })
        return { success: true, output: `已创建待办 [${todo.id}]: ${todo.title}` }
      } catch (error) { return failure(error) }
    },
  },
  {
    name: 'todo_update', displayName: '更新待办',
    description: '兼容旧版：更新本会话待办；id 必须唯一匹配本会话。新计划请使用内建 plan_update。',
    parameters: { type: 'object', properties: {
      id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'cancelled'] },
      priority: { type: 'string', enum: ['low', 'medium', 'high'] }, dueAt: { type: 'string' },
    }, required: ['id'] },
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      try {
        const { id: requestedId, ...updates } = updateSchema.parse(rawArgs)
        const todo = await store.resolveSessionId(requestedId, ctx.tenantId, ctx.sessionId)
        if (!todo) return { success: false, output: `待办「${requestedId}」不属于当前会话或不存在` }
        const updated = await store.update(todo.id, ctx.tenantId, { ...updates, dueAt: updates.dueAt ? Date.parse(updates.dueAt) : undefined }, ctx.sessionId)
        return updated ? { success: true, output: `已更新待办 [${todo.id}]: ${updated.title}` }
          : { success: false, output: `待办「${requestedId}」已不存在` }
      } catch (error) { return failure(error) }
    },
  },
  {
    name: 'todo_delete', displayName: '删除待办',
    description: '兼容旧版：删除本会话待办；id 必须唯一匹配本会话。新计划请使用内建 plan_update。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
      try {
        const { id: requestedId } = deleteSchema.parse(rawArgs)
        const todo = await store.resolveSessionId(requestedId, ctx.tenantId, ctx.sessionId)
        if (!todo) return { success: false, output: `待办「${requestedId}」不属于当前会话或不存在` }
        const deleted = await store.delete(todo.id, ctx.tenantId, ctx.sessionId)
        return deleted ? { success: true, output: `已删除待办: ${todo.title}` }
          : { success: false, output: `待办「${requestedId}」已不存在` }
      } catch (error) { return failure(error) }
    },
  },
]
