import fs from 'node:fs'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../sqlite/db.js'
import { ModelsStore } from '../../sqlite/models.js'
import { RootRunStore } from '../../root-runs/index.js'
import { controllerSubject } from '../../../core/collaboration/controller-origin.js'
import { prepareRootContinuation, rootContinuationDigest } from '../continuation.js'

it('独立出图：失败、取消和重启中断的任务在模型改类或删除后仍拒绝同轮续跑，不创建新尝试', async () => {
  const parent = path.resolve('.e2e-tmp/image-model-generation'); fs.mkdirSync(parent, { recursive: true })
  const fixture = fs.mkdtempSync(path.join(parent, 'continuation-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'test.db')); vi.stubEnv('AETHER_GLOBAL_DIR', path.join(fixture, 'global')); vi.stubEnv('LOG_LEVEL', 'silent')
  const tenantId = 'default', actor = controllerSubject({ kind: 'account', tenantId, userId: 'image-test' }, 'jwt')
  const transport = { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 as const }
  const statuses = ['failed', 'cancelled', 'interrupted'] as const
  try {
    await initDb(); const beforeRestart = new RootRunStore(); await beforeRestart.initialize()
    const models = new ModelsStore({ backend: 'file', fileRoot: path.join(fixture, 'catalog') })
    const makeModel = (modelId: string) => models.createModel({ tenantId, provider: 'custom', modelId, modelKind: 'image', apiKey: 'test-key', baseUrl: 'https://fixture.invalid/v1', isEnabled: true })
    const reclassified = await makeModel('alias-a'), removed = await makeModel('alias-b')
    for (const status of statuses) {
      const selected = status === 'failed' ? reclassified : removed
      const root = await beforeRestart.create(tenantId, status, selected.id, [], { message: 'Draw a tree', toolProfile: 'general', modelKind: 'image' }, undefined, undefined, undefined, actor)
      if (status !== 'interrupted') await beforeRestart.update(tenantId, root.runId, { status })
    }
    await models.updateModel(reclassified.id, tenantId, { modelKind: 'chat' }); await models.deleteModel(removed.id, tenantId)
    expect((await models.getModelCatalog(tenantId)).map(m => [m.id, m.modelKind])).toEqual([[reclassified.id, 'chat']])
    await closeDb(); await initDb(); const reopened = new RootRunStore(); await reopened.initialize()
    for (const status of statuses) {
      const sessionId = status, run = (await reopened.latest(tenantId, sessionId))!
      expect(run).toMatchObject({ status, requestConfig: { modelKind: 'image' } })
      const context = await reopened.userAdmissionContext(tenantId, sessionId)
      const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const, predecessor: context.predecessor!, turnId: run.turnId }
      const input = prepareRootContinuation({ sessionId, continuation: { ...selector, requestKey: 'image-resume', bodyDigest: rootContinuationDigest({ sessionId }, transport, selector) } }, transport)!
      await expect(reopened.validateContinuation(tenantId, input, actor)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/图片生成无法续跑/) })
      await expect(reopened.continue(tenantId, input, actor)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/图片生成无法续跑/) })
      expect(await reopened.list(tenantId, sessionId)).toEqual([run])
    }
    expect(Number((await getDb().execute('SELECT count(*) AS n FROM root_attempt_history')).rows[0].n)).toBe(0)
  } finally {
    try { await closeDb() } finally { vi.unstubAllEnvs() }
    if (fs.lstatSync(fixture).isDirectory() && !fs.lstatSync(fixture).isSymbolicLink() && path.dirname(fs.realpathSync(fixture)) === fs.realpathSync(parent)) fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
