import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { securityRoutes } from '../../api/http/routes/security.js'
import { executeToolBatch } from '../../core/agent-loop/tool-batch.js'
import type { AgentContext, IToolRegistry, ToolResult } from '../../core/agent-context/index.js'
import { closeDb, initDb } from '../../storage/sqlite/db.js'
import { cmdTool, preflightCommand } from '../../tools/cmd/execute-command.js'
import { auditLogStore } from '../audit-log.js'
import {
  resetGuardianConfigCache,
  saveGuardianConfig,
  type GuardianDecisionMeta,
} from '../guardian-config.js'
import type { GuardianReviewRequest } from '../guardian-reviewer.js'
import {
  isCommandApproved,
  policyEngine,
  setSecurityMode,
} from '../policy-engine.js'

const tempDirs: string[] = []
function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aether-guardian-int-'))
  tempDirs.push(dir)
  return dir
}

function makeRegistry(executeMock?: (args: Record<string, unknown>, ctx: AgentContext) => Promise<ToolResult>): IToolRegistry {
  return {
    register: () => {},
    unregister: () => {},
    has: (name: string) => name === 'execute_cmd' || name === 'ask_user' || name === 'source_change_tool',
    list: () => [],
    execute: async (name: string, args: Record<string, unknown>, ctx: AgentContext) => {
      if (name === 'execute_cmd') {
        if (executeMock) {
          const blocked = await preflightCommand(args, ctx)
          if (blocked) return blocked
          if (ctx.currentToolCallId && ctx.guardianApprovedCallIds?.has(ctx.currentToolCallId)) {
            ctx.guardianApprovedCallIds.delete(ctx.currentToolCallId)
          }
          return executeMock(args, ctx)
        }
        return cmdTool.execute(args, ctx)
      }
      if (name === 'source_change_tool') {
        return {
          success: false,
          status: 'waiting',
          needsConfirmation: true,
          pendingAction: { type: 'source_change', reason: 'Source changed during build' },
          output: 'Source changed',
        }
      }
      return { success: false, output: `Unknown tool: ${name}` }
    },
    preflight: async (name: string, args: Record<string, unknown>, ctx: AgentContext) => {
      if (name === 'execute_cmd') return preflightCommand(args, ctx)
      return undefined
    },
  }
}

function makeCtx(options: {
  sessionId: string
  workspaceDir: string
  guardianReviewer?: (req: GuardianReviewRequest) => Promise<GuardianDecisionMeta>
  executeMock?: (args: Record<string, unknown>, ctx: AgentContext) => Promise<ToolResult>
}): AgentContext {
  return {
    tenantId: 'default',
    sessionId: options.sessionId,
    workspaceDir: options.workspaceDir,
    cwd: options.workspaceDir,
    projectRoot: options.workspaceDir,
    workspacePaths: [options.workspaceDir],
    tools: makeRegistry(options.executeMock),
    history: {} as any,
    logger: { level: 'silent', debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, trace: () => {}, silent: () => {} } as any,
    modelName: 'test-session-model',
    guardianReviewer: options.guardianReviewer,
  }
}

beforeAll(async () => {
  await initDb()
})

