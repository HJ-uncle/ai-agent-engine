/** Real owned roots, private file snapshots and archived final answers; no model/network/UI. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pino } from 'pino'
import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../sqlite/db.js'
import { LocalSqliteProcessClient } from '../sqlite/local-process-client.js'
import { RootRunStore, type RootRun } from '../root-runs/index.js'
import { JSONLConversationHistory } from '../conversation/jsonl-history.js'
import { createAgentContext } from '../../core/agent-context/factory.js'
import type { AgentContext } from '../../core/agent-context/types.js'
import type { ChatAttachmentInput } from '../../core/attachment-input.js'
import { ToolRegistry } from '../../core/tool-registry/index.js'
import { SubagentStore } from '../../core/subagent/store.js'
import { SubagentRunner } from '../../core/subagent/runner.js'
import { CollaborationRuntime } from '../../core/collaboration/runtime.js'
import { CollaborationStore } from '../../core/collaboration/store.js'
import { ExecutionOwners, type ExecutionOwner } from '../../core/collaboration/execution-owner.js'
import { WorkspaceManager, workspaceManager } from '../../workspace/index.js'
import { ReActStrategy } from '../../core/agent-loop/react.js'
import type { LLMAdapter } from '../../core/llm-adapter/types.js'
import { CurrentTurnProjection, decodeStreamChunk } from '../../core/stream-pipeline/stream-projection.js'
import { FinalResultStore, TOOL_RESULT_IMAGE_ASSETS } from './index.js'
import { resultToolImages } from './tool-images.js'
import { ChangeStore } from '../changes/index.js'
import { publicSessionHistoryMessages } from '../../api/http/history-projection.js'
import { conversationRoutes } from '../../api/http/routes/conversation.js'
import type { FinalResult } from '../../core/final-result.js'

let dir: string, workspace: string, db: LocalSqliteProcessClient, roots: RootRunStore, root: RootRun
let service: ExecutionOwners, owner: ExecutionOwner, controller: AbortController, ctx: AgentContext, history: JSONLConversationHistory, store: FinalResultStore, manager: WorkspaceManager
const tenant = 'final-result-tenant'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9Y8AAAAASUVORK5CYII=', 'base64')
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`

async function admit(sessionId = 'result-session'): Promise<void> {
  root = await roots.create(tenant, sessionId, 'synthetic', [workspace], { memoryScope: 'off' })
  controller = new AbortController()
  owner = await service.admitRoot({ tenantId: tenant, rootRunId: root.runId, rootAttemptId: (await roots.get(tenant, root.runId))!.attemptId, controller })
  ctx = createAgentContext({ tenantId: tenant, sessionId, workspacePaths: [workspace], projectRoot: workspace,
    scratchDir: path.join(dir, 'scratch', sessionId),
    tools: new ToolRegistry(), history, logger: pino({ level: 'silent' }), executionOwner: owner, signal: controller.signal,
    rootRunId: root.runId, turnId: root.turnId, conversationId: root.turnId, assistantMessageId: root.assistantMessageId })
}
beforeEach(async () => {
  dir = path.resolve('.e2e-tmp', `final-results-${randomUUID()}`); workspace = path.join(dir, 'workspace'); fs.mkdirSync(workspace, { recursive: true })
  vi.stubEnv('DATA_DIR', path.join(dir, 'agent.db')); vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  // An operator's history override must never take precedence over the per-case fixture.
  vi.stubEnv('AETHER_HISTORY_DATA_DIR', path.join(dir, 'agent.db'))
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', workspace); vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(dir, 'bindings.json'))
  db = new LocalSqliteProcessClient({ url: 'file:' + path.join(dir, 'agent.db').replaceAll('\\', '/') })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  roots = new RootRunStore(); await roots.initialize()
  service = new ExecutionOwners(db, new CollaborationRuntime(new CollaborationStore(db), new SubagentStore(db)))
  history = new JSONLConversationHistory(); store = new FinalResultStore()
  manager = new WorkspaceManager(path.join(dir, 'scratch'))
  manager.bind({ tenantId: tenant, sessionId: 'result-session' }, workspace)
  vi.spyOn(workspaceManager, 'resolveSafePath').mockImplementation((context, name) => manager.resolveSafePath(context, name))
  vi.spyOn(workspaceManager, 'getPaths').mockImplementation(context => manager.getPaths(context))
  await admit()
})
afterEach(async () => {
  const current = await roots.get(tenant, root.runId)
  if (current?.status === 'running') await roots.finishOwned(owner, { status: 'cancelled' })
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  if (!dir.startsWith(path.resolve('.e2e-tmp') + path.sep)) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})
function write(name: string, bytes: string | Buffer = PNG): string { const file = path.join(workspace, name); fs.writeFileSync(file, bytes); return file }
async function trackedWrite(name: string, content: string, previous: string | null = null, context = ctx) {
  const file = write(name, content)
  const change = await new ChangeStore().record(tenant, { sessionId: context.rootSessionId ?? context.sessionId,
    turnId: context.turnId, runId: context.rootRunId, path: file, kind: 'write', oldContent: previous, newContent: content,
    ...(context.parentSessionId ? { producerChildSessionId: context.sessionId, producerRunId: context.runId } : {}) })
  return { file, change }
}
async function complete(text = '完成，可以使用。') {
  const result = await store.prepare(ctx, text, root.assistantMessageId)
  if (!result) throw new Error('Missing owned result')
  await history.append({ id: root.assistantMessageId, role: 'assistant', content: text, metadata: { rootRunId: root.runId, turnId: root.turnId, finalResult: result } }, ctx)
  await roots.finishOwned(owner, { status: 'succeeded', stopReason: 'completed' })
  return result
}
async function tool(id: string, output: unknown, metadata: Record<string, unknown> = {}) {
  await history.append({ id: `tool-result:${root.runId}:${id}`, role: 'tool', toolCallId: id, toolName: 'browser_screenshot', content: JSON.stringify(output),
    metadata: { rootRunId: root.runId, turnId: root.turnId, success: true, status: 'succeeded', ...metadata } }, ctx)
}

async function inChild<T>(action: (child: AgentContext) => Promise<T>, readOnly = false): Promise<T> {
  const parentToolCallId = randomUUID(), parentMessageId = randomUUID()
  await history.append({ id: parentMessageId, role: 'assistant', content: '', conversationId: root.turnId,
    toolCall: { id: parentToolCallId, name: 'subagent', args: {} } }, ctx)
  let result!: T, thrown: unknown
  const run = await new SubagentRunner(new SubagentStore(db)).run({ tenantId: tenant, rootSessionId: ctx.sessionId,
    parentSessionId: ctx.sessionId, parentConversationId: root.turnId, parentMessageId, parentToolCallId,
    task: 'Prepare an artifact', description: 'Fixture producer', modelId: 'synthetic',
    continuation: { readOnly, systemPrompt: '', toolNames: ['report_artifacts'], workspacePaths: ctx.workspacePaths ?? [], projectRoot: ctx.projectRoot },
  }, ctx, async execution => {
    const child = createAgentContext({ tenantId: tenant, sessionId: execution.snapshot.childSessionId,
      parentSessionId: ctx.sessionId, rootSessionId: ctx.sessionId, rootRunId: root.runId, turnId: root.turnId, runId: execution.snapshot.runId,
      tools: new ToolRegistry(), history, logger: pino({ level: 'silent' }), workspacePaths: ctx.workspacePaths, projectRoot: ctx.projectRoot,
      scratchDir: path.join(dir, 'scratch', execution.snapshot.childSessionId),
      executionOwner: execution.executionOwner, signal: execution.signal })
    child.currentToolCallId = 'report-call'
    manager.inheritChildWorkspace(child, ctx, [...(ctx.workspacePaths ?? []), ...(ctx.projectRoot ? [ctx.projectRoot] : [])])
    try { result = await action(child); await execution.observer.onOutcome({ status: 'succeeded', output: 'Candidate artifacts prepared' }) }
    catch (error) { thrown = error; await execution.observer.onOutcome({ status: 'failed', error: { code: 'FIXTURE_ACTION', message: String(error), retryable: false } }) }
  })
  if (thrown) throw thrown
  expect(run.status).toBe('succeeded')
  return result
}

it('withdraws successful rollback assets even when another file conflicts and the answer must remain', async () => {
  const first = await trackedWrite('reverted.txt', 'withdrawn final bytes')
  const second = await trackedWrite('conflicted.txt', 'retained final bytes')
  const [withdrawn, retained] = await store.stage(ctx, [{ path: first.file }, { path: second.file }])
  await complete()
  fs.writeFileSync(second.file, 'external user edit')
  const report = await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id, second.change.id] })
  expect(report).toMatchObject({ reverted: 1, conflicts: 1 })
  expect(fs.existsSync(first.file)).toBe(false)
  expect(fs.readFileSync(second.file, 'utf8')).toBe('external user edit')
  const original = await history.getFullHistory(ctx)
  expect(original[0].metadata?.finalResult.items).toHaveLength(2)
  const projected = await publicSessionHistoryMessages(tenant, original)
  expect(projected[0].metadata?.finalResult.items).toEqual([retained])
  expect(original[0].metadata?.finalResult.items).toHaveLength(2)
  await expect(new FinalResultStore().readAsset(tenant, ctx.sessionId, root.runId, withdrawn.assetId, history)).rejects.toThrow('withdrawn')
  expect(Buffer.from((await store.readAsset(tenant, ctx.sessionId, root.runId, retained.assetId, history)).content, 'base64').toString()).toBe('retained final bytes')
  const retry = await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id, second.change.id] })
  expect(retry.results).toContainEqual(expect.objectContaining({ id: first.change.id, status: 'already_reverted' }))
  expect((await new FinalResultStore().projectHistory(tenant, original))[0].metadata?.finalResult.items).toEqual([retained])
})

it('serves a published asset from the surviving answer after its root run row is deleted', async () => {
  const [item] = await store.stage(ctx, [{ path: write('orphaned.txt', 'orphan final bytes') }])
  await complete()
  await db.execute({ sql: 'DELETE FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenant, root.runId] })
  const value = await store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)
  expect(Buffer.from(value.content, 'base64').toString()).toBe('orphan final bytes')
})

it('keeps an orphaned asset unavailable when its answer message was deleted with the run', async () => {
  const [item] = await store.stage(ctx, [{ path: write('orphan-gone.txt', 'gone final bytes') }])
  await complete()
  await db.execute({ sql: 'DELETE FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenant, root.runId] })
  await history.deleteMessage(root.assistantMessageId, tenant)
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).rejects.toThrow('not available')
})

it('serves an orphaned image frame while its turn evidence survives root run deletion', async () => {
  await history.append({ id: root.userMessageId, role: 'user', content: 'draw a frame' }, ctx)
  const file = write('frame.png')
  const result = await store.appendGeneratedImage(ctx, { path: file }, { index: 1, prompt: 'first frame' })
  await history.append({ id: root.assistantMessageId, role: 'assistant', content: '', metadata: { rootRunId: root.runId, turnId: root.turnId } }, ctx)
  await db.execute({ sql: 'DELETE FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenant, root.runId] })
  const item = result.items[0]
  const value = await store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)
  expect(value.totalSize).toBe(item.size)
})

it('does not revoke an earlier delivered version when a later turn restores it', async () => {
  const first = await trackedWrite('versioned.txt', 'first')
  const [earlier] = await store.stage(ctx, [{ path: first.file }]); const previous = await complete()
  await admit()
  const second = await trackedWrite('versioned.txt', 'second', 'first')
  const [later] = await store.stage(ctx, [{ path: second.file }]); await complete()
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [second.change.id] })
  expect(fs.readFileSync(second.file, 'utf8')).toBe('first')
  const projected = await store.projectHistory(tenant, await history.getFullHistory(ctx))
  expect(projected.map(message => message.metadata?.finalResult.items)).toEqual([[earlier], []])
  expect(Buffer.from((await store.readAsset(tenant, ctx.sessionId, previous.runId, earlier.assetId, history)).content, 'base64').toString()).toBe('first')
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, later.assetId, history)).rejects.toThrow('withdrawn')
})

it('keeps five published rounds immutable through delete/recreate, rollback 5 then 2, and storage reopen', async () => {
  const plans = [
    { files: { 'app.html': '<h1>version 1</h1>', 'obsolete.txt': 'original', 'stable.txt': 'unchanged' }, deliver: ['app.html', 'obsolete.txt', 'stable.txt'] },
    { files: { 'app.html': '<h1>version 2</h1>', 'extra.txt': 'feature 2' }, deliver: ['app.html', 'extra.txt'] },
    { files: { 'app.html': null, 'obsolete.txt': null, 'extra.txt': 'feature 3' }, deliver: ['extra.txt'] },
    { files: { 'app.html': '<h1>version 4</h1>', 'obsolete.txt': 'recreated', 'extra.txt': 'feature 4' }, deliver: ['app.html', 'obsolete.txt', 'extra.txt'] },
    { files: { 'app.html': '<h1>version 5</h1>', 'extra.txt': null, 'final.txt': 'only round 5' }, deliver: ['app.html', 'final.txt'] },
  ] satisfies Array<{ files: Record<string, string | null>; deliver: string[] }>
  const rounds: Array<{ root: RootRun; result: FinalResult; bytes: Map<string, string>; disk: Record<string, string> }> = []
  const disk = (): Record<string, string> => Object.fromEntries(fs.readdirSync(workspace).sort().map(name => [name, fs.readFileSync(path.join(workspace, name), 'utf8')]))
  const assertAssets = async (retained: number): Promise<void> => {
    const archived = await history.getFullHistory(ctx)
    const projected = await new FinalResultStore().projectHistory(tenant, archived)
    for (const [index, round] of rounds.entries()) {
      const message = projected.find(item => item.id === round.root.assistantMessageId)
      expect(message?.metadata?.finalResult.items).toEqual(index < retained ? round.result.items : [])
      for (const item of round.result.items) {
        const read = new FinalResultStore().readAsset(tenant, ctx.sessionId, round.root.runId, item.assetId, history)
        if (index >= retained) { await expect(read).rejects.toThrow('withdrawn'); continue }
        const value = await read, expected = round.bytes.get(item.assetId)!
        expect(Buffer.from(value.content, 'base64').toString()).toBe(expected)
        expect(value.sha256).toBe(createHash('sha256').update(expected).digest('hex'))
      }
      // Public revocation must never rewrite the archived publication itself.
      expect(archived.find(item => item.id === round.root.assistantMessageId)?.metadata?.finalResult).toEqual(round.result)
    }
  }
  for (const [index, plan] of plans.entries()) {
    if (index) await admit()
    await history.append({ id: root.userMessageId, role: 'user', content: `Project modification ${index + 1}`, conversationId: root.turnId }, ctx)
    for (const [name, content] of Object.entries(plan.files)) {
      const file = path.join(workspace, name), oldContent = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
      if (content === null) fs.unlinkSync(file); else fs.writeFileSync(file, content)
      const change = await new ChangeStore().record(tenant, { sessionId: ctx.sessionId, turnId: root.turnId, runId: root.runId,
        path: file, kind: content === null ? 'delete' : 'write', oldContent, newContent: content })
      // A whole-turn rollback includes previously kept edits as well as pending ones.
      if (index === 1) await new ChangeStore().markStatus(change.id, tenant, 'kept')
    }
    const items = await store.stage(ctx, plan.deliver.map(name => ({ path: path.join(workspace, name) })))
    const bytes = new Map(items.map(item => [item.assetId, fs.readFileSync(item.path, 'utf8')]))
    rounds.push({ root, result: await complete(`Completed project modification ${index + 1}`), bytes, disk: disk() })
    await assertAssets(rounds.length)
  }
  const fifth = await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, fromTurnId: rounds[4].root.turnId, scope: 'all' })
  expect(fifth).toMatchObject({ conflicts: 0, unavailable: 0, failed: 0, reverted: 3 })
  expect(disk()).toEqual(rounds[3].disk)
  await assertAssets(4)
  const second = await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, fromTurnId: rounds[1].root.turnId, scope: 'all' })
  expect(second).toMatchObject({ conflicts: 0, unavailable: 0, failed: 0, reverted: 8 })
  expect(disk()).toEqual(rounds[0].disk)
  await assertAssets(1)
  const repeated = await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, fromTurnId: rounds[1].root.turnId, scope: 'all' })
  expect(repeated).toMatchObject({ reverted: 0, conflicts: 0, unavailable: 0, failed: 0 })
  expect(repeated.results.every(item => item.status === 'already_reverted')).toBe(true)
  expect(disk()).toEqual(rounds[0].disk)
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  db = new LocalSqliteProcessClient({ url: 'file:' + path.join(dir, 'agent.db').replaceAll('\\', '/') })
  history = new JSONLConversationHistory()
  await assertAssets(1)
})

it.each([false, true])('withdraws a later no-edit re-delivery of the same producing version (legacy=%s)', async legacy => {
  const first = await trackedWrite('redelivered.txt', 'same delivered version')
  const [original] = await store.stage(ctx, [{ path: first.file }]); const previous = await complete()
  await admit()
  const [repeated] = await store.stage(ctx, [{ path: first.file }]); await complete()
  if (legacy) await db.execute('DELETE FROM result_asset_sources')
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id] })
  const projected = await store.projectHistory(tenant, await history.getFullHistory(ctx))
  expect(projected.map(message => message.metadata?.finalResult.items)).toEqual([[], []])
  await expect(store.readAsset(tenant, ctx.sessionId, previous.runId, original.assetId, history)).rejects.toThrow('withdrawn')
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, repeated.assetId, history)).rejects.toThrow('withdrawn')
})

it('does not attach a manually recreated identical file to a previously withdrawn producing receipt', async () => {
  const first = await trackedWrite('manual-recreation.txt', 'identical bytes')
  const [original] = await store.stage(ctx, [{ path: first.file }]); const previous = await complete()
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id] })
  await admit()
  fs.writeFileSync(first.file, 'identical bytes')
  const [recreated] = await store.stage(ctx, [{ path: first.file }]); await complete()
  expect((await store.projectHistory(tenant, await history.getFullHistory(ctx))).map(message => message.metadata?.finalResult.items)).toEqual([[], [recreated]])
  await expect(store.readAsset(tenant, ctx.sessionId, previous.runId, original.assetId, history)).rejects.toThrow('withdrawn')
  expect((await store.readAsset(tenant, ctx.sessionId, root.runId, recreated.assetId, history)).sha256).toBe(recreated.sha256)
})

it('binds a re-delivered restored version to its remaining live receipt', async () => {
  write('restore-and-redeliver.txt', 'A')
  const b = await trackedWrite('restore-and-redeliver.txt', 'B', 'A')
  await store.stage(ctx, [{ path: b.file }]); await complete()
  await admit()
  const c = await trackedWrite('restore-and-redeliver.txt', 'C', 'B')
  await store.stage(ctx, [{ path: c.file }]); await complete()
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [c.change.id] })
  expect(fs.readFileSync(b.file, 'utf8')).toBe('B')
  await admit()
  const [restored] = await store.stage(ctx, [{ path: b.file }]); await complete()
  expect((await store.readAsset(tenant, ctx.sessionId, root.runId, restored.assetId, history)).sha256).toBe(restored.sha256)
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [b.change.id] })
  expect(fs.readFileSync(b.file, 'utf8')).toBe('A')
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, restored.assetId, history)).rejects.toThrow('withdrawn')
})

it.each([false, true])('does not revive an old child report when the same child recreates identical bytes (legacy=%s)', async legacy => {
  const reports = await inChild(async child => {
    const first = await trackedWrite('same-child-version.txt', 'identical child bytes', null, child)
    child.currentToolCallId = 'original-report'
    const original = await store.report(child, [{ path: first.file }])
    await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id] })
    const second = await trackedWrite('same-child-version.txt', 'identical child bytes', null, child)
    child.currentToolCallId = 'replacement-report'
    const replacement = await store.report(child, [{ path: second.file }])
    // Give the legacy manifest a deterministic report-time boundary, without
    // relying on the filesystem or millisecond timer advancing between writes.
    await db.execute({ sql: 'UPDATE file_changes SET created_at=100 WHERE id=?', args: [first.change.id] })
    await db.execute({ sql: 'UPDATE file_changes SET created_at=300 WHERE id=?', args: [second.change.id] })
    await db.execute({ sql: "UPDATE child_artifact_manifests SET created_at=CASE report_key WHEN 'original-report' THEN 200 ELSE 400 END WHERE run_id=?", args: [original.runId] })
    return { original, replacement }
  })
  if (legacy) await db.execute('DELETE FROM result_asset_sources')
  const input = (report: typeof reports.original) => ({ childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId })
  await expect(store.stage(ctx, [input(reports.original)])).rejects.toThrow('withdrawn')
  const [item] = await store.stage(ctx, [input(reports.replacement)])
  await complete()
  expect((await store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).sha256).toBe(item.sha256)
})

it('revokes only the rolled back publication when two paths share the same asset bytes', async () => {
  const first = await trackedWrite('shared-one.txt', 'same immutable bytes')
  const second = await trackedWrite('shared-two.txt', 'same immutable bytes')
  const [withdrawn, retained] = await store.stage(ctx, [{ path: first.file }, { path: second.file }]); await complete()
  expect(withdrawn.sha256).toBe(retained.sha256)
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id] })
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, withdrawn.assetId, history)).rejects.toThrow('withdrawn')
  expect((await store.readAsset(tenant, ctx.sessionId, root.runId, retained.assetId, history)).totalSize).toBe(retained.size)
  expect((await store.projectHistory('another-tenant', await history.getFullHistory(ctx)))[0].metadata?.finalResult.items).toHaveLength(2)
})

it('a new receipt for recreated identical bytes is not revoked by an earlier rollback in the same turn', async () => {
  const first = await trackedWrite('recreated.txt', 'identical')
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [first.change.id] })
  const second = await trackedWrite('recreated.txt', 'identical')
  const [item] = await store.stage(ctx, [{ path: second.file }]); await complete()
  expect((await store.projectHistory(tenant, await history.getFullHistory(ctx)))[0].metadata?.finalResult.items).toEqual([item])
  expect((await store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).sha256).toBe(item.sha256)
})

it('withdraws later adopted child receipts when their producing file version is rolled back', async () => {
  let changeId = ''
  const report = await inChild(async child => {
    const written = await trackedWrite('child-withdrawn.txt', 'child delivery', null, child)
    changeId = written.change.id
    return store.report(child, [{ path: written.file }])
  })
  await complete('Candidate saved.')
  await admit()
  const [item] = await store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId }])
  await complete()
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [changeId] })
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).rejects.toThrow('withdrawn')
  expect((await store.projectHistory(tenant, await history.getFullHistory(ctx))).at(-1)?.metadata?.finalResult.items).toEqual([])
  await admit()
  await expect(store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId }])).rejects.toThrow('withdrawn')
})

it('reloads history, display and archive without rolled back attachments and rejects the old asset URL', async () => {
  await history.append({ id: root.userMessageId, role: 'user', content: 'Create a report', conversationId: root.turnId }, ctx)
  const { file, change } = await trackedWrite('http-report.txt', 'published bytes')
  const [item] = await store.stage(ctx, [{ path: file }]); await complete()
  await new ChangeStore().revertBatch(tenant, { sessionId: ctx.sessionId, ids: [change.id] })
  const app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId: tenant } }) })
  try {
    await app.register(conversationRoutes)
    for (const route of ['history', 'display', 'archive']) {
      const response = await app.inject({ method: 'GET', url: `/conversation/${route}?sessionId=${ctx.sessionId}` })
      expect(response.statusCode).toBe(200)
      const envelope = response.json()
      expect(envelope.code).toBe(200)
      const messages = route === 'display' ? envelope.data.messages : envelope.data
      expect(messages.find((message: { id: string }) => message.id === root.assistantMessageId).metadata.finalResult.items).toEqual([])
    }
    const asset = await app.inject({ method: 'GET', url: `/conversation/result-asset?sessionId=${ctx.sessionId}&runId=${root.runId}&assetId=${item.assetId}` })
    expect(asset.json().code).toBe(40400)
  } finally { await app.close() }
})

it('adopts immutable child artifact bytes and truthful producer identity after source changes', async () => {
  const file = write('child-report.txt', 'verified child version')
  const report = await inChild(child => store.report(child, [{ path: file }]))
  const source = report.items[0]
  fs.writeFileSync(file, 'unverified newer bytes')
  const [adopted] = await store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId, artifactId: source.assetId }])
  expect(adopted).toMatchObject({ producerChildSessionId: report.childSessionId, producerRunId: report.runId,
    producerArtifactId: source.assetId, sha256: source.sha256 })
  expect(adopted.assetId).not.toBe(source.assetId)
  await complete()
  const bytes = await store.readAsset(tenant, ctx.sessionId, root.runId, adopted.assetId, history)
  expect(Buffer.from(bytes.content, 'base64').toString()).toBe('verified child version')
})

it('keeps a reported artifact across database reopen and later parent turns without its source file', async () => {
  const file = write('child-memory.txt', 'retained after restart')
  const report = await inChild(child => store.report(child, [{ path: file }]))
  await complete('The file is a candidate, not yet delivered.')
  fs.unlinkSync(file)
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  db = new LocalSqliteProcessClient({ url: 'file:' + path.join(dir, 'agent.db').replaceAll('\\', '/') })
  roots = new RootRunStore(); await roots.initialize()
  service = new ExecutionOwners(db, new CollaborationRuntime(new CollaborationStore(db), new SubagentStore(db)))
  store = new FinalResultStore(); history = new JSONLConversationHistory()
  await admit()
  const [adopted] = await store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId }])
  await complete()
  const bytes = await store.readAsset(tenant, ctx.sessionId, root.runId, adopted.assetId, history)
  expect(Buffer.from(bytes.content, 'base64').toString()).toBe('retained after restart')
})

it.each(['runs', 'parent'] as const)('cleans child report metadata on %s deletion while preserving adopted parent assets', async mode => {
  const file = write('adopted-child.txt', 'parent adopted bytes')
  const report = await inChild(child => store.report(child, [{ path: file }]))
  const [adopted] = await store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId }])
  await complete()
  const children = new SubagentStore(db)
  if (mode === 'runs') await children.deleteRuns(tenant, [report.runId])
  else await children.deleteRunsForParent(tenant, ctx.sessionId)
  expect((await db.execute({ sql: 'SELECT 1 FROM child_artifact_manifests WHERE tenant_id=? AND run_id=?', args: [tenant, report.runId] })).rows).toEqual([])
  expect(await children.getRunHeader(tenant, report.runId)).toBeNull()
  fs.unlinkSync(file)
  const retained = await store.readAsset(tenant, ctx.sessionId, root.runId, adopted.assetId, history)
  expect(Buffer.from(retained.content, 'base64').toString()).toBe('parent adopted bytes')
})

it('deduplicates the exact child report invocation and rejects conflicting retry contents', async () => {
  const file = write('child-report.txt', 'one version')
  await inChild(async child => {
    const first = await store.report(child, [{ path: file }])
    fs.writeFileSync(file, 'a newer version')
    expect(await store.report(child, [{ path: file }])).toEqual(first)
    await expect(store.report(child, [{ path: file, name: 'changed.txt' }])).rejects.toThrow('different input')
  })
})

it('rejects stale versions, root reporting, research reporting and forged child scope', async () => {
  const file = write('child-report.txt', 'one version')
  await expect(store.report(ctx, [{ path: file }])).rejects.toThrow('owner mismatch')
  await inChild(async child => {
    await expect(store.report(child, [{ path: file, expectedHash: 'sha256:' + '0'.repeat(64) }])).rejects.toThrow('version changed')
    await expect(store.report({ ...child, sessionId: 'forged' }, [{ path: file }])).rejects.toThrow('owner mismatch')
    await expect(store.stage(child, [{ path: file }])).rejects.toThrow()
    const outside = path.join(dir, 'outside-child.txt'); fs.writeFileSync(outside, 'outside')
    await expect(store.report(child, [{ path: outside }])).rejects.toThrow()
  })
  await inChild(async child => {
    await expect(store.report(child, [{ path: file }])).rejects.toThrow('not allowed')
  }, true)
})

it('rejects adopting another child, run, tenant or parent session as artifact provenance', async () => {
  const report = await inChild(child => store.report(child, [{ path: write('owned-child.txt', 'owned') }]))
  const input = { childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId }
  for (const patch of [{ childSessionId: 'foreign' }, { runId: 'foreign' }, { artifactId: 'foreign' }]) {
    await expect(store.stage(ctx, [{ ...input, ...patch }])).rejects.toThrow()
  }
  await expect(store.stage({ ...ctx, tenantId: 'foreign' }, [input])).rejects.toThrow()
  await complete()
  await admit('another-parent')
  await expect(store.stage(ctx, [input])).rejects.toThrow('does not belong')
})

it('does not adopt old child files outside the current parent binding even in full access mode', async () => {
  vi.stubEnv('AUTH_ENABLED', 'true')
  vi.stubEnv('DEFAULT_SECURITY_MODE', 'full-access')
  const file = write('previous-project.txt', 'reported version')
  const report = await inChild(child => store.report(child, [{ path: file }]))
  const replacement = path.join(workspace, 'new-project'); fs.mkdirSync(replacement)
  manager.bind(ctx, replacement)
  await expect(store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId,
    artifactId: report.items[0].assetId }])).rejects.toThrow('outside the current parent workspace')
})

it('pre-generates independent result image thumbnails, backfills legacy images, preserves original bytes, and enforces authorization and revocation', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const canvas = createCanvas(960, 540)
  const ctx2d = canvas.getContext('2d')
  ctx2d.fillStyle = '#3366cc'
  ctx2d.fillRect(0, 0, 960, 540)
  const largePng = await canvas.encode('png')
  canvas.width = canvas.height = 1

  const file = write('hero-render.png', largePng)
  const [item] = await store.stage(ctx, [{ path: file }])
  expect(item.sha256).toBe(createHash('sha256').update(largePng).digest('hex'))
  expect(item.size).toBe(largePng.length)
  await complete()

  // Pre-generated thumbnail sits in sibling private directory without altering original asset
  const thumbFile = path.join(dir, 'result-thumbnails', createHash('sha256').update(tenant).digest('hex'), item.sha256.slice(0, 2), `${item.sha256}.v1.thumb`)
  expect(fs.existsSync(thumbFile)).toBe(true)

  const app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId: tenant } }) })
  try {
    await app.register(conversationRoutes)

    const pregenRes = await app.inject({ method: 'GET', url: `/conversation/result-asset/thumbnail?sessionId=${ctx.sessionId}&runId=${root.runId}&assetId=${item.assetId}` })
    expect(pregenRes.statusCode).toBe(200)
    expect(pregenRes.headers['content-type']).toBe('image/webp')
    expect(pregenRes.headers['cache-control']).toBe('private, no-store')
    expect(pregenRes.headers['x-image-width']).toBe('960')
    expect(pregenRes.headers['x-image-height']).toBe('540')
    expect(pregenRes.headers['x-thumb-width']).toBe('512')
    expect(pregenRes.headers['x-thumb-height']).toBe('288')
    expect(pregenRes.rawPayload.length).toBeGreaterThan(0)
    expect(pregenRes.rawPayload.length).toBeLessThan(largePng.length)

    // Backfill path: remove cached thumbnail to simulate legacy image published before thumbnail support
    fs.unlinkSync(thumbFile)
    expect(fs.existsSync(thumbFile)).toBe(false)
    const backfilledRes = await app.inject({ method: 'GET', url: `/conversation/result-asset/thumbnail?sessionId=${ctx.sessionId}&runId=${root.runId}&assetId=${item.assetId}` })
    expect(backfilledRes.statusCode).toBe(200)
    expect(backfilledRes.headers['x-image-width']).toBe('960')
    expect(backfilledRes.headers['x-image-height']).toBe('540')
    expect(fs.existsSync(thumbFile)).toBe(true)

    // Original asset bytes stay untouched
    const originalRes = await app.inject({ method: 'GET', url: `/conversation/result-asset?sessionId=${ctx.sessionId}&runId=${root.runId}&assetId=${item.assetId}` })
    expect(originalRes.statusCode).toBe(200)
    const decodedOriginal = Buffer.from(originalRes.json().data.content, 'base64')
    expect(decodedOriginal.equals(largePng)).toBe(true)

    // Cross-tenant access must be rejected even though thumbnail exists on disk
    await expect(store.readAssetThumbnail('other-tenant', ctx.sessionId, root.runId, item.assetId, history)).rejects.toThrow()

    // Deleting the archived final assistant message revokes both original and thumbnail
    await history.clear(ctx)
    const revokedRes = await app.inject({ method: 'GET', url: `/conversation/result-asset/thumbnail?sessionId=${ctx.sessionId}&runId=${root.runId}&assetId=${item.assetId}` })
    expect(revokedRes.statusCode).toBe(404)
  } finally { await app.close() }
})


it('inherits authenticated parent files only through a live child owner and revokes stale workspace access', async () => {
  vi.stubEnv('AUTH_ENABLED', 'true')
  write('shared-source.txt', 'parent project')
  let oldChild: AgentContext | undefined
  await inChild(async child => {
    oldChild = child
    expect(manager.getWorkingDirectory(child)).toBe(fs.realpathSync(workspace))
    expect(fs.readFileSync(manager.resolveSafePath(child, 'shared-source.txt'), 'utf8')).toBe('parent project')
    expect(manager.getPaths(child)).toContain(fs.realpathSync(workspace))
    expect(() => manager.resolveSafePath(child, path.join(dir, 'foreign.txt'))).toThrow('outside')
    expect(() => manager.getWorkingDirectory({ ...child, parentSessionId: 'forged-parent' })).toThrow('owner mismatch')
    const unowned = { ...child, executionOwner: undefined }
    expect(manager.getWorkingDirectory(unowned)).not.toBe(fs.realpathSync(workspace))
    const replacement = path.join(workspace, 'replacement'); fs.mkdirSync(replacement)
    manager.bind(ctx, replacement)
    expect(() => manager.resolveSafePath(child, 'shared-source.txt')).toThrow('binding changed')
    manager.bind(ctx, workspace)
  })
  expect(oldChild).toBeDefined()
  expect(() => manager.getWorkingDirectory(oldChild!)).toThrow()
  await expect(store.report(oldChild!, [{ path: path.join(workspace, 'shared-source.txt') }])).rejects.toThrow()
})

it.each(['true', 'false'])('shares the parent default scratch workspace when auth is %s without making another workspace binding', async auth => {
  vi.stubEnv('AUTH_ENABLED', auth)
  await complete()
  await admit('default-workspace')
  ctx = createAgentContext({ tenantId: tenant, sessionId: ctx.sessionId,
    scratchDir: path.join(dir, 'scratch', ctx.sessionId), tools: new ToolRegistry(), history, logger: pino({ level: 'silent' }),
    executionOwner: owner, signal: controller.signal, rootRunId: root.runId, turnId: root.turnId,
    conversationId: root.turnId, assistantMessageId: root.assistantMessageId })
  const parentScratch = manager.getWorkingDirectory(ctx)
  const bindingsBefore = fs.readFileSync(path.join(dir, 'bindings.json'), 'utf8')
  fs.writeFileSync(path.join(parentScratch, 'default-output.txt'), 'default workspace output')
  const report = await inChild(async child => {
    expect(manager.getWorkingDirectory(child)).toBe(parentScratch)
    expect(manager.getScratchDirectory(child)).not.toBe(parentScratch)
    expect(fs.readFileSync(manager.resolveSafePath(child, 'default-output.txt'), 'utf8')).toBe('default workspace output')
    return store.report(child, [{ path: 'default-output.txt' }])
  })
  expect(fs.readFileSync(path.join(dir, 'bindings.json'), 'utf8')).toBe(bindingsBefore)
  expect(await store.stage(ctx, [{ childSessionId: report.childSessionId, runId: report.runId, artifactId: report.items[0].assetId }]))
    .toMatchObject([{ name: 'default-output.txt', producerChildSessionId: report.childSessionId }])
})

it('preserves operator supplied local workspace roots without requiring persistent bindings', async () => {
  vi.stubEnv('AUTH_ENABLED', 'false')
  await complete()
  await admit('local-unbound')
  const second = path.join(dir, 'second-project'); fs.mkdirSync(second)
  ctx.workspacePaths = [workspace, second]
  await inChild(async child => {
    expect(manager.getWorkingDirectory(child)).toBe(workspace)
    expect(manager.getPaths(child)).toContain(second)
    expect(manager.resolveSafePath(child, path.join(second, 'component.ts'))).toBe(path.join(second, 'component.ts'))
    expect(() => manager.resolveSafePath(child, path.join(dir, 'outside.txt'))).toThrow('outside')
  })
})

it('preserves exact image bytes after source deletion and store recreation, but not before final success', async () => {
  const file = write('成品.png'), [item] = await store.stage(ctx, [{ path: file }])
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).rejects.toThrow('not available')
  const result = await complete()
  fs.unlinkSync(file)
  const restored = new FinalResultStore()
  const read = await restored.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, new JSONLConversationHistory())
  expect(result.items).toEqual([item]); expect(item.sha256).toMatch(/^[a-f0-9]{64}$/)
  expect(read).toMatchObject({ path: file, encoding: 'base64', mimeType: 'image/png', totalSize: PNG.length, isBinary: true, sha256: item.sha256 })
  expect(Buffer.from(read.content, 'base64')).toEqual(PNG)
})

it('replaces the entire selection and explicitly clears it instead of accumulating file writes', async () => {
  await store.stage(ctx, [{ path: write('first.png') }, { path: write('second.txt', 'second') }])
  const replacement = await store.stage(ctx, [{ path: path.join(workspace, 'second.txt'), name: '交付.txt' }])
  expect(replacement.map(item => item.name)).toEqual(['交付.txt'])
  await store.stage(ctx, [])
  expect((await complete()).items).toEqual([])
})

it('rejects changed direct sources before final publication until the complete list is registered again', async () => {
  const file = write('accepted-report.txt', 'accepted version')
  const [first] = await store.stage(ctx, [{ path: file }])
  fs.writeFileSync(file, 'repaired and revalidated version')
  expect(await store.stalePaths(ctx)).toEqual([file])
  await expect(store.prepare(ctx, 'Ready', root.assistantMessageId)).rejects.toMatchObject({ code: 'FINAL_DELIVERY_STALE', paths: [file] })
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, first.assetId, history)).rejects.toThrow('not available')
  const [updated] = await store.stage(ctx, [{ path: file }])
  expect(updated.sha256).not.toBe(first.sha256)
  expect(await store.stalePaths(ctx)).toEqual([])
  expect((await complete()).items).toEqual([updated])
})

it('a missing draft source requires explicit withdrawal instead of publishing a stale direct-path selection', async () => {
  const file = write('withdrawn.txt', 'draft')
  await store.stage(ctx, [{ path: file }])
  fs.unlinkSync(file)
  await expect(store.prepare(ctx, 'Ready', root.assistantMessageId)).rejects.toMatchObject({ code: 'FINAL_DELIVERY_STALE' })
  await store.stage(ctx, [])
  expect((await complete('No files delivered.')).items).toEqual([])
})

it('keeps two versions of the same source path in different turns and does not carry files into plain text', async () => {
  const file = write('report.txt', 'version one'); await store.stage(ctx, [{ path: file }]); const first = await complete()
  await admit(); fs.writeFileSync(file, 'version two'); await store.stage(ctx, [{ path: file }]); const second = await complete()
  expect(first.items[0].sha256).not.toBe(second.items[0].sha256)
  expect(Buffer.from((await store.readAsset(tenant, ctx.sessionId, first.runId, first.items[0].assetId, history)).content, 'base64').toString()).toBe('version one')
  await admit(); const third = await complete('这是纯文字说明。')
  expect(third.items).toEqual([]); expect(third.text).toBe('这是纯文字说明。')
})

it('rejects cross tenant, session, run and unknown asset references', async () => {
  await store.stage(ctx, [{ path: write('result.png') }]); const result = await complete(), item = result.items[0]
  for (const [who, session, run, asset] of [[tenant + '-other', ctx.sessionId, root.runId, item.assetId], [tenant, 'another-session', root.runId, item.assetId],
    [tenant, ctx.sessionId, 'another-run', item.assetId], [tenant, ctx.sessionId, root.runId, 'another-asset']]) {
    await expect(store.readAsset(who, session, run, asset, history)).rejects.toThrow()
  }
})

it('revokes reads after the final assistant is deleted even if a successful root row remains', async () => {
  await store.stage(ctx, [{ path: write('result.png') }]); const result = await complete()
  await history.clear(ctx)
  expect((await roots.get(tenant, root.runId))?.status).toBe('succeeded')
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, result.items[0].assetId, history)).rejects.toThrow('no longer')
})

it('never publishes a staged or prepared manifest after cancellation and rejects late registration', async () => {
  const file = write('result.png'); const [item] = await store.stage(ctx, [{ path: file }])
  await store.prepare(ctx, '准备完成', root.assistantMessageId)
  controller.abort(new Error('User stop'))
  await roots.finishOwned(owner, { status: 'cancelled' })
  await expect(store.stage(ctx, [{ path: file }])).rejects.toThrow()
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).rejects.toThrow('not available')
})

it('rejects forged scope, outside files, duplicate paths and over-limit files', async () => {
  const file = write('result.png')
  await expect(store.stage({ ...ctx, sessionId: 'foreign' }, [{ path: file }])).rejects.toThrow('mismatch')
  await expect(store.stage({ ...ctx, executionOwner: undefined }, [{ path: file }])).rejects.toThrow('active root')
  const outside = path.join(dir, 'outside.png'); fs.writeFileSync(outside, PNG)
  await expect(store.stage(ctx, [{ path: outside }])).rejects.toThrow()
  await expect(store.stage(ctx, [{ path: file }, { path: file }])).rejects.toThrow('once')
  const huge = write('huge.bin', ''); fs.truncateSync(huge, 32 * 1024 * 1024 + 1)
  await expect(store.stage(ctx, [{ path: huge }])).rejects.toThrow('32 MiB')
})

it('only an explicitly named successful same-turn tool image becomes a deliverable', async () => {
  await tool('process-shot', { dataUrl: PNG_URL })
  const empty = await store.prepare(ctx, '尚未选择图片', root.assistantMessageId)
  expect(empty?.items).toEqual([])
  await tool('chosen-shot', { content: [{ type: 'text', text: '生成成功' }, { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] })
  const [item] = await store.stage(ctx, [{ toolCallId: 'chosen-shot', imageIndex: 0, name: '最终页面.png' }])
  const result = await complete()
  expect(result.items).toEqual([item]); expect(item.path).toBe('tool-result/chosen-shot/0/最终页面.png')
  expect(Buffer.from((await store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).content, 'base64')).toEqual(PNG)
})

it('rejects failed, foreign-turn and absent tool image receipts', async () => {
  await tool('failed', { dataUrl: PNG_URL }, { success: false })
  await tool('foreign', { dataUrl: PNG_URL }, { turnId: 'other-turn' })
  await tool('empty', { dataUrlStripped: true })
  for (const toolCallId of ['failed', 'foreign', 'empty', 'missing']) await expect(store.stage(ctx, [{ toolCallId }])).rejects.toThrow()
  expect(resultToolImages({ dataUrl: 'https://example.com/image.png' })).toEqual([])
  expect(resultToolImages({ dataUrl: 'data:image/png;base64,aGVsbG8=' })).toEqual([])
})

it('retains an explicitly selected tool image after its large text envelope is truncated', async () => {
  const retained = await store.retainToolImages(ctx, 'large-image', JSON.stringify({ content: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] }))
  await tool('large-image', '[large tool output truncated]', { [TOOL_RESULT_IMAGE_ASSETS]: retained })
  const [item] = await store.stage(ctx, [{ toolCallId: 'large-image' }]); await complete()
  expect(Buffer.from((await store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).content, 'base64')).toEqual(PNG)
})

it('retains the accepted selection across a permission park while rejecting the revoked attempt', async () => {
  const file = write('result.png'), [item] = await store.stage(ctx, [{ path: file }]), old = ctx
  const pending = { kind: 'ask' as const, requestId: 'answer', toolCallId: 'answer', toolName: 'ask_user', args: {}, question: 'Confirm' }
  await roots.finishOwned(owner, { status: 'waiting' }, pending)
  await roots.answer(tenant, root.sessionId, root.runId, pending.requestId, pending.toolCallId, pending.toolName, 'yes')
  controller = new AbortController()
  owner = await service.admitRoot({ tenantId: tenant, rootRunId: root.runId, rootAttemptId: (await roots.get(tenant, root.runId))!.attemptId, controller })
  ctx = { ...ctx, executionOwner: owner, signal: controller.signal }
  await expect(store.stage(old, [])).rejects.toThrow()
  expect((await complete()).items).toEqual([item])
})

it('emits an explicit pure-text final result only after the archived answer and successful root settlement', async () => {
  const llm = { model: 'synthetic', provider: 'mock', complete: vi.fn(), stream: async function* () {
    yield { content: '可以直接使用。', done: true, finishReason: 'stop' as const, promptTokens: 10, completionTokens: 5 }
  } } as unknown as LLMAdapter
  ctx.runObserver = { onOutcome: async outcome => {
    const archived = await history.getMessageById(root.assistantMessageId, tenant, ctx.sessionId)
    expect(archived?.metadata?.finalResult.text).toBe('可以直接使用。')
    expect(archived?.metadata?.finalResult.items).toEqual([])
    await roots.finishOwned(owner, { status: outcome.status === 'succeeded' ? 'succeeded' : 'failed' })
  } }
  const frames: string[] = []
  for await (const frame of new ReActStrategy(llm).run('给一个简短说明', ctx)) {
    if (frame.startsWith('\x00__final_result__')) expect((await roots.get(tenant, root.runId))?.status).toBe('succeeded')
    frames.push(frame)
  }
  const resultFrames = frames.filter(frame => frame.startsWith('\x00__final_result__'))
  expect(resultFrames).toHaveLength(1)
  const projection = new CurrentTurnProjection()
  projection.apply(decodeStreamChunk(resultFrames[0])!)
  expect(JSON.stringify(projection.snapshot())).toContain('可以直接使用。')
})

it('withholds the final frame and asset when cancellation wins the final assistant persistence race', async () => {
  const [item] = await store.stage(ctx, [{ path: write('result.png') }])
  const llm = { model: 'synthetic', provider: 'mock', complete: vi.fn(), stream: async function* () {
    yield { content: '候选最终回复', done: true, finishReason: 'stop' as const, promptTokens: 10, completionTokens: 5 }
  } } as unknown as LLMAdapter
  ctx.runObserver = { onOutcome: async () => {
    controller.abort(new Error('User stopped at settlement'))
    await roots.finishOwned(owner, { status: 'succeeded' })
  } }
  const frames: string[] = []
  for await (const frame of new ReActStrategy(llm).run('生成成品', ctx)) frames.push(frame)
  expect((await roots.get(tenant, root.runId))?.status).toBe('cancelled')
  expect(frames.filter(frame => frame.startsWith('\x00__final_result__'))).toEqual([])
  await expect(store.readAsset(tenant, ctx.sessionId, root.runId, item.assetId, history)).rejects.toThrow('not available')
})

/** A generation that has already returned bytes is still a draft until its owner publishes the result. */
async function startImageCase(attachments?: readonly ChatAttachmentInput[]) {
  const image = await import('../../core/image-generation/client.js')
  const { runImageTurn } = await import('../../core/image-generation/turn.js')
  ctx.userMessageId = root.userMessageId
  ctx.executionAttemptId = (await roots.get(tenant, root.runId))!.attemptId
  const provider = vi.spyOn(image, 'generateImage').mockResolvedValue({ bytes: PNG, extension: 'png' })
  // Use the per-case workspace manager: the production singleton captured its allowed roots before this fixture existed.
  vi.spyOn(workspaceManager, 'getBindingSnapshot').mockImplementation(context => manager.getBindingSnapshot(context))
  vi.spyOn(workspaceManager, 'withBindingLease').mockImplementation(manager.withBindingLease.bind(manager))
  vi.spyOn(workspaceManager, 'resolveSafePathForSnapshot').mockImplementation(manager.resolveSafePathForSnapshot.bind(manager))
  const guard = manager.getBindingSnapshot(ctx)
  const stream = runImageTurn(ctx, '画一朵黄花', { model: 'local-image', baseUrl: 'http://127.0.0.1/unused' }, '画一朵黄花', undefined, guard, attachments)
  return { stream, provider }
}

