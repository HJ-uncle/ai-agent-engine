import { describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { planTool } from '../todo-tool.js'

const updatePlan = vi.hoisted(() => vi.fn())
vi.mock('../../../storage/todo/index.js', () => ({
  TodoStore: class {
    updatePlan = updatePlan
    async getPlan() { return { plan: [], revision: 0 } }
  },
  TaskPlanIdentityError: class extends Error {},
  TaskPlanRevisionError: class extends Error {},
}))

const ctx = { tenantId: 'tenant', sessionId: 'session', tools: { has: () => false } } as unknown as AgentContext
const plan = [{ id: 'saved', step: 'Inspect', status: 'in_progress' }]
describe('turn-only activeStepId', () => {
  it.each(['unknown', '', ' saved ', 1, false])('rejects %j before writing', async activeStepId => {
    updatePlan.mockClear()
    const result = await planTool.execute({ plan, activeStepId }, ctx)
    expect(result.success).toBe(false)
    expect(updatePlan).not.toHaveBeenCalled()
  })
  it.each(['saved', null])('keeps %j out of the durable plan and preserves revision checks', async activeStepId => {
    updatePlan.mockResolvedValue({ plan, revision: 3 })
    const result = await planTool.execute({ plan, expectedRevision: 3, activeStepId }, ctx)
    expect(result.success).toBe(true)
    expect(updatePlan).toHaveBeenCalledWith('tenant', 'session', { plan, expectedRevision: 3 }, ctx)
    expect(JSON.parse(result.output)).not.toHaveProperty('activeStepId')
  })
})
