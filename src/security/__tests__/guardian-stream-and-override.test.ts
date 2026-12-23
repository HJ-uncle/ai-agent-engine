import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurrentTurnProjection, decodeStreamChunk, type GuardianReviewEvent } from '../../core/stream-pipeline/stream-projection.js'
import { executeToolBatch } from '../../core/agent-loop/tool-batch.js'
import { ReActStrategy } from '../../core/agent-loop/react.js'
import { createAgentContext, type AgentContext, type PendingAction, type ToolResult } from '../../core/agent-context/index.js'
import { ToolRegistry } from '../../core/tool-registry/registry.js'
import { SQLiteConversationHistory } from '../../storage/conversation/index.js'
import { closeDb, initDb } from '../../storage/sqlite/db.js'
import { auditLogStore } from '../audit-log.js'
import { resetGuardianConfigCache, saveGuardianConfig, type GuardianDecisionMeta } from '../guardian-config.js'
import { clearSecurityMode, policyEngine, setSecurityMode } from '../policy-engine.js'
import type { LLMAdapter } from '../../core/llm-adapter/index.js'

const TENANT = 'tenant-p53'
const SESSION = 'session-p53'

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() { return noopLogger },
} as unknown as AgentContext['logger']

function makeTestContext(workspaceDir: string, tools: ToolRegistry, overrides: Partial<AgentContext> = {}): AgentContext {
  const ctx = createAgentContext({
    tenantId: TENANT,
    sessionId: SESSION,
    cwd: workspaceDir,
    tools,
    history: new SQLiteConversationHistory(),
    logger: noopLogger,
    modelName: 'test-provider/test-model',
  })
  ctx.workspaceDir = workspaceDir
  return Object.assign(ctx, overrides)
}

function makePendingTool(name: string, pendingAction: PendingAction, onApproved?: () => void) {
  return {
    name,
    description: `Mock tool ${name}`,
    parameters: { type: 'object' as const, properties: { command: { type: 'string' as const } } },
    async execute(_args: Record<string, unknown>, ctx: AgentContext): Promise<ToolResult> {
      const approved = ctx.approvedToolCallId === ctx.currentToolCallId
        || Boolean(ctx.currentToolCallId && ctx.guardianApprovedCallIds?.has(ctx.currentToolCallId))
      if (approved) {
        onApproved?.()
        return { success: true, status: 'succeeded', output: `${name} executed`, durationMs: 1 }
      }
      return {
        success: false,
        status: 'interrupted',
        needsConfirmation: true,
        output: `Confirm ${name}`,
        pendingAction,
        durationMs: 1,
      }
    },
  }
}