it('独立出图：收到了原图但结果归档失败，撤回这次文件及其清单，保留其他成果', async () => {
  const { stream, provider } = await startImageCase()
  expect((await stream.next()).value).toContain('__user_msg_id__')
  expect((await stream.next()).value).toContain('__file_change__')
  const directory = path.join(workspace, '生成图片'), [name] = fs.readdirSync(directory)
  expect(fs.readFileSync(path.join(directory, name))).toEqual(PNG)
  const previous = write('已有成果.txt', 'keep original')
  vi.spyOn(FinalResultStore.prototype, 'prepare').mockRejectedValueOnce(new Error('injected manifest failure'))
  await expect(stream.next()).rejects.toThrow('injected manifest failure')
  expect(fs.existsSync(path.join(directory, name))).toBe(false)
  expect(fs.readFileSync(previous, 'utf8')).toBe('keep original')
  expect((await db.execute({ sql: 'SELECT 1 FROM final_result_manifests WHERE run_id=?', args: [root.runId] })).rows).toHaveLength(0)
  expect((await new ChangeStore().list(tenant, ctx.sessionId)).map(change => change.status)).toEqual(['reverted'])
  expect(provider).toHaveBeenCalledTimes(1)
})

it('独立出图：交付前文件被用户修改，仅作失败处理且不覆盖新内容', async () => {
  const { stream } = await startImageCase()
  await stream.next(); await stream.next()
  const directory = path.join(workspace, '生成图片'), [name] = fs.readdirSync(directory)
  const file = path.join(directory, name); fs.writeFileSync(file, '用户保存的另一个版本')
  await expect(stream.next()).rejects.toThrow('changed')
  expect(fs.readFileSync(file, 'utf8')).toBe('用户保存的另一个版本')
  expect((await history.getFullHistory(ctx)).filter(m => m.metadata?.finalResult)).toHaveLength(0)
})

