/** Real SQLite admission, child history and projection; only model execution is scripted. */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pino } from 'pino'
import type { AgentContext } from '../../../core/agent-context/types.js'
import * as database from '../../../storage/sqlite/db.js'
import { LocalSqliteProcessClient } from '../../../storage/sqlite/local-process-client.js'
import { RootRunStore } from '../../../storage/root-runs/index.js'
import { createConversationHistory } from '../../../storage/conversation/factory.js'
import { SubagentStore } from '../../../core/subagent/store.js'
import * as runners from '../../../core/subagent/runner.js'
import { CollaborationRuntime } from '../../../core/collaboration/runtime.js'
import { CollaborationStore } from '../../../core/collaboration/store.js'
import { ExecutionOwners, initializeOwnedExecutionStartup } from '../../../core/collaboration/execution-owner.js'
import { ToolRegistry } from '../../../core/tool-registry/index.js'
import { WorkspaceManager, workspaceManager } from '../../../workspace/index.js'
import { subagentDirectoryTool, subagentFollowupTool, subagentRequestInputTool, buildSubagentTeamContext } from '../team-tools.js'
import { executeSubagent } from '../subagent-tool.js'
import { readFileTool, writeFileTool } from '../../file/super-file-tool.js'
import { listFilesTool } from '../../file/basic.js'
import { globTool } from '../../search/glob-tool.js'
import { grepTool } from '../../search/grep-tool.js'
import { cmdTool } from '../../cmd/execute-command.js'
import { buildRuntimeCapabilities, buildRuntimeCapabilitiesPrompt } from '../../../core/runtime-capabilities.js'
import { setSecurityMode, clearSecurityMode } from '../../../security/policy-engine.js'
import { subagentReadResultTool } from '../async-tools.js'
import { getToolOutputLimit } from '../../../core/agent-loop/tool-output-limit.js'
import { getSubagentPayloadFiles } from '../../../core/subagent/payload-files.js'

const model = vi.hoisted(() => ({ calls: 0, histories: [] as string[], inputs: [] as Array<string | null>, checkChild: undefined as ((child: AgentContext) => Promise<void>) | undefined }))
vi.mock('../../../core/llm-adapter/resolve-model.js', () => ({
  resolveModelConfig: async () => ({ model: 'scripted', provider: 'fixture', capabilities: { contextWindow: 100_000 } }),
  createAdapterFromResolved: () => ({}),
}))
vi.mock('../../../core/agent-loop/react.js', () => ({ ReActStrategy: class {
  async *run(task: string | null, child: AgentContext) {
    model.calls++
    model.inputs.push(task)
    await model.checkChild?.(child)
    model.histories.push(JSON.stringify(await child.history.getHistory(child)))
    if (task !== null) await child.history.append({ id: `followup-user-${child.runId}`, role: 'user', content: task }, child)
    await child.history.append({ id: `followup-answer-${child.runId}`, role: 'assistant', content: 'Verified follow-up' }, child)
    await child.runObserver?.onOutcome?.({ status: 'succeeded', output: 'Verified follow-up' })
    yield ''
  }
} }))

