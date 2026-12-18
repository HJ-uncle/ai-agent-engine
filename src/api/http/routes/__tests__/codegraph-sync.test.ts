import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { codegraphRoutes } from '../codegraph.js'
import { withReadonlyCodegraph } from '../../../../tools/codegraph/codegraph-readonly.js'
import { startIndexing, getIndexRunState } from '../../../../tools/codegraph/index-runner.js'

const mocks = vi.hoisted(() => ({ setGraphEnabled: vi.fn(), syncGraphNow: vi.fn(), graphSyncStatus: vi.fn(), activateGraph: vi.fn(), shutdownGraphs: vi.fn(), suspendGraph: vi.fn(), close: vi.fn() }))
vi.mock('../../../../tools/codegraph/codegraph-sync-manager.js', () => mocks)
vi.mock('../../../../tools/codegraph/index.js', () => ({ isIndexRunning: () => false, getIndexRunState: () => null }))
vi.mock('../../../../workspace/index.js', () => ({ workspaceManager: {
  bindingReadGuard: () => ({ snapshot: { root: process.cwd() }, assertCurrent: vi.fn() })
} }))
vi.mock('../../../../tools/codegraph/codegraph-module.js', () => ({ loadCodeGraph: async () => ({
  isInitialized: () => true,
  recreate: async () => ({ close: mocks.close, indexAll: async () => ({ success: false }) })
}) }))

it('checks binding and readonly before activating; releases on detach and close', async () => {
  const app = Fastify()
  await codegraphRoutes(app)
  await app.ready()
  const activate = (path: string) => app.inject({ method: 'POST', url: '/codegraph/activate', payload: { path, sessionId: 's', owner: 'tab' } })
  const root = process.cwd()
  const key = JSON.stringify(['default', 'tab'])
  mocks.activateGraph.mockReturnValue(false)
  expect((await activate(root)).json().data).toEqual({ root, leaseRequired: false })
  mocks.activateGraph.mockReturnValueOnce(true)
  expect((await activate(root)).json().data).toEqual({ root, leaseRequired: true })
  const denied = await withReadonlyCodegraph(async () => await activate(root))
  expect(denied.json().code).toBe(40300)
  expect((await activate('..')).json().code).toBe(40300)
  expect((await activate('')).json().data).toEqual({ root: '', leaseRequired: false })
  expect(mocks.activateGraph.mock.calls).toEqual([[root, key], [root, key], ['', key], ['', key], ['', key]])
  await app.close()
  expect(mocks.shutdownGraphs).toHaveBeenCalledOnce()
})

it('authorizes auto and sync, propagates results and retains sync status', async () => {
  const app = Fastify()
  await codegraphRoutes(app)
  await app.ready()
  const root = process.cwd()
  const post = async (action: string, fields: Record<string, unknown> = {}) => (await app.inject({
    method: 'POST', url: `/codegraph/${action}`, payload: { path: root, sessionId: 's', enabled: false, ...fields }
  })).json()
  try {
    for (const action of ['auto', 'sync']) {
      expect((await post(action, { path: '..' })).code).toBe(40300)
      expect((await post(action, { sessionId: '' })).code).toBe(40300)
      expect((await withReadonlyCodegraph(() => post(action))).code).toBe(40300)
    }
    expect((await post('auto', { enabled: 'false' })).code).toBe(40000)
    expect(mocks.setGraphEnabled).not.toHaveBeenCalled()
    expect(mocks.syncGraphNow).not.toHaveBeenCalled()
    for (const enabled of [false, true]) {
      expect((await post('auto', { enabled })).data).toEqual({ enabled })
      expect(mocks.setGraphEnabled).toHaveBeenLastCalledWith(root, enabled)
    }
    const result = { filesChanged: 3, durationMs: 24 }
    mocks.syncGraphNow.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(result)
    expect((await post('sync')).code).toBe(50000)
    expect((await post('sync')).data).toEqual(result)
    expect(mocks.syncGraphNow).toHaveBeenCalledWith(root)
    mocks.graphSyncStatus.mockReturnValue({ enabled: true })
    const status = await app.inject({ method: 'GET', url: '/codegraph/status', query: { path: root } })
    expect(status.json().data.sync).toEqual({ enabled: true })
  } finally { await app.close() }
})

it('serializes concurrent starts and resumes after failed rebuild and close', async () => {
  const resume = vi.fn()
  let release!: (resume: () => void) => void
  mocks.suspendGraph.mockReturnValue(new Promise(resolve => { release = resolve }))
  const launch = () => startIndexing(process.cwd(), { rebuild: true })
  expect(await Promise.all([launch(), launch()])).toEqual([{ started: true }, { started: false, alreadyRunning: true }])
  expect(getIndexRunState()?.phase).toBe('preparing')
  release(resume)
  await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce())
  expect(mocks.close).toHaveBeenCalledOnce()
  expect(getIndexRunState()?.phase).toBe('failed')
})