it('独立出图：等待时工作区绑定变化，原目录和新目录都不写入', async () => {
  const { stream, provider } = await startImageCase()
  const other = path.join(workspace, '另一项目'); fs.mkdirSync(other)
  provider.mockImplementationOnce(async () => { manager.bind(ctx, other); return { bytes: PNG, extension: 'png' } })
  await stream.next()
  await expect(stream.next()).rejects.toThrow(/binding changed/i)
  expect(fs.readdirSync(other)).toEqual([])
  expect(fs.existsSync(path.join(workspace, '生成图片'))).toBe(false)
})

it('独立出图：无项目时把原图交付到会话自己的工作区，历史可按原字节重开', async () => {
  manager.clearBinding(ctx)
  ctx.workspacePaths = []; ctx.cwd = ctx.projectRoot = ctx.scratchDir
  const { stream, provider } = await startImageCase()
  ctx.runObserver = { onOutcome: async outcome => { expect(outcome.status).toBe('succeeded'); await roots.finishOwned(owner, { status: 'succeeded' }) } }
  const frames: string[] = []
  for await (const frame of stream) frames.push(frame)
  const result = (await history.getFullHistory(ctx)).find(message => message.role === 'assistant')?.metadata?.finalResult as FinalResult
  expect(result.presentation).toBe('generated-image')
  expect(result.items).toHaveLength(1)
  const [item] = result.items
  expect(path.dirname(item.path)).toBe(path.join(ctx.scratchDir!, '生成图片'))
  expect(fs.readFileSync(item.path)).toEqual(PNG)
  expect((await store.readAsset(tenant, ctx.sessionId, result.runId, item.assetId, history)).content).toBe(PNG.toString('base64'))
  expect(frames.some(frame => frame.startsWith('\x00__final_result__'))).toBe(true)
  expect(provider).toHaveBeenCalledTimes(1)
})