describe('P5-3: Guardian live review stream events, projection snapshot, override audit & hard redlines', () => {
  let tmpDir: string
  let prevDataDir: string | undefined

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-p53-guardian-'))
    prevDataDir = process.env.DATA_DIR
    process.env.DATA_DIR = path.join(tmpDir, 'agent.db')
    closeDb()
    await initDb()
    resetGuardianConfigCache()
    clearSecurityMode(TENANT, SESSION)
    await saveGuardianConfig({ enabled: true, maxAutoApproveRisk: 'low', timeoutMs: 8000 })
  })

  afterEach(async () => {
    vi.useRealTimers()
    clearSecurityMode(TENANT, SESSION)
    resetGuardianConfigCache()
    closeDb()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('emits phase=started immediately during a 3s delayed mock Guardian review and preserves started/completed in CurrentTurnProjection.snapshot()', async () => {
    vi.useFakeTimers()
    const tools = new ToolRegistry()
    let executed = false
    tools.register(makePendingTool('execute_cmd', {
      type: 'command',
      command: 'npm test',
      reason: 'Command requires confirmation',
      guardianEligible: true,
    }, () => { executed = true }))

    const emitted: GuardianReviewEvent[] = []
    const projection = new CurrentTurnProjection()
    const pushWireFrame = (event: GuardianReviewEvent) => {
      emitted.push(event)
      const decoded = decodeStreamChunk('\x00__guardian_review__' + JSON.stringify(event))
      expect(decoded).not.toBeNull()
      projection.apply(decoded!)
    }

    const ctx = makeTestContext(tmpDir, tools, {
      emitGuardianReview: pushWireFrame,
      guardianReviewer: () => new Promise<GuardianDecisionMeta>(resolve => {
        setTimeout(() => {
          resolve({
            decision: 'approve',
            riskLevel: 'low',
            reason: 'Safe unit test command inside workspace',
            modelKey: 'test-provider/guardian-mini',
            durationMs: 3000,
            reviewedAt: Date.now(),
          })
        }, 3000)
      }),
    })

    const batchPromise = executeToolBatch(
      [{ call: { id: 'tc-delay-1', name: 'execute_cmd', args: { command: 'npm test' } }, messageId: 'msg-1' }],
      ctx,
    )

    // Flush microtasks up to guardianReviewer suspension — started must be emitted IMMEDIATELY!
    await vi.advanceTimersByTimeAsync(10)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      phase: 'started',
      toolCallId: 'tc-delay-1',
      toolName: 'execute_cmd',
    })
    expect(typeof emitted[0].startedAt).toBe('number')

    // Snapshot mid-flight must retain phase='started' so reconnecting UI restores live review state.
    const midSnapshot = projection.snapshot()
    const midGuardian = midSnapshot.find(env => 'guardianReview' in env)
    expect(midGuardian?.guardianReview).toMatchObject({
      phase: 'started',
      toolCallId: 'tc-delay-1',
      toolName: 'execute_cmd',
    })

    // Advance the full 3s review delay.
    await vi.advanceTimersByTimeAsync(3000)
    const batch = await batchPromise
    expect(executed).toBe(true)
    expect(batch.results[0].success).toBe(true)
    expect(emitted).toHaveLength(2)
    expect(emitted[1]).toMatchObject({
      phase: 'completed',
      toolCallId: 'tc-delay-1',
      toolName: 'execute_cmd',
      decision: 'approve',
      riskLevel: 'low',
      reason: 'Safe unit test command inside workspace',
      modelKey: 'test-provider/guardian-mini',
      durationMs: 3000,
    })

    const finalSnapshot = projection.snapshot()
    const finalGuardian = finalSnapshot.find(env => 'guardianReview' in env)
    expect(finalGuardian?.guardianReview).toMatchObject({
      phase: 'completed',
      toolCallId: 'tc-delay-1',
      decision: 'approve',
      riskLevel: 'low',
    })
  })

  it('always emits phase=completed with Fail-Closed escalate + fallback=true when Guardian throws or times out', async () => {
    const tools = new ToolRegistry()
    tools.register(makePendingTool('execute_cmd', {
      type: 'command',
      command: 'git push origin feature',
      reason: 'Requires confirmation',
      guardianEligible: true,
    }))

    // Case 1: reviewer throws unexpected error
    const throwEvents: GuardianReviewEvent[] = []
    const ctxThrow = makeTestContext(tmpDir, tools, {
      emitGuardianReview: ev => throwEvents.push(ev),
      guardianReviewer: async () => {
        throw new Error('Upstream provider 503')
      },
    })
    const resThrow = await executeToolBatch(
      [{ call: { id: 'tc-throw-1', name: 'execute_cmd', args: { command: 'git push origin feature' } }, messageId: 'msg-2' }],
      ctxThrow,
    )
    expect(resThrow.results[0].needsConfirmation).toBe(true)
    expect(resThrow.results[0].pendingAction?.guardianReview).toMatchObject({
      decision: 'escalate',
      riskLevel: 'unknown',
      fallback: true,
      fallbackCode: 'provider_error',
    })
    expect(throwEvents.map(e => e.phase)).toEqual(['started', 'completed'])
    expect(throwEvents[1]).toMatchObject({
      phase: 'completed',
      decision: 'escalate',
      fallback: true,
      fallbackCode: 'provider_error',
    })

    // Case 2: reviewer returns timeout fallback
    const timeoutEvents: GuardianReviewEvent[] = []
    const ctxTimeout = makeTestContext(tmpDir, tools, {
      emitGuardianReview: ev => timeoutEvents.push(ev),
      guardianReviewer: async () => ({
        decision: 'escalate',
        riskLevel: 'unknown',
        reason: 'Guardian review timed out after 8000ms',
        modelKey: 'test-provider/guardian-mini',
        durationMs: 8000,
        fallback: true,
        fallbackCode: 'timeout',
        reviewedAt: Date.now(),
      }),
    })
    const resTimeout = await executeToolBatch(
      [{ call: { id: 'tc-timeout-1', name: 'execute_cmd', args: { command: 'git push origin feature' } }, messageId: 'msg-3' }],
      ctxTimeout,
    )
    expect(resTimeout.results[0].needsConfirmation).toBe(true)
    expect(resTimeout.results[0].pendingAction?.guardianReview).toMatchObject({
      decision: 'escalate',
      fallback: true,
      fallbackCode: 'timeout',
    })
    expect(timeoutEvents.map(e => e.phase)).toEqual(['started', 'completed'])
    expect(timeoutEvents[1]).toMatchObject({
      phase: 'completed',
      decision: 'escalate',
      fallback: true,
      fallbackCode: 'timeout',
    })
  })

  it('records guardian_overridden audit when user approves a pendingAction escalated/fallback by Guardian', async () => {
    const tools = new ToolRegistry()
    let executedCount = 0
    tools.register(makePendingTool('execute_cmd', {
      type: 'command',
      command: 'npm publish --dry-run',
      reason: 'Command requires confirmation',
      guardianEligible: true,
    }, () => { executedCount++ }))

    const mockAdapter: LLMAdapter = {
      name: 'mock',
      async *chatStream() {
        yield { type: 'text', content: 'Done after manual approval.' }
        yield { type: 'done', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
      },
    } as unknown as LLMAdapter

    const guardianMeta: GuardianDecisionMeta = {
      decision: 'escalate',
      riskLevel: 'high',
      reason: 'Publish operation carries release impact',
      modelKey: 'test-provider/guardian-mini',
      durationMs: 120,
      fallback: false,
      reviewedAt: Date.now(),
    }

    const ctxApproved = makeTestContext(tmpDir, tools, {
      resumeToolCalls: [{
        toolCall: { id: 'tc-override-1', name: 'execute_cmd', args: { command: 'npm publish --dry-run' } },
        messageId: 'msg-override-1',
        decision: 'approved',
        output: 'approved',
        pendingAction: {
          type: 'command',
          command: 'npm publish --dry-run',
          guardianEligible: true,
          guardianReview: guardianMeta,
        },
      }],
    })

    const strategy = new ReActStrategy(mockAdapter, { maxIterations: 2 })
    for await (const _chunk of strategy.run(null, ctxApproved)) {
      // consume stream to completion
    }
    expect(executedCount).toBe(1)

    const { list: entries } = await auditLogStore.query({ tenantId: TENANT, limit: 20 })
    const overrideEntry = entries.find(e => e.target === 'guardian_overridden')
    expect(overrideEntry).toBeDefined()
    expect(overrideEntry?.decision).toBe('allow')
    expect(overrideEntry?.category).toBe('cmd')
    expect(overrideEntry?.details).toMatchObject({
      event: 'guardian_overridden',
      toolName: 'execute_cmd',
      toolCallId: 'tc-override-1',
      guardianDecision: 'escalate',
      guardianRiskLevel: 'high',
      guardianReason: 'Publish operation carries release impact',
      fallback: false,
      approvedByUser: true,
    })

    // User rejection must NOT emit guardian_overridden audit.
    const ctxRejected = makeTestContext(tmpDir, tools, {
      resumeToolCalls: [{
        toolCall: { id: 'tc-reject-1', name: 'execute_cmd', args: { command: 'npm publish --dry-run' } },
        messageId: 'msg-reject-1',
        decision: 'rejected',
        output: 'rejected',
        pendingAction: {
          type: 'command',
          command: 'npm publish --dry-run',
          guardianEligible: true,
          guardianReview: {
            ...guardianMeta,
            fallback: true,
            fallbackCode: 'timeout',
          },
        },
      }],
    })
    for await (const _chunk of strategy.run(null, ctxRejected)) {
      // consume
    }
    const { list: entriesAfterReject } = await auditLogStore.query({ tenantId: TENANT, limit: 20 })
    const overrides = entriesAfterReject.filter(e => e.target === 'guardian_overridden')
    expect(overrides).toHaveLength(1)
  })

  it('strictly enforces hard redlines: delete, injection, explicit deny, safe host-interpreter, and path traversal are never guardianEligible', async () => {
    const sessStd = `${SESSION}-std`
    const sessSafe = `${SESSION}-safe`
    setSecurityMode(TENANT, sessStd, 'standard')
    setSecurityMode(TENANT, sessSafe, 'safe')

    // 1. Hard deletes (DELETE_COMMANDS, git clean, inlineDeleteHits)
    const rmDecision = await policyEngine.evaluate({
      command: 'rm', args: ['-rf', 'dist'], tenantId: TENANT, sessionId: sessStd, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(rmDecision.guardianEligible).toBe(false)

    const gitCleanDecision = await policyEngine.evaluate({
      command: 'git', args: ['clean', '-fdx'], tenantId: TENANT, sessionId: sessStd, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(gitCleanDecision.guardianEligible).toBe(false)

    const inlineDeleteDecision = await policyEngine.evaluate({
      command: 'node',
      args: ['-e', "require('fs').rmSync('dist', { recursive: true, force: true })"],
      tenantId: TENANT, sessionId: sessStd, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(inlineDeleteDecision.guardianEligible).toBe(false)

    // 2. Command injection
    const injectionDecision = await policyEngine.evaluate({
      command: 'echo', args: ['hi; whoami'], tenantId: TENANT, sessionId: sessStd, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(injectionDecision.guardianEligible).toBe(false)

    // 3. Explicit deny rule (including standard-mode downgrade to ask)
    fs.mkdirSync(path.join(tmpDir, '.ae', 'rules'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, '.ae', 'rules', '10-project.json'), JSON.stringify({
      version: 1,
      rules: [
        { name: 'deny-curl', command: 'curl', action: 'deny', priority: 10 },
      ],
    }))
    const denyDecision = await policyEngine.evaluate({
      command: 'curl', args: ['https://example.com'], tenantId: TENANT, sessionId: sessStd, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(denyDecision.guardianEligible).toBe(false)

    // 4. Safe mode host interpreter protection
    const safeInterpDecision = await policyEngine.evaluate({
      command: 'python', args: ['-c', 'print(1)'], tenantId: TENANT, sessionId: sessSafe, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(safeInterpDecision.guardianEligible).toBe(false)

    // 5. Path traversal
    const traversalDecision = await policyEngine.evaluate({
      command: 'git', args: ['diff', '../../etc/passwd'], tenantId: TENANT, sessionId: sessSafe, workspaceRoot: tmpDir, dryRun: true,
    })
    expect(traversalDecision.guardianEligible).toBe(false)

    // 6. Verify executeToolBatch NEVER invokes Guardian or emits guardianReview for guardianEligible=false actions
    const tools = new ToolRegistry()
    tools.register(makePendingTool('execute_cmd', {
      type: 'command',
      command: 'rm -rf dist',
      reason: 'Hard delete redline',
      guardianEligible: false,
    }))
    const reviewerSpy = vi.fn()
    const streamSpy = vi.fn()
    const ctx = makeTestContext(tmpDir, tools, {
      guardianReviewer: reviewerSpy,
      emitGuardianReview: streamSpy,
    })
    const batch = await executeToolBatch(
      [{ call: { id: 'tc-redline-1', name: 'execute_cmd', args: { command: 'rm -rf dist' } }, messageId: 'msg-redline' }],
      ctx,
    )
    expect(batch.results[0].needsConfirmation).toBe(true)
    expect(reviewerSpy).not.toHaveBeenCalled()
    expect(streamSpy).not.toHaveBeenCalled()

    clearSecurityMode(TENANT, sessStd)
    clearSecurityMode(TENANT, sessSafe)
  })
})