let directory: string, db: LocalSqliteProcessClient, store: SubagentStore, runner: runners.SubagentRunner
let runtime: CollaborationRuntime, owners: ExecutionOwners, parent: AgentContext, manager: WorkspaceManager
let id = 0
beforeEach(async () => {
  await database.closeDb()
  // The SQLite continuation cases require history tables even under a desktop host.
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
  vi.stubEnv('AETHER_ASSOCIATED_DB', undefined)
  vi.stubEnv('AETHER_SQLITE_MODE', undefined)
  vi.stubEnv('AUTH_ENABLED', 'true'); vi.stubEnv('AETHER_DESKTOP_OWNED', '0')
  fs.mkdirSync('.e2e-tmp', { recursive: true }); directory = path.join(fs.mkdtempSync(path.resolve('.e2e-tmp/team-tools-')), 'project'); fs.mkdirSync(directory)
  vi.stubEnv('DATA_DIR', path.join(directory, 'fixture.db')); vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  const scratch = path.join(path.dirname(directory), 'scratch')
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', path.dirname(directory))
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(directory, 'bindings.json'))
  vi.stubEnv('WORKSPACE_ROOT', scratch)
  manager = new WorkspaceManager(scratch)
  manager.bind({ tenantId: 'team', sessionId: 'parent' }, directory)
  vi.spyOn(workspaceManager, 'getWorkingDirectory').mockImplementation(scope => manager.getWorkingDirectory(scope))
  vi.spyOn(workspaceManager, 'getPaths').mockImplementation(scope => manager.getPaths(scope))
  vi.spyOn(workspaceManager, 'getBindingSnapshot').mockImplementation(scope => manager.getBindingSnapshot(scope))
  vi.spyOn(workspaceManager, 'bindingReadGuard').mockImplementation((scope, expected) => manager.bindingReadGuard(scope, expected))
  vi.spyOn(workspaceManager, 'getScratchDirectory').mockImplementation(scope => manager.getScratchDirectory(scope))
  vi.spyOn(workspaceManager, 'resolveSafePath').mockImplementation((scope, value) => manager.resolveSafePath(scope, value))
  vi.spyOn(workspaceManager, 'resolveReadPath').mockImplementation((scope, value) => manager.resolveReadPath(scope, value))
  vi.spyOn(workspaceManager, 'resolveReadPathForSnapshot').mockImplementation((scope, snapshot, value) => manager.resolveReadPathForSnapshot(scope, snapshot, value))
  vi.spyOn(workspaceManager, 'inheritChildWorkspace').mockImplementation((child, source, roots) => manager.inheritChildWorkspace(child, source, roots))
  db = new LocalSqliteProcessClient({ url: 'file:' + path.join(directory, 'fixture.db').replaceAll('\\', '/') })
  vi.spyOn(database, 'getDb').mockReturnValue(db); await database.initDb()
  const roots = new RootRunStore(() => db), root = await roots.create('team', 'parent', 'scripted', [directory], {})
  store = new SubagentStore(db); runner = new runners.SubagentRunner(store)
  vi.spyOn(runners, 'getSubagentRunner').mockReturnValue(runner)
  runtime = new CollaborationRuntime(new CollaborationStore(db), store); owners = new ExecutionOwners(db, runtime)
  const executionOwner = await owners.admitRoot({ tenantId: 'team', rootRunId: root.runId, rootAttemptId: (await roots.get('team', root.runId))!.attemptId, controller: new AbortController() })
  const tools = new ToolRegistry(); tools.register(subagentDirectoryTool); tools.register(subagentFollowupTool)
  tools.register({ name: 'subagent', description: '', parameters: {}, execute: vi.fn() })
  parent = { tenantId: 'team', sessionId: 'parent', rootSessionId: 'parent', rootRunId: root.runId, turnId: root.turnId, conversationId: root.turnId,
    workspacePaths: [directory], workspaceDir: directory, projectRoot: directory, cwd: directory, modelName: 'scripted', executionOwner, tools, history: createConversationHistory(), logger: pino({ level: 'silent' }) } as AgentContext
  model.calls = 0; model.histories = []; model.inputs = []; model.checkChild = undefined
})
afterEach(async () => {
  clearSecurityMode('team', 'parent')
  await database.closeDb(); await db.closeWithReceipt(); vi.restoreAllMocks(); vi.unstubAllEnvs()
  const fixture = path.dirname(directory)
  if (path.dirname(fixture) !== path.resolve('.e2e-tmp') || !path.basename(fixture).startsWith('team-tools-')) throw new Error('Unsafe test cleanup')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})

async function anchor(name = 'subagent_followup') {
  parent.currentToolCallId = `tool-${++id}`; parent.currentMessageId = `message-${id}`
  await parent.history.append({ id: parent.currentMessageId, role: 'assistant', content: '', toolCall: { id: parent.currentToolCallId, name, args: {} }, ...{ conversationId: parent.turnId } }, parent)
}
async function seed(legacyWorkspace = false, workspacePaths = [directory], stopped = false) {
  await anchor('subagent_start')
  return runner.run({ tenantId: parent.tenantId, parentSessionId: 'parent', rootSessionId: 'parent', parentConversationId: parent.turnId!,
    parentMessageId: parent.currentMessageId!, parentToolCallId: parent.currentToolCallId!, task: 'Build chart component', description: 'Chart executor', modelId: 'scripted',
    continuation: { builtinRole: 'executor', builtinRoleVersion: 1, readOnly: false, ...(stopped ? { userDelegated: true } : {}), systemPrompt: 'PRIVATE_PROMPT', toolNames: [], workspacePaths: legacyWorkspace ? [] : workspacePaths, ...(legacyWorkspace ? { projectRoot: directory, cwd: directory } : {}) } }, parent, async execution => {
      await parent.history.append({ id: 'retained-context', role: 'assistant', content: 'Chart uses the existing canvas API' }, { tenantId: 'team', sessionId: execution.snapshot.childSessionId })
      await execution.observer.onOutcome(stopped ? { status: 'cancelled', stopReason: 'user_cancelled', partialOutput: 'Chart stopped' } : { status: 'succeeded', output: 'Chart completed' })
    })
}

async function questioningChild() {
  const ticket = owners.reserveChild(parent.executionOwner!)
  const admitted = await runtime.admitChild(owners.producerForExecution(parent.executionOwner!), { tenantId: 'team', parentSessionId: 'parent', rootSessionId: 'parent', parentConversationId: parent.turnId!,
    parentMessageId: `question-parent-${++id}`, parentToolCallId: `question-dispatch-${id}`, task: 'Choose a document format', description: 'Document executor', modelId: 'scripted' })
  const run = admitted.mutation.header
  const child: AgentContext = { ...parent, sessionId: run.childSessionId, parentSessionId: parent.sessionId, runId: run.runId,
    executionOwner: owners.attachChild(ticket, run.runId, admitted.producer), currentMessageId: `question-message-${id}`, currentToolCallId: `question-tool-${id}` }
  await child.history.append({ id: child.currentMessageId, role: 'assistant', content: '', toolCall: { id: child.currentToolCallId!, name: 'subagent_request_input', args: {} }, ...{ conversationId: child.turnId } }, child)
  return { child, producer: admitted.producer }
}

