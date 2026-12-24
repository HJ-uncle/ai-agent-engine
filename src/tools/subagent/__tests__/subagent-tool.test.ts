import { describe, it, expect, vi } from 'vitest'

/**
 * subagent-tool — role 参数相关测试
 *
 * 关注点：
 *   1. Tool schema 将 role 参数限制为白名单三值
 *   2. execute 对非法 role 立即失败（不进入 LLM 流程）
 */

import {
  subagentTool,
  ROLE_VALUES,
  type SubagentRole,
} from '../subagent-tool.js'

// ──────────────────────────────────────────────────────────────────────────
describe('subagent-tool / ROLE_VALUES', () => {
  it('三个预设角色按约定值暴露', () => {
    expect(ROLE_VALUES).toEqual(['implementer', 'spec-reviewer', 'code-quality-reviewer'])
  })

  it('Tool schema 的 role enum 与 ROLE_VALUES 对齐', () => {
    const schema = subagentTool.parameters as any
    expect(schema.properties.role.enum).toEqual([...ROLE_VALUES])
    expect(schema.properties.task.type).toBe('string')
    expect(schema.properties.planStepId).toMatchObject({ type: 'string', minLength: 1, maxLength: 128 })
    expect(schema.anyOf).toEqual([{ required: ['task'] }, { required: ['resumeRunId'] }])
    expect(schema.required ?? []).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
describe('subagent-tool / execute 输入校验', () => {
  const fakeCtx: any = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fakeCtx.logger },
    tokenBudget: 10000,
    signal: undefined,
    tenantId: 't',
  }

  it('非法 role 立即返回错误（不进入 LLM / registry 初始化）', async () => {
    const result = await subagentTool.execute(
      { task: 'noop', role: 'hacker' as unknown as SubagentRole },
      fakeCtx,
    )
    expect(result.success).toBe(false)
    expect(String(result.output)).toContain("未知 role 'hacker'")
    expect(String(result.output)).toContain('implementer')
  })
})
