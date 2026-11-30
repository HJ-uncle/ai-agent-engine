import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseModel, readRuntimeModel, type CliModel } from '../models.js'

const connection = {
  rootUrl: 'http://engine.test',
  apiUrl: 'http://engine.test/api/v1',
  headers: { 'x-test': '1' },
  async close() {},
}

const model = (overrides: Partial<CliModel> = {}): CliModel => ({
  id: 'm-1', tenantId: 'default', provider: 'openai', modelId: 'fixture-model', isEnabled: true, ...overrides,
})

afterEach(() => vi.unstubAllGlobals())

describe('CLI model lifecycle', () => {
  it('does not require a database model before the engine can start', () => {
    expect(chooseModel([])).toBeUndefined()
    expect(chooseModel([model({ isEnabled: false })])).toBeUndefined()
  })

  it('still rejects an explicitly requested model that is not enabled', () => {
    expect(() => chooseModel([], 'missing-model')).toThrow('未找到已启用模型')
  })

  it('reads the post-startup engine default without exposing credentials', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 200, data: {
      LLM_PRIMARY_MODEL: 'configured-after-start', LLM_PROVIDER: 'deepseek', OPENAI_API_KEY: 'should-not-be-used',
    } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(readRuntimeModel(connection)).resolves.toMatchObject({
      id: 'runtime-default', modelId: 'configured-after-start', provider: 'deepseek', isEnabled: true,
    })
    expect(fetchMock).toHaveBeenCalledWith('http://engine.test/api/v1/settings', expect.objectContaining({
      headers: expect.objectContaining({ accept: 'application/json', 'x-test': '1' }),
    }))
  })
})