describe('persistent child directory and follow-up', () => {
  it('links new and resumed runs only to exact parent items without rebinding the original', async () => {
    const { TodoStore } = await import('../../../storage/todo/index.js')
    const { plan } = await new TodoStore().updatePlan('team', 'parent', { plan: [
      { step: 'Design', status: 'completed' }, { step: 'Verify', status: 'in_progress' },
    ] })
    await anchor('subagent_start')
    const args = { task: 'Check chart styles', builtinRole: 'research' }
    expect((await executeSubagent({ ...args, planStepId: 'missing' }, parent)).success).toBe(false)
    const started = await executeSubagent({ ...args, planStepId: plan[0].id }, parent, { asynchronous: true })
    expect(started.success, started.output).toBe(true)
    const first = JSON.parse(started.output)
    expect(first.planStepId).toBe(plan[0].id)
    expect(await runner.waitOwned(parent, first.runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { planStepId: plan[0].id } })
    await anchor()
    const follow = { runId: first.runId, message: 'Verify chart labels', planStepId: plan[1].id }
    const next = await subagentFollowupTool.execute(follow, parent)
    expect(next.success, next.output).toBe(true)
    expect(JSON.parse(next.output)).toMatchObject({ childSessionId: first.childSessionId, planStepId: plan[1].id })
    expect((await subagentFollowupTool.execute({ ...follow, planStepId: plan[0].id }, parent)).success).toBe(false)
    expect(await runner.waitOwned(parent, JSON.parse(next.output).runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { planStepId: plan[1].id } })
    expect((await store.getRunHeader('team', first.runId))?.planStepId).toBe(plan[0].id)
  })

  it('requires a current explicit user selection to revive an individually stopped child even with old delegated permissions', async () => {
    const original = await seed(false, [directory], true), previous = (await store.getRunHeader('team', original.runId, true))!
    await parent.history.append({ id: 'stopped-delegation', role: 'user', content: previous.task,
      metadata: { subagentRunId: previous.runId }, ...{ conversationId: previous.parentConversationId } }, { tenantId: 'team', sessionId: original.childSessionId })
    await anchor('subagent_start')
    expect(await executeSubagent({ resumeRunId: original.runId, userDelegated: true }, parent, { asynchronous: true }))
      .toMatchObject({ success: false, metadata: { code: 'SUBAGENT_EXPLICIT_CONTINUATION_REQUIRED' } })
    const continuingParent: AgentContext = { ...parent, executionContinuation: { kind: 'root', previousAttemptId: 'before', attemptId: 'after' } }
    expect(await executeSubagent({ resumeRunId: original.runId, task: 'Continue with this manufactured follow-up' }, continuingParent, { asynchronous: true }))
      .toMatchObject({ success: false, metadata: { code: 'SUBAGENT_EXPLICIT_CONTINUATION_REQUIRED' } })
    expect(model.calls).toBe(0)
    expect((await store.latestChildHeader('team', 'parent', original.childSessionId))?.runId).toBe(original.runId)
    const accepted = await executeSubagent({ resumeRunId: original.runId }, parent, { asynchronous: true, userDelegated: true })
    expect(accepted.success, accepted.output).toBe(true)
    expect(await runner.waitOwned(parent, JSON.parse(accepted.output).runId, { timeoutMs: 3000 }))
      .toMatchObject({ state: 'completed', run: { status: 'succeeded', childSessionId: original.childSessionId } })
    expect(model.inputs).toEqual([null])
  })
  it.each(['jsonl', 'sqlite'])('explicit no-task %s continuation uses the original input, identity and model once', async backend => {
    vi.stubEnv('HISTORY_BACKEND', backend); parent.history = createConversationHistory()
    const original = await seed(), previous = (await store.getRunHeader('team', original.runId, true))!
    const childScope = { tenantId: 'team', sessionId: original.childSessionId }
    await parent.history.append({ id: 'original-delegation', role: 'user', content: previous.task,
      metadata: { subagentRunId: previous.runId }, ...{ conversationId: previous.parentConversationId } }, childScope)
    await anchor('subagent_start')
    model.checkChild = async child => {
      expect(child.executionAttemptId).toBe(child.runId)
      expect(child.executionContinuation).toMatchObject({ kind: 'child', previousRunId: original.runId, attemptId: child.runId })
    }
    const result = await executeSubagent({ resumeRunId: original.runId }, parent, { asynchronous: true })
    expect(result.success, result.output).toBe(true)
    const admitted = JSON.parse(result.output)
    expect(await runner.waitOwned(parent, admitted.runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: {
      status: 'succeeded', childSessionId: original.childSessionId, continuationMode: 'continue', taskTurnId: previous.parentConversationId } })
    const repeat = await executeSubagent({ resumeRunId: original.runId }, parent, { asynchronous: true })
    expect(JSON.parse(repeat.output).runId).toBe(admitted.runId)
    expect(model.inputs).toEqual([null]); expect(model.calls).toBe(1)
    expect((await parent.history.getFullHistory(childScope)).filter(message => message.role === 'user')).toHaveLength(1)
    await anchor('subagent_start')
    await expect(executeSubagent({ resumeRunId: original.runId }, parent, { asynchronous: true })).rejects.toThrow('SUBAGENT_RESUME_STALE')
  })
  it('settles the canonical executor, parent projection and ticket when the result volume fails', async () => {
    await anchor('subagent_start')
    await store.initialize()
    vi.spyOn(await getSubagentPayloadFiles(db), 'put').mockRejectedValue(new Error('fixture result volume unavailable'))
    const start = await runner.start({ tenantId: 'team', rootSessionId: 'parent', parentSessionId: 'parent',
      parentConversationId: parent.turnId!, parentMessageId: parent.currentMessageId!, parentToolCallId: parent.currentToolCallId!,
      task: 'Return final evidence', description: 'Result storage failure', modelId: 'fixture' }, parent, async ({ observer }) => {
      await observer.onOutcome({ status: 'succeeded', finalOutput: 'Candidate result' })
    })
    expect(await start.completion).toMatchObject({ status: 'failed', stopReason: 'result_persistence_failed', error: { code: 'RESULT_PERSIST_FAILED' } })
    const waited = await runner.waitOwned(parent, start.runId, { timeoutMs: 0 })
    expect(waited).toMatchObject({ state: 'completed', run: { status: 'failed', error: { code: 'RESULT_PERSIST_FAILED' } } })
    const result = (await parent.history.getHistory(parent)).find(message => message.id === 'subagent-result:' + start.runId)
    expect(result?.content).toContain('RESULT_PERSIST_FAILED'); expect(result?.metadata?.subagent).not.toHaveProperty('resultRef')
  })

  it('lets the parent read persisted earlier results within Work output limits and rejects forged authority', async () => {
    vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '4000')
    const value = await store.createRunDelta({ tenantId: 'team', parentSessionId: 'parent', rootSessionId: 'parent',
      parentConversationId: 'prior-turn', parentMessageId: 'prior-message', parentToolCallId: 'prior-call', task: 'Prior result', description: 'Prior result', modelId: 'fixture' })
    const body = '结论🙂\u0000\n"\\'.repeat(1800), { summary, ...metadata } = await store.prepareResult('team', body, 'final')
    await store.appendHeader('team', value.header.runId, 'finished', { status: 'succeeded', resultSummary: summary, ...metadata })
    let offset = 0, actual = ''
    while (true) {
      const result = await subagentReadResultTool.execute({ runId: value.header.runId, offset, limitBytes: 65536 }, parent)
      expect(result.success).toBe(true); expect(result.output.length).toBeLessThanOrEqual(getToolOutputLimit(parent.toolProfile, parent))
      const page = JSON.parse(result.output)
      expect(page).toMatchObject({ resultHash: metadata.resultHash, offset, totalBytes: Buffer.byteLength(body) })
      actual += page.text
      if (!page.hasMore) break
      expect(result.output.indexOf('"nextOffset"')).toBeLessThan(result.output.indexOf('"text"'))
      expect(page.nextOffset).toBeGreaterThan(offset); offset = page.nextOffset
    }
    expect(actual).toBe(body)
    expect((await subagentReadResultTool.execute({ runId: value.header.runId, tenantId: 'team' }, parent)).success).toBe(false)
    expect((await subagentReadResultTool.execute({ runId: value.header.runId, resultRef: metadata.resultRef }, parent)).success).toBe(false)
    expect((await subagentReadResultTool.execute({ runId: value.header.runId }, { ...parent, sessionId: 'foreign-parent' })).success).toBe(false)
    const { child } = await questioningChild()
    expect((await subagentReadResultTool.execute({ runId: value.header.runId }, child)).success).toBe(false)
    const sibling = await seed()
    expect((await subagentReadResultTool.execute({ runId: sibling.runId }, child)).success).toBe(true)
  })

  it.each([false, true])('rejects no-task follow-ups before mailbox delivery or admission (active=%s)', async active => {
    const original = await seed()
    if (active) await runtime.admitChild(owners.producerForExecution(parent.executionOwner!), {
      tenantId: 'team', parentSessionId: 'parent', rootSessionId: 'parent', parentConversationId: parent.turnId!,
      parentMessageId: 'active-empty-guard', parentToolCallId: 'active-empty-guard', task: 'Active task',
      description: 'Active task', modelId: 'scripted', resumeFromRunId: original.runId,
    })
    const before = await store.listRunsForParent('team', 'parent')
    const send = vi.spyOn(runtime, 'send'), reserve = vi.spyOn(store, 'reserveFollowup')
    await anchor()
    for (const message of ['', ' \n\t', '!', '！？……', '\u200b\u200d', '👍✨']) {
      const result = await subagentFollowupTool.execute({ childSessionId: original.childSessionId, message }, parent)
      expect(result.success, message).toBe(false)
    }
    expect(send).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
    expect(await store.listRunsForParent('team', 'parent')).toEqual(before)
    expect(model.calls).toBe(0)
  })

  it('captures the authoritative bound workspace when a new request omits workspace paths', async () => {
    await anchor('subagent_start')
    const result = await executeSubagent({ builtinRole: 'executor', task: 'Build in the existing workspace' }, {
      ...parent, workspacePaths: [], projectRoot: path.join(directory, 'scratch'), cwd: path.join(directory, 'scratch'),
    }, { asynchronous: true })
    expect(result.success, result.output).toBe(true)
    const started = JSON.parse(result.output)
    expect(await runner.waitOwned(parent, started.runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })
    expect((await store.getRunHeader('team', started.runId, true))?.continuation?.projectRoot).toBe(directory)
  })

  it.each(['jsonl', 'sqlite'])('continues a completed %s child once, preserving context and the original real projection anchor', async backend => {
    vi.stubEnv('HISTORY_BACKEND', backend); parent.history = createConversationHistory()
    const original = await seed(); await anchor()
    const firstAnchor = parent.currentToolCallId
    const input = { childSessionId: original.childSessionId, message: 'Add chart keyboard navigation', requestKey: 'same-followup' }
    const result = await subagentFollowupTool.execute(input, parent)
    expect(result.success, result.output).toBe(true)
    const admission = JSON.parse(result.output)
    expect(admission.childSessionId).toBe(original.childSessionId)
    expect(admission.runId).not.toBe(original.runId)
    const outcome = await runner.waitOwned(parent, admission.runId, { timeoutMs: 3000 })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })
    await anchor()
    const repeated = await subagentFollowupTool.execute(input, parent)
    expect(repeated.success, repeated.output).toBe(true)
    expect(JSON.parse(repeated.output).runId).toBe(admission.runId)
    expect(model.calls).toBe(1); expect(model.histories[0]).toContain('existing canvas API')
    expect((await store.getRunHeader('team', admission.runId))?.parentToolCallId).toBe(firstAnchor)
    expect((await parent.history.getFullHistory(parent)).find(message => message.id === 'subagent-result:' + admission.runId)).toBeDefined()
    expect((await subagentFollowupTool.execute({ ...input, message: 'Different payload' }, parent)).success).toBe(false)
    const page = JSON.parse((await subagentDirectoryTool.execute({}, parent)).output)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ runId: admission.runId, builtinRole: 'executor', builtinRoleVersion: 1, canResume: true })
    expect(JSON.stringify(page)).not.toContain('PRIVATE_PROMPT')
  })

  it('routes active follow-ups through the persistent mailbox and never starts a duplicate child', async () => {
    const original = await seed()
    const mutation = await runtime.admitChild(owners.producerForExecution(parent.executionOwner!), { tenantId: 'team', parentSessionId: 'parent', rootSessionId: 'parent', parentConversationId: parent.turnId!,
      parentMessageId: 'active', parentToolCallId: 'active', task: 'Active task', description: 'Active task', modelId: 'scripted', resumeFromRunId: original.runId })
    await anchor()
    const input = { childSessionId: original.childSessionId, message: 'Use the existing API', requestKey: 'active-update' }
    const result = await subagentFollowupTool.execute(input, parent)
    expect(result.success, result.output).toBe(true)
    expect(JSON.parse(result.output)).toMatchObject({ action: 'queued', receipt: { delivery: { state: 'pending' } } })
    await anchor()
    expect(JSON.parse((await subagentFollowupTool.execute(input, parent)).output).receipt.messageId).toBe(JSON.parse(result.output).receipt.messageId)
    expect(model.calls).toBe(0)
    expect((await store.latestChildHeader('team', 'parent', original.childSessionId))?.runId).toBe(mutation.mutation.header.runId)
  })

  it('scopes and bounds discovery, validates workspace, and includes reusable children in the parent prompt', async () => {
    const first = await seed(); const second = await seed()
    const one = await store.listChildSessionsPage('team', 'parent', { limit: 1 })
    expect(one.items).toHaveLength(1); expect(one.hasMore).toBe(true)
    const two = await store.listChildSessionsPage('team', 'parent', { limit: 1, cursor: one.nextCursor })
    expect(new Set([one.items[0].run.childSessionId, two.items[0].run.childSessionId])).toEqual(new Set([first.childSessionId, second.childSessionId]))
    await expect(store.listChildSessionsPage('other', 'parent', { cursor: one.nextCursor })).rejects.toThrow('scope mismatch')
    expect((await store.listChildSessionsPage('other', 'parent')).items).toHaveLength(0)
    expect(await buildSubagentTeamContext(parent)).toContain(first.childSessionId)
    expect(await buildSubagentTeamContext(parent)).toContain('无需再调用subagent_directory')
    await anchor()
    const narrower = path.join(directory, 'narrower'); fs.mkdirSync(narrower)
    manager.bind(parent, narrower)
    expect((await subagentFollowupTool.execute({ childSessionId: first.childSessionId, message: 'next' }, { ...parent, workspacePaths: [] })).success).toBe(false)
    expect((await subagentFollowupTool.execute({ childSessionId: 'not-owned', message: 'next' }, parent)).success).toBe(false)
    const publicView = await store.getRunView('team', first.runId)
    expect(publicView?.continuation).toEqual({ readOnly: false, builtinRole: 'executor', builtinRoleVersion: 1 })
  })

  it.each([undefined, []])('discovers and follows up retained children when request roots are %s', async workspacePaths => {
    const original = await seed()
    const reconnected = { ...parent, workspacePaths }
    const directoryResult = await subagentDirectoryTool.execute({}, reconnected)
    expect(directoryResult.success, directoryResult.output).toBe(true)
    expect(JSON.parse(directoryResult.output).items[0]).toMatchObject({ canResume: true })
    await anchor()
    const result = await subagentFollowupTool.execute({ childSessionId: original.childSessionId, message: 'Add keyboard navigation' }, { ...parent, workspacePaths })
    expect(result.success, result.output).toBe(true)
    expect(await runner.waitOwned(parent, JSON.parse(result.output).runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })
  })

  it('resumes a legacy default-workspace child using its persisted project root with no request paths', async () => {
    const original = await seed(true)
    const reconnected = { ...parent, workspacePaths: undefined }
    const directoryResult = await subagentDirectoryTool.execute({}, reconnected)
    expect(JSON.parse(directoryResult.output).items[0]).toMatchObject({ canResume: true })
    await anchor('subagent')
    const result = await executeSubagent({ resumeRunId: original.runId, task: 'Continue the chart work' }, { ...parent, workspacePaths: [] }, { asynchronous: true })
    expect(result.success, result.output).toBe(true)
    expect(await runner.waitOwned(parent, JSON.parse(result.output).runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })
  })

  it('rejects directory results if the binding epoch changes during database access', async () => {
    await seed()
    const original = store.listChildSessionsPage.bind(store)
    vi.spyOn(store, 'listChildSessionsPage').mockImplementation(async (...args) => {
      const page = await original(...args)
      manager.bind(parent, directory)
      return page
    })
    const result = await subagentDirectoryTool.execute({}, parent)
    expect(result.success).toBe(false)
    expect(result.output).toContain('binding changed')
  })

  it('inherits the live parent read policy for external directories without granting writes or commands', async () => {
    const project = path.join(directory, 'bound-project'), external = path.join(directory, 'external-target')
    fs.mkdirSync(project); manager.bind(parent, project)
    parent.workspacePaths = [project]; parent.projectRoot = project; parent.cwd = project
    fs.mkdirSync(external); fs.writeFileSync(path.join(external, 'evidence.txt'), 'parent-readable evidence')
    expect(manager.getWorkingDirectory(parent)).toBe(project)
    setSecurityMode('team', 'parent', 'full-access')
    for (const tool of [readFileTool, writeFileTool, listFilesTool, globTool, grepTool, cmdTool]) parent.tools.register(tool)
    model.checkChild = async child => {
      expect(child.cwd).toBe(project)
      expect(child.tools.has('write_file')).toBe(false)
      expect(child.tools.has('execute_cmd')).toBe(false)
      const read = await readFileTool.execute({ path: path.join(external, 'evidence.txt'), mode: 'exact' }, child)
      expect(read.success, read.output).toBe(true)
      expect(read.output).toContain('parent-readable evidence')
      const list = await listFilesTool.execute({ path: external }, child)
      expect(list.success, `list_files: ${list.output}`).toBe(true); expect(list.output).toContain('evidence.txt')
      const glob = await globTool.execute({ cwd: external, pattern: '*.txt' }, child)
      expect(glob.success, glob.output).toBe(true); expect(glob.output).toContain('evidence.txt')
      const grep = await grepTool.execute({ path: external, pattern: 'parent-readable' }, child)
      expect(grep.success, grep.output).toBe(true); expect(grep.output).toContain('evidence.txt')
      // Enforce the boundary even when a writable tool is supplied by a legacy context.
      const write = await writeFileTool.execute({ path: path.join(external, 'forbidden.txt'), data: 'not granted', expectedHash: 'missing' }, child)
      expect(write.success, write.output).toBe(false)
      expect(fs.existsSync(path.join(external, 'forbidden.txt'))).toBe(false)
      expect(() => manager.resolveSafePath(child, path.join(external, 'forbidden.txt'))).toThrow('outside')
      await expect(cmdTool.execute({ command: process.execPath, args: ['-e', ''], cwd: external }, child)).rejects.toThrow('outside')
      expect(glob.success, `glob: ${glob.output}`).toBe(true)
      expect((await readFileTool.execute({ path: path.join(external, 'missing.txt') }, child)).success).toBe(false)
      setSecurityMode('team', 'parent', 'safe')
      const denied = await readFileTool.execute({ path: path.join(external, 'evidence.txt') }, child)
      expect(denied.success).toBe(false); expect(denied.output).toContain('outside any bound workspace')
    }
    await anchor('subagent_start')
    const result = await executeSubagent({ builtinRole: 'research', task: 'Inspect the explicitly named external target.' }, parent)
    expect(result.success, result.output).toBe(true); expect(model.calls).toBe(1)
  })

  it('keeps the real bound relative root while sharing an absolute parent output path with an owned child', async () => {
    const project = path.join(directory, 'selected-project'), stale = path.join(directory, 'stale-request-root')
    fs.mkdirSync(project); fs.mkdirSync(stale)
    manager.bind(parent, project)
    setSecurityMode('team', 'parent', 'safe')
    // Reconnect left descriptive fields stale; the persisted selection governs
    // both actual filesystem dispatch and the child capability, not ctx.cwd.
    parent.workspacePaths = []; parent.projectRoot = stale; parent.cwd = stale
    const output = manager.getScratchDirectory(parent)
    const draftPath = path.join(output, 'deliverables', 'draft.md')
    const shared = await writeFileTool.execute({ path: draftPath, data: '共同事实：只生成分工产物。', expectedHash: 'missing' }, parent)
    expect(shared.success, shared.output).toBe(true)
    const local = await writeFileTool.execute({ path: 'deliverables/draft.md', data: '项目内同名文件，不是共享草稿。', expectedHash: 'missing' }, parent)
    expect(local.success, local.output).toBe(true)
    expect(fs.readFileSync(draftPath, 'utf8')).toBe('共同事实：只生成分工产物。')
    expect(fs.readFileSync(path.join(project, 'deliverables/draft.md'), 'utf8')).toContain('项目内同名')
    const outside = path.join(directory, 'outside.txt'); fs.writeFileSync(outside, 'not granted')
    model.checkChild = async child => {
      expect(manager.getWorkingDirectory(child)).toBe(project)
      expect(buildRuntimeCapabilities(child).environment.cwd).toBe(project)
      expect(buildRuntimeCapabilitiesPrompt(child)).toContain('"relativePathRoot":' + JSON.stringify(project))
      expect(manager.getPaths(child)).toContain(output)
      const absolute = await readFileTool.execute({ path: draftPath, mode: 'exact' }, child)
      expect(absolute.success, absolute.output).toBe(true)
      expect(absolute.output).toContain('共同事实')
      const relative = await readFileTool.execute({ path: 'deliverables/draft.md', mode: 'exact' }, child)
      expect(relative.success, relative.output).toBe(true)
      expect(relative.output).toContain('项目内同名')
      expect((await readFileTool.execute({ path: outside }, child)).success).toBe(false)
      expect(() => manager.resolveSafePath(child, path.join(stale, 'private.txt'))).toThrow('outside')
      manager.bind(parent, project) // Same root, new epoch must invalidate the live child.
      expect((await readFileTool.execute({ path: draftPath }, child)).success).toBe(false)
    }
    await anchor('subagent_start')
    const result = await executeSubagent({ builtinRole: 'research', task: `共享草稿仅只读：${draftPath}；相对路径仍使用已绑定项目。` }, parent)
    expect(result.success, result.output).toBe(true)
    expect(model.calls).toBe(1)
  })

  it('does not reinterpret an output-first legacy permission list as the resumed child working directory', async () => {
    const project = path.join(directory, 'project'), output = manager.getScratchDirectory(parent)
    fs.mkdirSync(project); fs.mkdirSync(output, { recursive: true })
    manager.bind(parent, project)
    const original = await seed(false, [output, project])
    model.checkChild = async child => {
      expect(child.projectRoot).toBe(project)
      expect(child.cwd).toBe(project)
      expect(manager.getPaths(child)).toEqual(expect.arrayContaining([project, output]))
      expect(manager.getPaths(child)[0]).toBe(project)
      expect(manager.resolveSafePath(child, 'draft.md')).toBe(path.join(project, 'draft.md'))
      expect(buildRuntimeCapabilities(child).environment.primaryWorkspace).toBe(project)
    }
    await anchor('subagent')
    const result = await executeSubagent({ resumeRunId: original.runId, task: 'Continue using the shared output by absolute path' }, { ...parent, workspacePaths: [] })
    expect(result.success, result.output).toBe(true)
    expect(model.calls).toBe(1)
  })

  it('serializes follow-up reservations and keeps a retry bound to its original target and input', async () => {
    const original = await seed()
    const value = { payloadHash: 'hash-one', childSessionId: original.childSessionId, resumeFromRunId: original.runId, parentToolCallId: 'first', parentMessageId: 'first-message', description: 'next' }
    const [a, b] = await Promise.all([store.reserveFollowup('team', 'parent', 'key', value), store.reserveFollowup('team', 'parent', 'key', { ...value, parentToolCallId: 'second' })])
    expect(a).toEqual(b)
    await expect(store.reserveFollowup('team', 'parent', 'key', { ...value, payloadHash: 'changed' })).rejects.toThrow('payload conflict')
    await store.deleteRuns('team', [original.runId])
    expect(await store.followupAdmission('team', 'parent', 'key')).toBeNull()
  })

  it('joins simultaneous identical wake requests and refuses a fabricated tool anchor', async () => {
    const original = await seed()
    const input = { childSessionId: original.childSessionId, message: 'Handle keyboard navigation', requestKey: 'concurrent-wake' }
    const invalid = await subagentFollowupTool.execute(input, { ...parent, currentMessageId: 'missing', currentToolCallId: 'missing' })
    expect(invalid.success).toBe(false); expect(invalid.output).toContain('anchor')
    await anchor(); const first = { ...parent }
    await anchor(); const second = { ...parent }
    const results = await Promise.all([subagentFollowupTool.execute(input, first), subagentFollowupTool.execute(input, second)])
    for (const result of results) expect(result.success, result.output).toBe(true)
    const runId = JSON.parse(results[0].output).runId
    expect(JSON.parse(results[1].output).runId).toBe(runId)
    expect(await runner.waitOwned(parent, runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })
    expect(model.calls).toBe(1)
  })

  it('discovers and resumes a retained child from a new parent execution after a real database reopen', async () => {
    const original = await seed(), oldOwner = parent.executionOwner
    await database.closeDb(); await db.closeWithReceipt()
    db = new LocalSqliteProcessClient({ url: 'file:' + path.join(directory, 'fixture.db').replaceAll('\\', '/') })
    vi.mocked(database.getDb).mockReturnValue(db); await database.initDb(); await initializeOwnedExecutionStartup()
    store = new SubagentStore(db); runner = new runners.SubagentRunner(store); vi.mocked(runners.getSubagentRunner).mockReturnValue(runner)
    const roots = new RootRunStore(() => db), root = await roots.create('team', 'parent', 'scripted', [directory], {})
    runtime = new CollaborationRuntime(new CollaborationStore(db), store); owners = new ExecutionOwners(db, runtime)
    const owner = await owners.admitRoot({ tenantId: 'team', rootRunId: root.runId, rootAttemptId: (await roots.get('team', root.runId))!.attemptId, controller: new AbortController() })
    parent = { ...parent, executionOwner: owner, rootRunId: root.runId, turnId: root.turnId, conversationId: root.turnId, history: createConversationHistory() }
    const page = JSON.parse((await subagentDirectoryTool.execute({}, parent)).output)
    expect(page.items[0]).toMatchObject({ childSessionId: original.childSessionId, currentTurn: false, canResume: true })
    await anchor()
    expect((await subagentFollowupTool.execute({ childSessionId: original.childSessionId, message: 'continue' }, { ...parent, executionOwner: oldOwner })).success).toBe(false)
    const result = await subagentFollowupTool.execute({ childSessionId: original.childSessionId, message: 'Continue keyboard work' }, parent)
    expect(result.success, result.output).toBe(true)
    const resumed = JSON.parse(result.output)
    const outcome = await runner.waitOwned(parent, resumed.runId, { timeoutMs: 3000 })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })
    expect(resumed.childSessionId).toBe(original.childSessionId); expect(model.histories[0]).toContain('existing canvas API')
  })

  it('supports subagent_followup by runId for completed and active children with action:started/queued and rejects ambiguous targets', async () => {
    const original = await seed()
    await anchor()
    expect((await subagentFollowupTool.execute({ message: 'missing target' }, parent)).success).toBe(false)
    expect((await subagentFollowupTool.execute({ childSessionId: original.childSessionId, runId: original.runId, message: 'both' }, parent)).success).toBe(false)
    expect((await subagentFollowupTool.execute({ runId: 'unknown-run', message: 'missing' }, parent)).success).toBe(false)

    const resumed = await subagentFollowupTool.execute({ runId: original.runId, message: 'Extend chart legend', requestKey: 'by-run-completed' }, parent)
    expect(resumed.success, resumed.output).toBe(true)
    const started = JSON.parse(resumed.output)
    expect(started).toMatchObject({ action: 'started', state: 'admitted', childSessionId: original.childSessionId })
    expect(started.runId).not.toBe(original.runId)
    expect(await runner.waitOwned(parent, started.runId, { timeoutMs: 3000 })).toMatchObject({ state: 'completed', run: { status: 'succeeded' } })

    const active = await runtime.admitChild(owners.producerForExecution(parent.executionOwner!), {
      tenantId: 'team', parentSessionId: 'parent', rootSessionId: 'parent', parentConversationId: parent.turnId!,
      parentMessageId: 'active-by-run', parentToolCallId: 'active-by-run', task: 'Active run', description: 'Active run',
      modelId: 'scripted', resumeFromRunId: started.runId,
    })
    await anchor()
    const queued = await subagentFollowupTool.execute({ runId: active.mutation.header.runId, message: 'Add tooltip', requestKey: 'by-run-active' }, parent)
    expect(queued.success, queued.output).toBe(true)
    expect(JSON.parse(queued.output)).toMatchObject({ action: 'queued', childSessionId: original.childSessionId })
  })
})