it('独立出图：工作区文件写入后用户停止，回收本轮文件且不发布成功', async () => {
  const { stream, provider } = await startImageCase()
  await stream.next(); await stream.next()
  controller.abort(new Error('User stopped'))
  await expect(stream.next()).rejects.toThrow('User stopped')
  expect(fs.existsSync(path.join(workspace, '生成图片'))).toBe(false)
  expect((await history.getFullHistory(ctx)).filter(m => m.metadata?.finalResult)).toHaveLength(0)
  expect(provider).toHaveBeenCalledTimes(1)
})

/** Reuse real archived answers and workspace bytes so the public edit path must establish, not guess, its sources. */
async function publishCanvasOriginal(name: string, bytes: Buffer) {
  const [item] = await store.stage(ctx, [{ path: write(name, bytes) }])
  const result = await complete()
  return { runId: result.runId, assetId: item.assetId }
}

it('画布来源：原图附件被替换后提示重新加入，不请求出图，也不覆盖原件', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const original = createCanvas(13, 7).toBuffer('image/png')
  const sourceImage = await publishCanvasOriginal('猫.png', original)
  await admit()
  const draft = write('当前附件.png', original)
  fs.writeFileSync(draft, createCanvas(7, 13).toBuffer('image/png'))
  const { stream, provider } = await startImageCase([{ name: '当前附件.png', type: 'image/png', sourceImage }])
  expect((await stream.next()).value).toContain('__user_msg_id__')
  await expect(stream.next()).rejects.toThrow(/从画布重新加入原图/)
  expect(provider).not.toHaveBeenCalled()
  expect(fs.existsSync(path.join(workspace, '生成图片'))).toBe(false)
  const saved = await store.readAsset(tenant, ctx.sessionId, sourceImage.runId, sourceImage.assetId, history)
  expect(Buffer.from(saved.content, 'base64')).toEqual(original)
})

