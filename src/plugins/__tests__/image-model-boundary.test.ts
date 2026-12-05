import { afterEach, expect, test, vi } from 'vitest'
import { invokePluginCapability, streamPluginCapability, type CapabilityAccess } from '../capability-runtime.js'

const fixture = vi.hoisted(() => ({ rows: vi.fn() }))
vi.mock('../../storage/sqlite/models.js', () => ({ ModelsStore: class { getModels = fixture.rows } }))
vi.mock('../../storage/sqlite/system-config.js', () => ({ systemConfigStore: { get: vi.fn().mockResolvedValue(null) } }))
// No workspace, child process or account state is needed to reject a model at the plugin boundary.
vi.mock('../../workspace/index.js', async original => ({ ...await original<typeof import('../../workspace/index.js')>(),
  workspaceManager: { bindingReadGuard: () => ({ assertCurrent() {} }) } }))
vi.mock('../../core/subagent/runner.js', async original => ({ ...await original<typeof import('../../core/subagent/runner.js')>(), getSubagentRunner: () => ({}) }))
const access: CapabilityAccess = { id: 'text-and-images', revision: 1, grants: ['models.read', 'ai.run', 'agents.manage'],
  manifest: { apiVersion: 1, id: 'text-and-images', name: 'test', description: 'test', version: '1.0.0', runtime: 'node', tools: [], permissions: { requested: ['models.read', 'ai.run', 'agents.manage'] } },
  refresh: async () => access, getSettings: async () => ({}), setSettings: async value => value }
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

test('the plugin text API keeps vision input models but never selects or sends image/video/audio generation models', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  const model = { tenantId: 'fixture', provider: 'custom', isEnabled: true, baseUrl: 'https://fixture.invalid/v1', capabilities: { vision: true } }
  fixture.rows.mockResolvedValue([
    { ...model, id: 'vision-row', modelId: 'reads-pictures' },
    { ...model, id: 'image-legacy', modelId: 'gpt-image-2.6-flare' },
    { ...model, id: 'image-alias', modelId: 'paintbox', modelKind: 'image' },
    { ...model, id: 'video-row', modelId: 'fal-ai/veo3.1/image-to-video', modelKind: 'video' },
    { ...model, id: 'audio-row', modelId: 'eleven_multilingual_v2', modelKind: 'audio' },
  ])
  await expect(invokePluginCapability(access, 'fixture', { capability: 'models.read', method: 'list', expectedRevision: 1, args: {} }))
    .resolves.toMatchObject({ models: [{ id: 'vision-row', capabilities: { vision: true } }] })
  for (const modelId of ['image-legacy', 'paintbox', 'fal-ai/veo3.1/image-to-video', 'eleven_multilingual_v2']) {
    await expect(invokePluginCapability(access, 'fixture', {
      capability: 'ai.run', method: 'run', expectedRevision: 1, args: { modelId, prompt: 'hello' }
    })).rejects.toThrow('此接口仅支持对话模型')
  }
  for (const capability of ['ai.run', 'agents.manage'] as const) {
    for (const modelId of ['image-alias', 'video-row', 'audio-row']) {
      const args = capability === 'ai.run' ? { modelId, prompt: 'hello' } : { modelId, task: 'hello' }
      const event = vi.fn()
      await expect(streamPluginCapability(access, 'fixture', { capability, method: 'stream', sessionId: 'fixture', expectedRevision: 1, args }, event)).rejects.toThrow('此接口仅支持对话模型')
      expect(event.mock.calls.map(([item]) => item.type)).toEqual(['error'])
    }
  }
  expect(fetch).not.toHaveBeenCalled()
})