describe('child question handoff', () => {
  it('durably identifies the real child, deduplicates its question and rejects forged identities', async () => {
    const { child, producer } = await questioningChild()
    const input = { question: 'Which output format?', options: ['Word', 'PDF'] }
    const first = await subagentRequestInputTool.execute(input, child)
    expect(first.success, first.output).toBe(true)
    const detail = first.metadata?.subagentQuestion
    expect(detail).toMatchObject({ ...input, childSessionId: child.sessionId, runId: child.runId,
      receipt: { recipientParticipantId: `root:${parent.rootRunId}`, delivery: { state: 'pending' } } })
    const repeated = await subagentRequestInputTool.execute(input, child)
    expect(repeated.metadata?.subagentQuestion).toEqual(detail)
    expect((await subagentRequestInputTool.execute(input, parent)).success).toBe(false)
    expect((await subagentRequestInputTool.execute(input, { ...child, runId: 'forged' })).success).toBe(false)
    expect((await subagentRequestInputTool.execute(input, { ...child, currentMessageId: 'missing' })).success).toBe(false)
    expect((await subagentRequestInputTool.execute({ question: 'Changed question' }, child)).success).toBe(false)
    expect(runtime.executionBinding(producer).kind).toBe('child')
  })

  it('retains the question without claiming delivery when the parent has sealed its inbox', async () => {
    const { child } = await questioningChild()
    expect(await runtime.sealInputIfEmpty(owners.producerForExecution(parent.executionOwner!))).toBe(true)
    const result = await subagentRequestInputTool.execute({ question: 'Which source should be used?' }, child)
    expect(result.success, result.output).toBe(true)
    expect(result.metadata?.subagentQuestion).toMatchObject({ childSessionId: child.sessionId, runId: child.runId, deliveryUnavailable: true })
    expect(result.metadata?.subagentQuestion).not.toHaveProperty('receipt')
  })
})