it('画布来源：相同像素的不同历史原图和独立上传都参与编辑，重复选择同一原件只算一次', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const bytes = createCanvas(13, 7).toBuffer('image/png')
  const first = await publishCanvasOriginal('第一次生成.png', bytes)
  await admit()
  const second = await publishCanvasOriginal('第二次生成.png', bytes)
  await admit()
  ctx.runObserver = { onOutcome: async () => { await roots.finishOwned(owner, { status: 'succeeded', stopReason: 'completed' }) } }
  const selected = [first, second, undefined, first].map((sourceImage, i) => {
    const name = `选择-${i}.png`
    write(name, bytes)
    return { name, type: 'image/png', ...(sourceImage ? { sourceImage } : {}) }
  })
  const { stream, provider } = await startImageCase(selected)
  let delivered: FinalResult | undefined
  for await (const frame of stream) {
    const prefix = '\x00__final_result__'
    if (frame.startsWith(prefix)) delivered = JSON.parse(frame.slice(prefix.length))
  }
  expect(provider).toHaveBeenCalledTimes(1)
  expect(delivered?.imageInputs?.map(item => item.sourceImage)).toEqual([first, second, undefined])
  expect(delivered?.imageInputs?.map(item => item.name)).toEqual(['选择-0.png', '选择-1.png', '选择-2.png'])
  expect(new Set(delivered?.imageInputs?.map(item => item.assetId)).size).toBe(3)
})
