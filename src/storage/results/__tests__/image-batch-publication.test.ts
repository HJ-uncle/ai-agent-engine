/** A checkpoint is a delivered frame: a later failure, repeated checkpoint or restart cannot replace it. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pino } from 'pino'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../../sqlite/db.js'
import { LocalSqliteProcessClient } from '../../sqlite/local-process-client.js'
import { RootRunStore, type RootRun } from '../../root-runs/index.js'
import { JSONLConversationHistory } from '../../conversation/jsonl-history.js'
import { createAgentContext } from '../../../core/agent-context/factory.js'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { ToolRegistry } from '../../../core/tool-registry/index.js'
import { SubagentStore } from '../../../core/subagent/store.js'
import { CollaborationRuntime } from '../../../core/collaboration/runtime.js'
import { CollaborationStore } from '../../../core/collaboration/store.js'
import { ExecutionOwners } from '../../../core/collaboration/execution-owner.js'
import { WorkspaceManager, workspaceManager } from '../../../workspace/index.js'
import { FinalResultStore } from '../index.js'
import { ChangeStore } from '../../changes/index.js'
import { readOldSnapshot, commitWriteChangeWithReceipt } from '../../../tools/file/change-recorder.js'
import type { FinalResult } from '../../../core/final-result.js'
import type { ImageReference } from '../../../core/image-generation/client.js'
const testRoot = path.resolve('.e2e-tmp', 'image-batch', 'storage'),
  tenant = 'image-batch-fixture',
  session = 'artist'
let db: LocalSqliteProcessClient,
  dir: string,
  workspace: string,
  roots: RootRunStore,
  owners: ExecutionOwners,
  history: JSONLConversationHistory,
  run: RootRun,
  ctx: AgentContext,
  store: FinalResultStore
async function admit() {
  run = await roots.create(tenant, session, 'local-test', [workspace], { memoryScope: 'off' })
  const controller = new AbortController()
  const owner = await owners.admitRoot({
    tenantId: tenant,
    rootRunId: run.runId,
    rootAttemptId: (await roots.get(tenant, run.runId))!.attemptId,
    controller,
  })
  ctx = createAgentContext({
    tenantId: tenant,
    sessionId: session,
    workspacePaths: [workspace],
    projectRoot: workspace,
    scratchDir: path.join(dir, 'scratch'),
    tools: new ToolRegistry(),
    history,
    logger: pino({ level: 'silent' }),
    executionOwner: owner,
    signal: controller.signal,
    rootRunId: run.runId,
    turnId: run.turnId,
    conversationId: run.turnId,
    assistantMessageId: run.assistantMessageId,
  })
  await history.append(
    {
      id: run.userMessageId,
      role: 'user',
      content: '老人放下可乐，走过来，请画成连续的图',
      metadata: { rootRunId: run.runId, turnId: run.turnId },
    },
    ctx,
  )
}
beforeEach(async () => {
  await fs.mkdir(testRoot, { recursive: true })
  dir = await fs.mkdtemp(path.join(testRoot, 'run-'))
  workspace = path.join(dir, 'workspace')
  await fs.mkdir(workspace)
  const dbFile = path.join(dir, 'agent.db')
  vi.stubEnv('DATA_DIR', dbFile)
  vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  vi.stubEnv('AETHER_HISTORY_DATA_DIR', dbFile)
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', workspace)
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(dir, 'bindings.json'))
  db = new LocalSqliteProcessClient({ url: 'file:' + dbFile.replaceAll('\\', '/') })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  roots = new RootRunStore()
  await roots.initialize()
  owners = new ExecutionOwners(
    db,
    new CollaborationRuntime(new CollaborationStore(db), new SubagentStore(db)),
  )
  history = new JSONLConversationHistory()
  store = new FinalResultStore()
  const manager = new WorkspaceManager(path.join(dir, 'scratch'))
  manager.bind({ tenantId: tenant, sessionId: session }, workspace)
  vi.spyOn(workspaceManager, 'getPaths').mockImplementation((c) => manager.getPaths(c))
  vi.spyOn(workspaceManager, 'resolveSafePath').mockImplementation((c, n) => manager.resolveSafePath(c, n))
  await admit()
})
afterEach(async () => {
  if (ctx && (await roots.get(tenant, run.runId))?.status === 'running')
    await roots.finishOwned(ctx.executionOwner!, { status: 'cancelled' })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  const target = await fs.realpath(dir)
  if (path.dirname(target) !== (await fs.realpath(testRoot)) || !(await fs.lstat(target)).isDirectory())
    throw Error('Unowned fixture')
  await fs.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
})
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9Y8AAAAASUVORK5CYII=',
  'base64',
)
async function append(
  i: number,
  prompt: string,
  refs: ImageReference[] = [],
  name = 'frame-' + i + '.png',
  imageModel?: { modelId: string; displayName?: string; imageHostModel?: string }
) {
  const file = path.join(workspace, name)
  await fs.writeFile(file, png)
  return store.appendGeneratedImage(
    ctx,
    { path: file, expectedHash: 'sha256:' + createHash('sha256').update(png).digest('hex') },
    { index: i, prompt },
    refs,
    imageModel,
  )
}
async function finish() {
  const result = (await store.prepare(ctx, '成品', run.assistantMessageId))!
  await history.append(
    {
      id: run.assistantMessageId,
      role: 'assistant',
      content: '成品',
      metadata: { rootRunId: run.runId, turnId: run.turnId, finalResult: result },
    },
    ctx,
  )
  await roots.finishOwned(ctx.executionOwner!, { status: 'succeeded', stopReason: 'completed' })
  return result
}
it('按实际输入和精确 prompt 保存超过三帧，逐帧即可读取，普通文本收尾与重启不覆盖身份', async () => {
  const elder = await append(1, 'original actor')
  await finish()
  await admit()
  const base = await store.latestGeneratedImage(ctx)
  expect(base.sourceImage).toEqual({ runId: elder.runId, assetId: elder.items[0].assetId })
  const one = await append(1, 'Actor places bottle down. 背对镜头。', [base])
  expect((await append(1, 'Actor places bottle down. 背对镜头。', [base])).items).toEqual(one.items)
  await expect(append(1, 'same index, different prompt', [base])).rejects.toThrow()
  const next = await store.latestGeneratedImage(ctx)
  expect(next.sourceImage).toEqual({ runId: run.runId, assetId: one.items[0].assetId })
  expect(
    Buffer.from(
      (await store.readAsset(tenant, session, run.runId, one.items[0].assetId, history)).content,
      'base64',
    ),
  ).toEqual(png)
  const two = await append(2, '同一机位：老人向镜头走来。', [next], 'frame-2.png', {
    modelId: 'gpt-image-1',
    displayName: '默认出图',
  })
  const third = await append(3, 'A separate image, no reference.')
  const fourth = await append(4, '第四帧：老人转身望向海面。', [await store.latestGeneratedImage(ctx)], 'frame-4.png')
  const last = await append(5, '第五帧：夕阳落在栈桥尽头。', [], 'frame-5.png')
  expect(last.imageModel).toEqual({ modelId: 'gpt-image-1', displayName: '默认出图' })
  expect(last.items.map((x) => x.imageFrame)).toEqual([
    {
      index: 1,
      prompt: 'Actor places bottle down. 背对镜头。',
      inputAssetIds: [last.imageInputs![0].assetId],
    },
    { index: 2, prompt: '同一机位：老人向镜头走来。', inputAssetIds: [last.imageInputs![1].assetId] },
    { index: 3, prompt: 'A separate image, no reference.', inputAssetIds: [] },
    { index: 4, prompt: '第四帧：老人转身望向海面。', inputAssetIds: [last.imageInputs![2].assetId] },
    { index: 5, prompt: '第五帧：夕阳落在栈桥尽头。', inputAssetIds: [] },
  ])
  expect(last.imageInputs!.map((x) => x.sourceImage)).toEqual([
    base.sourceImage,
    next.sourceImage,
    { runId: run.runId, assetId: third.items[2].assetId },
  ])
  expect(two.items.map((x) => x.assetId)).toEqual(last.items.slice(0, 2).map((x) => x.assetId))
  expect(fourth.items).toHaveLength(4)
  await expect(append(0, 'invalid index')).rejects.toThrow()
  const finished = await finish()
  expect(finished.items).toEqual(last.items)
  expect(finished.imageModel).toEqual({ modelId: 'gpt-image-1', displayName: '默认出图' })
  store = new FinalResultStore()
  await admit()
  expect((await store.latestGeneratedImage(ctx)).sourceImage).toEqual({
    runId: last.runId,
    assetId: last.items[4].assetId,
  })
})
it.each(['failed', 'cancelled'] as const)(
  '后续 %s 时已完成的前帧可回放，不能越过会话访问或从空历史复活',
  async (status) => {
    const a = await append(1, 'put down the bottle')
    const b = await append(2, 'move forward', [await store.latestGeneratedImage(ctx)])
    await roots.finishOwned(ctx.executionOwner!, { status })
    store = new FinalResultStore()
    const source = await history.getFullHistory(ctx)
    expect(await store.projectHistory(tenant, source)).toEqual(source)
    expect(await store.projectHistory(tenant, source, 'other')).toEqual(source)
    const view = await store.projectHistory(tenant, source, session)
    const visible = view.flatMap((m) =>
      m.role === 'assistant' && m.metadata?.finalResult ? [m.metadata.finalResult] : [],
    )
    expect(visible).toHaveLength(1)
    expect(visible[0]).toMatchObject({ runId: run.runId, items: b.items })
    expect((await store.readAsset(tenant, session, run.runId, a.items[0].assetId, history)).totalSize).toBe(
      png.length,
    )
    await expect(store.readAsset(tenant, 'other', run.runId, a.items[0].assetId, history)).rejects.toThrow()
    expect(await store.projectHistory(tenant, [], session)).toEqual([])
    vi.spyOn(history, 'getMessageById').mockResolvedValue(null)
    await expect(store.readAsset(tenant, session, run.runId, b.items[0].assetId, history)).rejects.toThrow()
  },
)

it.each([true, false])(
  '同轮还要交付文档时，先画图=%s，两份交付均保留且只认各自的真实凭据',
  async (imageFirst) => {
    const document = path.join(workspace, 'notes.txt')
    await fs.writeFile(document, '已生成的笔记')
    if (!imageFirst) await store.stage(ctx, [{ path: document }])
    const frame = await append(1, '画一张可乐瓶', [
      { name: 'reference.png', mimeType: 'image/png', bytes: png },
    ])
    if (imageFirst) await store.stage(ctx, [{ path: document }])
    // Once supplied to the next generation its immutable receipt survives an ordinary workspace edit.
    await fs.writeFile(path.join(workspace, 'frame-1.png'), 'subsequently replaced')
    const final = await finish()
    expect(final.items.map((i) => i.name).sort()).toEqual(['frame-1.png', 'notes.txt'])
    expect(final.items.find((i) => i.kind === 'image')).toEqual(frame.items[0])
    expect(final.imageInputs).toEqual(frame.imageInputs)
    expect(final.presentation).toBe('generated-image')
    expect(
      (await store.readAsset(tenant, session, run.runId, frame.items[0].assetId, history)).totalSize,
    ).toBe(png.length)
    expect(
      (await store.projectHistory(tenant, await history.getFullHistory(ctx), session)).filter(
        (r) => r.metadata?.finalResult,
      ),
    ).toHaveLength(1)
  },
)

it('被撤回的生成帧及其专属输入不能经同轮其它图片或文档恢复，保留帧仍可读', async () => {
  const file = path.join(workspace, 'frame-1.png'),
    changes = new ChangeStore()
  const before = await readOldSnapshot(file)
  await fs.writeFile(file, png)
  const { change } = await commitWriteChangeWithReceipt(ctx, 'frame-1.png', file, before)
  const first = await append(1, '将瓶放下', [
    { name: 'only-for-first.png', mimeType: 'image/png', bytes: png },
  ])
  const next = await append(2, '独立风景', [
    { name: 'second-reference.png', mimeType: 'image/png', bytes: png },
  ])
  const doc = path.join(workspace, 'instructions.txt')
  await fs.writeFile(doc, '保留此文档')
  await store.stage(ctx, [{ path: doc }])
  await finish()
  const receipt = await changes.revertBatch(tenant, { sessionId: session, ids: [String(change.id)] })
  expect(receipt.reverted).toBe(1)
  const full = await store.projectHistory(tenant, await history.getFullHistory(ctx), session)
  const visible: FinalResult | undefined = full.find((m) => m.metadata?.finalResult)?.metadata?.finalResult
  expect(visible?.items.map((i) => i.name).sort()).toEqual(['frame-2.png', 'instructions.txt'])
  expect(visible?.imageInputs?.map((i) => i.name)).toEqual(['second-reference.png'])
  await expect(
    store.readAsset(tenant, session, run.runId, first.imageInputs![0].assetId, history),
  ).rejects.toThrow()
  await expect(
    store.readAsset(tenant, session, run.runId, next.items[1].assetId, history),
  ).resolves.toMatchObject({ totalSize: png.length })
})