afterAll(() => {
  closeDb()
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

beforeEach(async () => {
  resetGuardianConfigCache()
  await saveGuardianConfig({ enabled: true, modelKey: 'test-guardian-model', timeoutMs: 5000 })
})

afterEach(async () => {
  await saveGuardianConfig({ enabled: false, modelKey: null, timeoutMs: 8000 })
})

describe('PolicyEngine guardianEligible & policyCategory red lines', () => {
  it('marks all red-line categories as guardianEligible: false', async () => {
    const workspace = makeTempWorkspace()
    const sessSafe = 'sess-redlines-safe'
    const sessStd = 'sess-redlines-std'
    setSecurityMode('default', sessSafe, 'safe')
    setSecurityMode('default', sessStd, 'standard')

    // 1. Hard delete: DELETE_COMMANDS, git clean, inlineDeleteHits
    const rmRes = await policyEngine.evaluate({ command: 'rm', args: ['-rf', 'tmp'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(rmRes.action).toBe('deny')
    expect(rmRes.policyCategory).toBe('hard_delete')
    expect(rmRes.guardianEligible).toBe(false)

    const gitCleanRes = await policyEngine.evaluate({ command: 'git', args: ['clean', '-fd'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(gitCleanRes.action).toBe('deny')
    expect(gitCleanRes.policyCategory).toBe('hard_delete')
    expect(gitCleanRes.guardianEligible).toBe(false)

    const inlineDelRes = await policyEngine.evaluate({ command: 'node', args: ['-e', 'fs.rmSync("x")'], sessionId: sessStd, workspaceRoot: workspace, dryRun: true })
    expect(inlineDelRes.action).toBe('deny')
    expect(inlineDelRes.policyCategory).toBe('hard_delete')
    expect(inlineDelRes.guardianEligible).toBe(false)

    // 2. Injection in safe (deny) and standard (ask)
    const injSafe = await policyEngine.evaluate({ command: 'echo', args: ['hi; whoami'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(injSafe.policyCategory).toBe('injection')
    expect(injSafe.guardianEligible).toBe(false)

    const injStd = await policyEngine.evaluate({ command: 'echo', args: ['hi; whoami'], sessionId: sessStd, workspaceRoot: workspace, dryRun: true })
    expect(injStd.action).toBe('ask')
    expect(injStd.policyCategory).toBe('injection')
    expect(injStd.guardianEligible).toBe(false)

    // 3. Explicit deny rule (including standard mode downgrade from deny -> ask!)
    const sudoStd = await policyEngine.evaluate({ command: 'sudo', args: ['ls'], sessionId: sessStd, workspaceRoot: workspace, dryRun: true })
    expect(sudoStd.action).toBe('ask')
    expect(sudoStd.rawRuleAction).toBe('deny')
    expect(sudoStd.policyCategory).toBe('explicit_deny')
    expect(sudoStd.guardianEligible).toBe(false)

    mkdirSync(join(workspace, '.ae', 'rules'), { recursive: true })
    writeFileSync(join(workspace, '.ae', 'rules', '10-project.json'), JSON.stringify({
      version: 1,
      rules: [
        { name: 'deny-curl', command: 'curl', action: 'deny', priority: 10 },
        { name: 'ask-git-push', command: 'git', argPattern: 'push', action: 'ask', priority: 10 },
      ],
    }))

    const projDenyStd = await policyEngine.evaluate({ command: 'curl', args: ['https://example.com'], sessionId: sessStd, workspaceRoot: workspace, dryRun: true })
    expect(projDenyStd.action).toBe('ask')
    expect(projDenyStd.rawRuleAction).toBe('deny')
    expect(projDenyStd.policyCategory).toBe('explicit_deny')
    expect(projDenyStd.guardianEligible).toBe(false)

    // 4. Safe mode host interpreter protection
    const nodeSafe = await policyEngine.evaluate({ command: 'node', args: ['-e', 'console.log(1)'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(nodeSafe.action).toBe('ask')
    expect(nodeSafe.policyCategory).toBe('host_interpreter')
    expect(nodeSafe.guardianEligible).toBe(false)

    const pySafe = await policyEngine.evaluate({ command: 'python', args: ['app.py'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(pySafe.action).toBe('ask')
    expect(pySafe.policyCategory).toBe('host_interpreter')
    expect(pySafe.guardianEligible).toBe(false)

    // 5. Safe mode path traversal protection
    const travSafe = await policyEngine.evaluate({ command: 'git', args: ['diff', '../../etc/passwd'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(travSafe.action).toBe('ask')
    expect(travSafe.policyCategory).toBe('path_traversal')
    expect(travSafe.guardianEligible).toBe(false)

    // 6. Eligible fallback_ask & explicit_ask
    const fallbackAsk = await policyEngine.evaluate({ command: 'git', args: ['status'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(fallbackAsk.action).toBe('ask')
    expect(fallbackAsk.rawRuleAction).toBe('ask')
    expect(fallbackAsk.policyCategory).toBe('fallback_ask')
    expect(fallbackAsk.guardianEligible).toBe(true)

    const explicitAsk = await policyEngine.evaluate({ command: 'git', args: ['push', 'origin', 'main'], sessionId: sessSafe, workspaceRoot: workspace, dryRun: true })
    expect(explicitAsk.action).toBe('ask')
    expect(explicitAsk.rawRuleAction).toBe('ask')
    expect(explicitAsk.policyCategory).toBe('explicit_ask')
    expect(explicitAsk.guardianEligible).toBe(true)
  })
})

describe('tool-batch Guardian integration', () => {
  it('auto-approves low-risk eligible command once, sets metadata.guardianApproval, and never pollutes session whitelist', async () => {
    const workspace = makeTempWorkspace()
    const sessionId = 'sess-batch-approve'
    setSecurityMode('default', sessionId, 'safe')

    const approveMeta: GuardianDecisionMeta = {
      decision: 'approve',
      riskLevel: 'low',
      reason: 'Read-only git status',
      modelKey: 'test-guardian-model',
      durationMs: 12,
      reviewedAt: Date.now(),
    }
    const mockReviewer = vi.fn(async () => approveMeta)
    const execMock = vi.fn(async () => ({ success: true, output: 'On branch main' }))
    const ctx = makeCtx({ sessionId, workspaceDir: workspace, guardianReviewer: mockReviewer, executeMock: execMock })

    const batch = await executeToolBatch(
      [{ call: { id: 'tc-approve-1', name: 'execute_cmd', args: { command: 'git', args: ['status'] } }, messageId: 'm-1' }],
      ctx,
    )

    expect(mockReviewer).toHaveBeenCalledTimes(1)
    expect(execMock).toHaveBeenCalledTimes(1)
    expect(batch.results[0].success).toBe(true)
    expect(batch.results[0].needsConfirmation).toBeFalsy()
    expect(batch.results[0].metadata?.guardianApproval).toEqual(approveMeta)

    // Single-use minimal grant: token consumed and session whitelist untouched
    expect(ctx.guardianApprovedCallIds?.has('tc-approve-1')).toBe(false)
    expect(isCommandApproved('default', sessionId, 'git', ['status'])).toBe(false)

    // Second call with a new toolCallId still goes through Guardian/policy (not auto-allowed by whitelist)
    await saveGuardianConfig({ enabled: false })
    const batch2 = await executeToolBatch(
      [{ call: { id: 'tc-approve-2', name: 'execute_cmd', args: { command: 'git', args: ['status'] } }, messageId: 'm-2' }],
      ctx,
    )
    expect(batch2.results[0].needsConfirmation).toBe(true)
    expect(execMock).toHaveBeenCalledTimes(1)
  })

  it('escalates to manual confirmation with pendingAction.guardianReview when reviewer escalates', async () => {
    const workspace = makeTempWorkspace()
    const sessionId = 'sess-batch-escalate'
    setSecurityMode('default', sessionId, 'safe')

    const escalateMeta: GuardianDecisionMeta = {
      decision: 'escalate',
      riskLevel: 'high',
      reason: 'Pushes commits to remote repository',
      modelKey: 'test-guardian-model',
      durationMs: 25,
      reviewedAt: Date.now(),
    }
    const mockReviewer = vi.fn(async () => escalateMeta)
    const execMock = vi.fn(async () => ({ success: true, output: 'should not run' }))
    const ctx = makeCtx({ sessionId, workspaceDir: workspace, guardianReviewer: mockReviewer, executeMock: execMock })

    const batch = await executeToolBatch(
      [{ call: { id: 'tc-esc-1', name: 'execute_cmd', args: { command: 'git', args: ['push'] } }, messageId: 'm-esc' }],
      ctx,
    )

    expect(mockReviewer).toHaveBeenCalledTimes(1)
    expect(execMock).toHaveBeenCalledTimes(0)
    expect(batch.results[0].needsConfirmation).toBe(true)
    expect(batch.results[0].pendingAction?.guardianReview).toEqual(escalateMeta)
  })

  it('NEVER invokes Guardian reviewer (0 calls) for any red-line or non-eligible confirmation', async () => {
    const workspace = makeTempWorkspace()
    mkdirSync(join(workspace, '.ae', 'rules'), { recursive: true })
    writeFileSync(join(workspace, '.ae', 'rules', '10-project.json'), JSON.stringify({
      version: 1,
      rules: [{ name: 'deny-curl', command: 'curl', action: 'deny', priority: 10 }],
    }))

    const sessSafe = 'sess-never-safe'
    const sessStd = 'sess-never-std'
    setSecurityMode('default', sessSafe, 'safe')
    setSecurityMode('default', sessStd, 'standard')

    const mockReviewer = vi.fn(async () => ({
      decision: 'approve' as const,
      riskLevel: 'low' as const,
      reason: 'Should never be called',
      durationMs: 1,
      reviewedAt: Date.now(),
    }))
    const execMock = vi.fn(async () => ({ success: true, output: 'unexpected' }))

    const ctxSafe = makeCtx({ sessionId: sessSafe, workspaceDir: workspace, guardianReviewer: mockReviewer, executeMock: execMock })
    const ctxStd = makeCtx({ sessionId: sessStd, workspaceDir: workspace, guardianReviewer: mockReviewer, executeMock: execMock })

    // 1. Hard delete
    const resDel = await executeToolBatch(
      [{ call: { id: 'tc-del', name: 'execute_cmd', args: { command: 'rm', args: ['-rf', 'foo'] } }, messageId: 'm1' }],
      ctxSafe,
    )
    expect(resDel.results[0].success).toBe(false)

    // 2. Safe host interpreter
    const resNode = await executeToolBatch(
      [{ call: { id: 'tc-node', name: 'execute_cmd', args: { command: 'node', args: ['-e', 'console.log(1)'] } }, messageId: 'm2' }],
      ctxSafe,
    )
    expect(resNode.results[0].needsConfirmation).toBe(true)
    expect(resNode.results[0].pendingAction?.guardianEligible).toBe(false)

    // 3. Explicit deny downgraded to ask in standard mode (built-in sudo + project curl)
    const resSudo = await executeToolBatch(
      [{ call: { id: 'tc-sudo', name: 'execute_cmd', args: { command: 'sudo', args: ['ls'] } }, messageId: 'm3' }],
      ctxStd,
    )
    expect(resSudo.results[0].needsConfirmation).toBe(true)
    expect(resSudo.results[0].pendingAction?.guardianEligible).toBe(false)

    const resCurl = await executeToolBatch(
      [{ call: { id: 'tc-curl', name: 'execute_cmd', args: { command: 'curl', args: ['https://example.com'] } }, messageId: 'm4' }],
      ctxStd,
    )
    expect(resCurl.results[0].needsConfirmation).toBe(true)
    expect(resCurl.results[0].pendingAction?.guardianEligible).toBe(false)

    // 4. Command injection downgraded to ask in standard mode
    const resInj = await executeToolBatch(
      [{ call: { id: 'tc-inj', name: 'execute_cmd', args: { command: 'echo', args: ['hi; whoami'] } }, messageId: 'm5' }],
      ctxStd,
    )
    expect(resInj.results[0].needsConfirmation).toBe(true)
    expect(resInj.results[0].pendingAction?.guardianEligible).toBe(false)

    // 5. Safe path traversal
    const resTrav = await executeToolBatch(
      [{ call: { id: 'tc-trav', name: 'execute_cmd', args: { command: 'git', args: ['diff', '../../etc/passwd'] } }, messageId: 'm6' }],
      ctxSafe,
    )
    expect(resTrav.results[0].needsConfirmation).toBe(true)
    expect(resTrav.results[0].pendingAction?.guardianEligible).toBe(false)

    // 6. ask_user and source_change confirmation
    const resAskUser = await executeToolBatch(
      [{ call: { id: 'tc-ask', name: 'ask_user', args: { question: 'continue?' } }, messageId: 'm7' }],
      ctxSafe,
    )
    expect(resAskUser.results[0].needsConfirmation).toBe(true)

    const resSrcChange = await executeToolBatch(
      [{ call: { id: 'tc-src', name: 'source_change_tool', args: {} }, messageId: 'm8' }],
      ctxSafe,
    )
    expect(resSrcChange.results[0].needsConfirmation).toBe(true)

    expect(mockReviewer).toHaveBeenCalledTimes(0)
    expect(execMock).toHaveBeenCalledTimes(0)
  })
})

describe('HTTP /security/guardian routes', () => {
  it('supports GET and PUT with strict server validation and audit logging', async () => {
    const app = Fastify()
    app.addHook('onRequest', async (request) => {
      ;(request as any).authContext = { tenantId: 'default', userId: 'admin-1', role: 'admin', roles: ['admin'] }
    })
    await app.register(securityRoutes)

    const getRes1 = await app.inject({ method: 'GET', url: '/security/guardian' })
    expect(getRes1.statusCode).toBe(200)
    expect(getRes1.json().data).toEqual({
      enabled: true,
      maxAutoApproveRisk: 'low',
      modelKey: 'test-guardian-model',
      timeoutMs: 5000,
    })

    const badRisk = await app.inject({
      method: 'PUT',
      url: '/security/guardian',
      payload: { maxAutoApproveRisk: 'medium' },
    })
    expect(badRisk.statusCode).toBe(400)

    const badTimeout = await app.inject({
      method: 'PUT',
      url: '/security/guardian',
      payload: { timeoutMs: 500 },
    })
    expect(badTimeout.statusCode).toBe(400)

    const putOk = await app.inject({
      method: 'PUT',
      url: '/security/guardian',
      payload: { enabled: true, modelKey: 'guardian-fast', timeoutMs: 9000 },
    })
    expect(putOk.statusCode).toBe(200)
    expect(putOk.json().data).toEqual({
      enabled: true,
      maxAutoApproveRisk: 'low',
      modelKey: 'guardian-fast',
      timeoutMs: 9000,
    })

    const logs = await auditLogStore.query({ tenantId: 'default', limit: 10 })
    expect(logs.list.some(item => item.target === 'guardian_config_updated')).toBe(true)

    await app.close()
  })
})
