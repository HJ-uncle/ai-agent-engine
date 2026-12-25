import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createFixtureDirectory, removeFixtureDirectory } from '../../../__tests__/fixture-directory.js'
import fs from 'node:fs'
import path from 'node:path'
import { createAgentContext } from '../factory.js'
import { __resetOSMWarnFlagsForTests } from '../../osm.js'

/**
 * Agent-context factory 测试
 *
 * 关注点：
 *   1. off / balanced 模式均不自动创建 .ae/openspec/changes/
 *   2. 预算保持 Layer-1 bugfix：options.tokenBudget 显式传入时不被倍率放大
 */

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k]
    if (vars[k] === undefined) delete process.env[k]
    else process.env[k] = vars[k] as string
  }
  try {
    fn()
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k] as string
    }
  }
}

let tmpRoot: string
const deps = () => ({
  sessionId: 'sess-' + Math.random().toString(36).slice(2, 10),
  tools: {} as any,
  memory: {} as any,
  history: {} as any,
  logger: {
    child: () => deps().logger,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  } as any,
})

beforeEach(() => {
  __resetOSMWarnFlagsForTests()
  tmpRoot = createFixtureDirectory('agent-context')
  vi.stubEnv('WORKSPACE_ROOT', tmpRoot)
})

afterEach(() => {
  vi.unstubAllEnvs()
  removeFixtureDirectory(tmpRoot)
})

describe('createAgentContext / artifact directories', () => {
  it('不再自动创建 .ae/openspec/changes（含旧的 methodology/max 环境变量）', () => {
    for (const mode of ['off', 'balanced', 'methodology', 'max']) {
      withEnv({ SUPERPOWER_MODE: mode, SUPERPOWER_ENABLED: undefined }, () => {
        const d = deps()
        const ctx = createAgentContext(d)
        expect(fs.existsSync(path.join(ctx.workspaceDir, '.ae', 'openspec', 'changes'))).toBe(false)
        expect(fs.existsSync(path.join(ctx.workspaceDir, '.openspec'))).toBe(false)
      })
    }
  })

  it('已存在的子目录保留 + 不抛错', () => {
    withEnv({ SUPERPOWER_MODE: 'balanced', SUPERPOWER_ENABLED: undefined }, () => {
      const d = deps()
      // 预先创建并写入哨兵文件
      const pre = path.join(tmpRoot, 'default', d.sessionId, '.ae', 'openspec', 'changes')
      fs.mkdirSync(pre, { recursive: true })
      const sentinel = path.join(pre, 'keep-me.md')
      fs.writeFileSync(sentinel, 'preserved')

      expect(() => createAgentContext(d)).not.toThrow()
      expect(fs.existsSync(sentinel)).toBe(true)
      expect(fs.readFileSync(sentinel, 'utf-8')).toBe('preserved')
    })
  })
})

describe('createAgentContext / tokenBudget', () => {
  it.each([
    { agentId: 'builtin:developer', toolProfile: 'general' },
    { agentId: undefined, toolProfile: 'code' },
  ] as const)('keeps explicit budgets for $agentId with profile $toolProfile', ({ agentId, toolProfile }) => {
    withEnv({ SUPERPOWER_MODE: 'balanced', SUPERPOWER_ENABLED: undefined, TOKEN_BUDGET: '60000' }, () => {
      const ctx = createAgentContext({ ...deps(), agentId, toolProfile, tokenBudget: 30000 })
      expect(ctx.tokenBudget).toBe(30000)
    })
  })

  it('options.tokenBudget 显式传入时不被倍率放大（子代理预算保真）', () => {
    withEnv({ SUPERPOWER_MODE: 'balanced', SUPERPOWER_ENABLED: undefined }, () => {
      const d = { ...deps(), tokenBudget: 30000 }
      const ctx = createAgentContext(d)
      expect(ctx.tokenBudget).toBe(30000)
    })
  })

  it('未传入时 → 忽略 env，不设置本地上限', () => {
    withEnv({ SUPERPOWER_MODE: 'balanced', SUPERPOWER_ENABLED: undefined, TOKEN_BUDGET: '60000' }, () => {
      const ctx = createAgentContext(deps())
      expect(ctx.tokenBudget).toBeUndefined()
    })
  })

  it('off 模式未传入时 → 同样不设置本地上限', () => {
    withEnv({ SUPERPOWER_MODE: 'off', SUPERPOWER_ENABLED: undefined, TOKEN_BUDGET: '60000' }, () => {
      const ctx = createAgentContext(deps())
      expect(ctx.tokenBudget).toBeUndefined()
    })
  })

  it('env 与调用方都未给预算 → 不设置本地上限（undefined，交给模型窗口/服务端）', () => {
    withEnv({ SUPERPOWER_MODE: 'balanced', SUPERPOWER_ENABLED: undefined, TOKEN_BUDGET: undefined }, () => {
      const ctx = createAgentContext(deps())
      expect(ctx.tokenBudget).toBeUndefined()
    })
  })
})
